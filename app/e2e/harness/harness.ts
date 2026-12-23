import { APP_LOGOUT_EVENT, emitAppEvent, VAULT_LOCKED_EVENT } from '../../src/lib/appEvents';
import { decryptData, encryptData, generateAgeIdentity, type AgeIdentity } from '../../src/lib/crypto';
import { computeAccountHash } from '../../src/lib/devicePartition';
import { parseRemoteFile, serializeMonthFile, type RemoteTombstone } from '../../src/modules/emotionbook/data/codec';
import type { EmotionBookDriveGateway, RemoteFileMeta } from '../../src/modules/emotionbook/data/driveGateway';
import { fromPayload, prepareRecord, toRecordRow, type ThoughtRecordInput } from '../../src/modules/emotionbook/data/prepareRecord';
import { bootstrapLocalStore } from '../../src/modules/emotionbook/local/bootstrap';
import { dbClient, DbClientError } from '../../src/modules/emotionbook/local/dbClient';
import type { KvKey } from '../../src/modules/emotionbook/local/dbProtocol';
import { cancelEnrollment, enrollLocalStore, removeLocalStoreData } from '../../src/modules/emotionbook/local/enrollment';
import { openLocalStore } from '../../src/modules/emotionbook/local/openLocalStore';
import { hasLocalStore, isNotFoundError, STORE_ROOT_DIR } from '../../src/modules/emotionbook/local/presence';
import { syncEmotionBook, type SyncReport } from '../../src/modules/emotionbook/local/syncEngine';
import { readPrefs } from '../../src/modules/emotionbook/sync/prefs';
import { readStatusBeacon } from '../../src/modules/emotionbook/sync/statusBeacon';
import type { BootstrapResult } from '../../src/modules/emotionbook/sync/types';

export interface PostMessageLogEntry {
  kind: string;
  byteLength: number;
  hasSecret: boolean;
  preview: string;
}

const postMessageLog: PostMessageLogEntry[] = [];
const trackedSecrets = new Set<string>();
const workerStats = {
  spawned: 0,
  terminated: 0,
  active: 0,
};

function bytesContainBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.byteLength === 0 || haystack.byteLength < needle.byteLength) return false;
  outer: for (let i = 0; i <= haystack.byteLength - needle.byteLength; i++) {
    for (let j = 0; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function encodeUtf16Le(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = (code >> 8) & 0xff;
  }
  return bytes;
}

function inspectValueForSecrets(value: unknown, secrets: string[]): { found: boolean; byteLength: number } {
  let found = false;
  let byteLength = 0;
  const enc = new TextEncoder();
  const seen = new Set<unknown>();

  const walk = (item: unknown) => {
    if (item === null || item === undefined || seen.has(item)) return;
    if (typeof item === 'string') {
      for (const secret of secrets) {
        if (secret && item.includes(secret)) {
          found = true;
        }
      }
      return;
    }
    if (typeof item !== 'object') return;
    seen.add(item);

    if (item instanceof ArrayBuffer) {
      const view = new Uint8Array(item);
      byteLength += view.byteLength;
      for (const secret of secrets) {
        if (secret && bytesContainBytes(view, enc.encode(secret))) {
          found = true;
        }
      }
      return;
    }
    if (ArrayBuffer.isView(item)) {
      const view = new Uint8Array(item.buffer, item.byteOffset, item.byteLength);
      byteLength += view.byteLength;
      for (const secret of secrets) {
        if (secret && bytesContainBytes(view, enc.encode(secret))) {
          found = true;
        }
      }
      return;
    }
    if (Array.isArray(item)) {
      for (const el of item) walk(el);
      return;
    }
    for (const v of Object.values(item as Record<string, unknown>)) {
      walk(v);
    }
  };

  walk(value);
  return { found, byteLength };
}

function safePreview(value: unknown): string {
  try {
    return JSON.stringify(value, (_k, v) => {
      if (v instanceof ArrayBuffer) return `[ArrayBuffer:${v.byteLength}]`;
      if (ArrayBuffer.isView(v)) return `[View:${v.byteLength}]`;
      return v as unknown;
    }).slice(0, 300);
  } catch {
    return '[unserializable]';
  }
}

// Wrap Worker and Worker.prototype.postMessage before dbClient spawns any worker.
const OriginalWorker = globalThis.Worker;
class InstrumentedWorker extends OriginalWorker {
  private wasTerminated = false;

  constructor(scriptURL: string | URL, options?: WorkerOptions) {
    super(scriptURL, options);
    workerStats.spawned++;
    workerStats.active++;
  }

  override postMessage(message: unknown, optionsOrTransfer?: StructuredSerializeOptions | Transferable[]): void {
    const reqKind =
      typeof message === 'object' &&
      message !== null &&
      'request' in message &&
      typeof (message as { request?: { kind?: unknown } }).request?.kind === 'string'
        ? ((message as { request: { kind: string } }).request.kind)
        : 'unknown';

    const scan = inspectValueForSecrets(message, Array.from(trackedSecrets));
    postMessageLog.push({
      kind: reqKind,
      byteLength: scan.byteLength,
      hasSecret: scan.found,
      preview: safePreview(message),
    });

    if (Array.isArray(optionsOrTransfer)) {
      super.postMessage(message, optionsOrTransfer);
    } else if (optionsOrTransfer !== undefined) {
      super.postMessage(message, optionsOrTransfer);
    } else {
      super.postMessage(message);
    }
  }

  override terminate(): void {
    if (!this.wasTerminated) {
      this.wasTerminated = true;
      workerStats.terminated++;
      workerStats.active = Math.max(0, workerStats.active - 1);
    }
    super.terminate();
  }
}
globalThis.Worker = InstrumentedWorker;

async function digestHex32(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const hash = await crypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

interface StoredDriveEntry {
  meta: RemoteFileMeta;
  bytes: Uint8Array;
}

export interface FakeDriveStats {
  listCalls: number;
  downloadCalls: number;
  uploadCalls: number;
  trashCalls: number;
  uploadedNames: string[];
  downloadedNames: string[];
  trashedNames: string[];
}

class BrowserFakeDriveGateway implements EmotionBookDriveGateway {
  private files = new Map<string, StoredDriveEntry>();
  private trashed = new Map<string, StoredDriveEntry>();
  private nextId = 1;
  private failUploadNames = new Set<string>();
  private failTrashNames = new Set<string>();
  private uploadDelayMs = 0;
  private onUploadHook: (() => Promise<void> | void) | null = null;
  private stats: FakeDriveStats = {
    listCalls: 0,
    downloadCalls: 0,
    uploadCalls: 0,
    trashCalls: 0,
    uploadedNames: [],
    downloadedNames: [],
    trashedNames: [],
  };

  reset() {
    this.files.clear();
    this.trashed.clear();
    this.failUploadNames.clear();
    this.failTrashNames.clear();
    this.uploadDelayMs = 0;
    this.onUploadHook = null;
    this.resetStats();
  }

  resetStats() {
    this.stats = {
      listCalls: 0,
      downloadCalls: 0,
      uploadCalls: 0,
      trashCalls: 0,
      uploadedNames: [],
      downloadedNames: [],
      trashedNames: [],
    };
  }

  getStats(): FakeDriveStats {
    return {
      ...this.stats,
      uploadedNames: [...this.stats.uploadedNames],
      downloadedNames: [...this.stats.downloadedNames],
      trashedNames: [...this.stats.trashedNames],
    };
  }

  clearFaults() {
    this.failUploadNames.clear();
    this.failTrashNames.clear();
    this.uploadDelayMs = 0;
    this.onUploadHook = null;
  }

  failUploadFor(name: string) {
    this.failUploadNames.add(name);
  }

  failTrashFor(name: string) {
    this.failTrashNames.add(name);
  }

  setUploadDelayMs(ms: number) {
    this.uploadDelayMs = ms;
  }

  setOnUploadHook(fn: (() => Promise<void> | void) | null) {
    this.onUploadHook = fn;
  }

  async seedEncrypted(name: string, bytes: Uint8Array, id?: string): Promise<RemoteFileMeta> {
    const copy = bytes.slice();
    const meta: RemoteFileMeta = {
      name,
      id: id ?? `fake-${this.nextId++}`,
      md5Checksum: await digestHex32(copy),
      modifiedTime: new Date().toISOString(),
      size: copy.byteLength,
    };
    this.files.set(name, { meta, bytes: copy });
    this.trashed.delete(name);
    return { ...meta };
  }

  hasFile(name: string): boolean {
    return this.files.has(name);
  }

  isTrashed(name: string): boolean {
    return this.trashed.has(name) && !this.files.has(name);
  }

  async list(): Promise<RemoteFileMeta[]> {
    this.stats.listCalls++;
    return Array.from(this.files.values()).map((e) => ({ ...e.meta }));
  }

  async download(file: RemoteFileMeta): Promise<Uint8Array> {
    this.stats.downloadCalls++;
    this.stats.downloadedNames.push(file.name);
    const entry = Array.from(this.files.values()).find((e) => e.meta.id === file.id);
    if (!entry) throw new Error(`File not found: ${file.name}`);
    return entry.bytes.slice();
  }

  async upload(name: string, bytes: Uint8Array): Promise<RemoteFileMeta> {
    this.stats.uploadCalls++;
    this.stats.uploadedNames.push(name);
    if (this.onUploadHook) {
      const hook = this.onUploadHook;
      this.onUploadHook = null;
      await hook();
    }
    if (this.uploadDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.uploadDelayMs));
    }
    if (this.failUploadNames.has(name)) {
      throw new Error(`Simulated upload failure for ${name}`);
    }
    const copy = bytes.slice();
    const existing = this.files.get(name);
    const meta: RemoteFileMeta = {
      name,
      id: existing ? existing.meta.id : `fake-${this.nextId++}`,
      md5Checksum: await digestHex32(copy),
      modifiedTime: new Date().toISOString(),
      size: copy.byteLength,
    };
    this.files.set(name, { meta, bytes: copy });
    this.trashed.delete(name);
    return { ...meta };
  }

  async trash(file: RemoteFileMeta): Promise<void> {
    this.stats.trashCalls++;
    this.stats.trashedNames.push(file.name);
    if (this.failTrashNames.has(file.name)) {
      throw new Error(`Simulated trash failure for ${file.name}`);
    }
    const entry = this.files.get(file.name);
    if (entry) {
      this.files.delete(file.name);
      this.trashed.set(file.name, entry);
    }
  }

  async decryptFile(name: string, secretKey: string) {
    const entry = this.files.get(name);
    if (!entry) return null;
    const json = await decryptData(secretKey, entry.bytes);
    return parseRemoteFile(name, json);
  }
}

const fakeDrive = new BrowserFakeDriveGateway();
let activeIdentity: AgeIdentity | null = null;
let movedAwayCount = 0;

dbClient.onMovedAway(() => {
  movedAwayCount++;
});

async function collectFilesRecursive(
  dir: FileSystemDirectoryHandle,
  prefix: string,
  out: Array<{ path: string; bytes: Uint8Array }>
): Promise<void> {
  const iterable = dir as unknown as {
    entries(): AsyncIterable<[string, FileSystemHandle]>;
  };
  for await (const [name, handle] of iterable.entries()) {
    const fullPath = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === 'directory') {
      await collectFilesRecursive(handle as FileSystemDirectoryHandle, fullPath, out);
    } else {
      const file = await (handle as FileSystemFileHandle).getFile();
      out.push({ path: fullPath, bytes: new Uint8Array(await file.arrayBuffer()) });
    }
  }
}

async function listEntriesRecursive(
  dir: FileSystemDirectoryHandle,
  prefix: string,
  out: string[]
): Promise<void> {
  const iterable = dir as unknown as {
    entries(): AsyncIterable<[string, FileSystemHandle]>;
  };
  for await (const [name, handle] of iterable.entries()) {
    const fullPath = prefix ? `${prefix}/${name}` : name;
    out.push(`${handle.kind}:${fullPath}`);
    if (handle.kind === 'directory') {
      await collectEntriesRecursive(handle as FileSystemDirectoryHandle, fullPath, out);
    }
  }
}

const collectEntriesRecursive = listEntriesRecursive;

function serializeError(err: unknown): { code: string; message: string } {
  if (err instanceof DbClientError) {
    return { code: err.code, message: err.message };
  }
  return { code: 'ERROR', message: err instanceof Error ? err.message : String(err) };
}

function toSerializableRecord(record: ReturnType<typeof fromPayload>) {
  return {
    ...record,
    dateTime: record.dateTime.toISOString(),
  };
}

const api = {
  postMessageLog,
  workerStats,

  getMovedAwayCount() {
    return movedAwayCount;
  },

  resetMovedAwayCount() {
    movedAwayCount = 0;
  },

  resetPostMessageLog() {
    postMessageLog.length = 0;
  },

  trackSecret(secret: string) {
    if (secret) trackedSecrets.add(secret);
  },

  containsSecretInMessages(secret: string): boolean {
    if (!secret) return false;
    return postMessageLog.some((entry) => entry.hasSecret || entry.preview.includes(secret));
  },

  async generateIdentity(): Promise<AgeIdentity> {
    const identity = await generateAgeIdentity();
    trackedSecrets.add(identity.secretKey);
    activeIdentity = identity;
    return identity;
  },

  setIdentity(identity: AgeIdentity) {
    trackedSecrets.add(identity.secretKey);
    activeIdentity = identity;
  },

  async computeAccountHash(sub: string): Promise<string> {
    return computeAccountHash(sub);
  },

  getStatus() {
    return {
      isStarted: dbClient.isStarted,
      isOpen: dbClient.isOpen,
      pid: dbClient.pid,
      workerStats: { ...workerStats },
      movedAwayCount,
    };
  },

  async start(pid: string, accountHash = 'test-account-hash') {
    try {
      const result = await dbClient.start(pid, accountHash, '1.1.0-e2e');
      return { ok: true as const, created: result.created, saltLength: result.salt.byteLength };
    } catch (err) {
      return { ok: false as const, error: serializeError(err) };
    }
  },

  async open(pid: string, accountHash = 'test-account-hash', identity?: AgeIdentity) {
    const id = identity ?? activeIdentity;
    if (!id) throw new Error('No identity configured');
    trackedSecrets.add(id.secretKey);
    try {
      const result = await openLocalStore({
        pid,
        accountHash,
        identity: id,
        appVersion: '1.1.0-e2e',
        client: dbClient,
      });
      return { ok: true as const, ...result };
    } catch (err) {
      return { ok: false as const, error: serializeError(err) };
    }
  },

  async put(
    input: {
      id?: string;
      dateTime: string;
      situation: string;
      automaticThoughts?: string;
      emotionIntensity?: number;
      emotionSelections?: ThoughtRecordInput['emotionSelections'];
      emotionIntensities?: ThoughtRecordInput['emotionIntensities'];
    },
    now: number = Date.now()
  ) {
    const prepared = prepareRecord(
      {
        dateTime: new Date(input.dateTime),
        situation: input.situation,
        automaticThoughts: input.automaticThoughts ?? '',
        emotionIntensity: input.emotionIntensity ?? 50,
        emotionSelections: input.emotionSelections,
        emotionIntensities: input.emotionIntensities,
      },
      { id: input.id }
    );
    const row = toRecordRow(prepared, now);
    const result = await dbClient.call({ kind: 'putRecord', row, now });
    return { id: prepared.id, monthKey: row.monthKey, changeSeq: result.changeSeq };
  },

  async load(year: number) {
    const items = await dbClient.call({ kind: 'loadYear', year });
    return items.map((item) => toSerializableRecord(fromPayload(item.payload, item.updatedAt)));
  },

  async loadAll() {
    const items = await dbClient.call({ kind: 'loadAll' });
    return items.map((item) => toSerializableRecord(fromPayload(item.payload, item.updatedAt)));
  },

  async listYears() {
    return dbClient.call({ kind: 'listYears' });
  },

  async removeRecord(id: string, deletedAt: number = Date.now()) {
    return dbClient.call({ kind: 'deleteRecord', id, deletedAt, now: deletedAt });
  },

  async getSyncSummary() {
    return dbClient.call({ kind: 'getSyncSummary' });
  },

  async getDirtyMonths() {
    return dbClient.call({ kind: 'getDirtyMonths' });
  },

  async getDriveFiles() {
    return dbClient.call({ kind: 'getDriveFiles' });
  },

  async setKv(key: KvKey, value: string) {
    return dbClient.call({ kind: 'setKv', key, value });
  },

  async mergeRemoteFileMeta(file: {
    name: string;
    id: string;
    md5: string | null;
    kind: 'month' | 'legacy-year';
    partitionKey: string;
  }) {
    return dbClient.call({ kind: 'mergeRemote', file, rows: [], tombstones: [] });
  },

  async close() {
    if (!dbClient.isStarted && !dbClient.isOpen) return;
    await dbClient.call({ kind: 'close' });
  },

  async shutdown(reason: 'lock' | 'logout' | 'manual' = 'manual') {
    await dbClient.shutdown(reason);
  },

  async wipe() {
    await dbClient.call({ kind: 'wipe' });
  },

  async removeLocalStoreData(pid: string) {
    await removeLocalStoreData(pid, dbClient);
  },

  async enrollWith(pid: string, accountHash = 'test-account-hash', identity?: AgeIdentity) {
    const id = identity ?? activeIdentity;
    if (!id) throw new Error('No identity configured');
    trackedSecrets.add(id.secretKey);
    return enrollLocalStore({
      pid,
      accountHash,
      identity: id,
      gateway: fakeDrive,
      client: dbClient,
    });
  },

  async cancelEnroll(pid: string) {
    await cancelEnrollment(pid, dbClient);
  },

  async bootstrapWith(pid: string, identity?: AgeIdentity): Promise<BootstrapResult> {
    const id = identity ?? activeIdentity;
    if (!id) throw new Error('No identity configured');
    trackedSecrets.add(id.secretKey);
    const progress: Array<{ done: number; total: number }> = [];
    const result = await bootstrapLocalStore(
      { gateway: fakeDrive, identity: id, db: dbClient, pid },
      (p) => progress.push(p)
    );
    return result;
  },

  async syncWith(pid: string, identity?: AgeIdentity): Promise<SyncReport> {
    const id = identity ?? activeIdentity;
    if (!id) throw new Error('No identity configured');
    trackedSecrets.add(id.secretKey);
    return syncEmotionBook(
      {
        gateway: fakeDrive,
        identity: id,
        db: dbClient,
        pid,
        ensureFreshToken: async () => {},
      },
      { reason: 'manual' }
    );
  },

  async requestTakeover(pid: string, accountHash = 'test-account-hash', identity?: AgeIdentity) {
    const id = identity ?? activeIdentity;
    if (!id) throw new Error('No identity configured');
    trackedSecrets.add(id.secretKey);
    try {
      const started = await dbClient.requestTakeover(pid, accountHash, '1.1.0-e2e');
      const { deriveDbKey } = await import('../../src/modules/emotionbook/local/keys');
      const dbKey = await deriveDbKey(id.secretKey, started.salt, pid);
      const opened = await dbClient.open(dbKey);
      return { ok: true as const, ...opened };
    } catch (err) {
      return { ok: false as const, error: serializeError(err) };
    }
  },

  triggerVaultLock() {
    emitAppEvent(VAULT_LOCKED_EVENT);
  },

  triggerLogout() {
    emitAppEvent(APP_LOGOUT_EVENT);
  },

  readStorageState(pid: string) {
    return {
      beacon: readStatusBeacon(pid),
      prefsRaw: localStorage.getItem(`sm:eb:prefs:${pid}`),
      prefs: readPrefs(pid),
    };
  },

  async hasStoreDir(pid: string): Promise<boolean> {
    return hasLocalStore(pid);
  },

  async listOpfsEntries(subPath = ''): Promise<string[]> {
    const root = await navigator.storage.getDirectory();
    let dir: FileSystemDirectoryHandle = root;
    const parts = subPath.split('/').filter(Boolean);
    for (const part of parts) {
      try {
        dir = await dir.getDirectoryHandle(part, { create: false });
      } catch (err) {
        if (isNotFoundError(err)) return [];
        throw err;
      }
    }
    const out: string[] = [];
    await listEntriesRecursive(dir, parts.join('/'), out);
    return out;
  },

  async exportPoolFile(pid: string) {
    const root = await navigator.storage.getDirectory();
    let pidDir: FileSystemDirectoryHandle;
    try {
      const smDir = await root.getDirectoryHandle(STORE_ROOT_DIR, { create: false });
      pidDir = await smDir.getDirectoryHandle(pid, { create: false });
    } catch (err) {
      if (isNotFoundError(err)) {
        return { files: [], totalBytes: 0 };
      }
      throw err;
    }

    const collected: Array<{ path: string; bytes: Uint8Array }> = [];
    await collectFilesRecursive(pidDir, `${STORE_ROOT_DIR}/${pid}`, collected);
    return {
      files: collected.map((f) => ({ path: f.path, byteLength: f.bytes.byteLength })),
      totalBytes: collected.reduce((sum, f) => sum + f.bytes.byteLength, 0),
    };
  },

  async scanOpfsForStrings(pid: string, needles: string[]) {
    const root = await navigator.storage.getDirectory();
    const smDir = await root.getDirectoryHandle(STORE_ROOT_DIR, { create: false });
    const pidDir = await smDir.getDirectoryHandle(pid, { create: false });
    const collected: Array<{ path: string; bytes: Uint8Array }> = [];
    await collectFilesRecursive(pidDir, `${STORE_ROOT_DIR}/${pid}`, collected);

    const enc = new TextEncoder();
    const hits: Array<{ path: string; needle: string; encoding: 'utf8' | 'utf16le' }> = [];

    for (const file of collected) {
      for (const needle of needles) {
        if (!needle) continue;
        if (bytesContainBytes(file.bytes, enc.encode(needle))) {
          hits.push({ path: file.path, needle, encoding: 'utf8' });
        }
        if (bytesContainBytes(file.bytes, encodeUtf16Le(needle))) {
          hits.push({ path: file.path, needle, encoding: 'utf16le' });
        }
      }
    }

    return {
      fileCount: collected.length,
      poolFileCount: collected.filter((f) => f.path.includes('/eb/')).length,
      totalBytes: collected.reduce((sum, f) => sum + f.bytes.byteLength, 0),
      hits,
    };
  },

  drive: {
    reset: () => fakeDrive.reset(),
    resetStats: () => fakeDrive.resetStats(),
    getStats: () => fakeDrive.getStats(),
    clearFaults: () => fakeDrive.clearFaults(),
    failUploadFor: (name: string) => fakeDrive.failUploadFor(name),
    failTrashFor: (name: string) => fakeDrive.failTrashFor(name),
    setUploadDelayMs: (ms: number) => fakeDrive.setUploadDelayMs(ms),
    hasFile: (name: string) => fakeDrive.hasFile(name),
    isTrashed: (name: string) => fakeDrive.isTrashed(name),
    async seedMonth(
      month: string,
      records: Array<{ id: string; dateTime: string; situation: string; updatedAt: number }>,
      tombstones: RemoteTombstone[] = [],
      publicKey?: string
    ) {
      const pub = publicKey ?? activeIdentity?.publicKey;
      if (!pub) throw new Error('No public key');
      const json = serializeMonthFile(
        month,
        records.map((r) => ({
          payload: JSON.stringify({
            id: r.id,
            dateTime: r.dateTime,
            situation: r.situation,
            automaticThoughts: '',
            emotionIntensity: 50,
          }),
          updatedAt: r.updatedAt,
        })),
        tombstones,
        Date.now()
      );
      const bytes = await encryptData(pub, json);
      return fakeDrive.seedEncrypted(`${month}.age`, bytes);
    },
    async seedLegacy(
      year: string,
      records: Array<{ id: string; dateTime: string; situation: string }>,
      publicKey?: string
    ) {
      const pub = publicKey ?? activeIdentity?.publicKey;
      if (!pub) throw new Error('No public key');
      const json = JSON.stringify({
        version: 1,
        year,
        records: records.map((r) => ({ ...r, automaticThoughts: '', emotionIntensity: 50 })),
      });
      const bytes = await encryptData(pub, json);
      return fakeDrive.seedEncrypted(`${year}.age`, bytes);
    },
    async decryptFile(name: string, secretKey?: string) {
      const sec = secretKey ?? activeIdentity?.secretKey;
      if (!sec) throw new Error('No secret key');
      const parsed = await fakeDrive.decryptFile(name, sec);
      if (!parsed) return null;
      return {
        kind: parsed.kind,
        partitionKey: parsed.partitionKey,
        rowIds: parsed.rows.map((r) => r.id),
        tombstoneIds: parsed.tombstones.map((t) => t.id),
      };
    },
    scheduleWriteDuringNextUpload(input: { id: string; dateTime: string; situation: string }, now: number) {
      fakeDrive.setOnUploadHook(async () => {
        await api.put(input, now);
      });
    },
  },
};

declare global {
  interface Window {
    __eb: typeof api;
  }
}

window.__eb = api;
const statusEl = document.getElementById('status');
if (statusEl) statusEl.textContent = 'ready';
