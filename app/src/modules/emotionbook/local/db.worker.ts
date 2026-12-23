import * as dbOps from './dbOps';
import type {
  DbErrorCode,
  DbErrorPayload,
  DbRequest,
  DbRequestMessage,
  DbResponseMessage,
  StartResult,
} from './dbProtocol';
import { SQLITE3MC_BASE } from './engine-pin';
import {
  decodeSaltBase64Url,
  encodeSaltBase64Url,
  isNotFoundError,
  isValidStorePid,
  META_FILE_NAME,
  parseLocalStoreMeta,
  SALT_BYTE_LENGTH,
  STORE_ROOT_DIR,
  type LocalStoreMeta,
} from './presence';
import { migrate } from './schema';
import type {
  OpfsSAHPoolUtil,
  Sqlite3Db,
  Sqlite3Module,
  Sqlite3ModuleExports,
} from './sqlite3mc';

const SQLITE_FULL_CODE = 13;
const SQLITE_NOTADB_CODE = 26;
const POOL_INIT_RETRY_DELAYS_MS = [200, 350, 500] as const;

interface SyncAccessHandle {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

type SyncFileHandle = FileSystemFileHandle & {
  createSyncAccessHandle(): Promise<SyncAccessHandle>;
};

class WorkerDbError extends Error {
  readonly code: DbErrorCode;

  constructor(code: DbErrorCode, message: string) {
    super(message);
    this.name = 'WorkerDbError';
    this.code = code;
  }
}

let activePid: string | null = null;
let activeVfsName: string | null = null;
let sqlite3: Sqlite3Module | null = null;
let poolUtil: OpfsSAHPoolUtil | null = null;
let db: Sqlite3Db | null = null;
let releaseLock: (() => void) | null = null;
let queue: Promise<void> = Promise.resolve();

function postResponse(msg: DbResponseMessage, transfer?: Transferable[]): void {
  const workerSelf = self as unknown as Worker;
  if (transfer && transfer.length > 0) {
    workerSelf.postMessage(msg, { transfer });
  } else {
    workerSelf.postMessage(msg);
  }
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getErrorName(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  if ('name' in err && typeof err.name === 'string') return err.name;
  return null;
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return '';
}

function getSqliteResultCode(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null;
  if ('resultCode' in err && typeof err.resultCode === 'number') {
    return err.resultCode;
  }
  return null;
}

function hasErrorNamed(err: unknown, targetName: string): boolean {
  if (getErrorName(err) === targetName) return true;
  if (typeof err === 'object' && err !== null && 'cause' in err) {
    if (getErrorName(err.cause) === targetName) return true;
  }
  return getErrorMessage(err).includes(targetName);
}

function isQuotaError(err: unknown): boolean {
  const rc = getSqliteResultCode(err);
  if (rc !== null && (rc & 0xff) === SQLITE_FULL_CODE) return true;
  return hasErrorNamed(err, 'QuotaExceededError');
}

function isNoModificationAllowedError(err: unknown): boolean {
  return hasErrorNamed(err, 'NoModificationAllowedError');
}

function toDbErrorPayload(err: unknown): DbErrorPayload {
  if (err instanceof WorkerDbError) {
    return { code: err.code, message: err.message };
  }

  const rc = getSqliteResultCode(err);
  if (rc !== null) {
    const primary = rc & 0xff;
    if (primary === SQLITE_NOTADB_CODE) {
      return { code: 'WRONG_KEY', message: 'Database key does not match this store.' };
    }
    if (primary === SQLITE_FULL_CODE) {
      return { code: 'QUOTA', message: 'Device storage is full.' };
    }
    return { code: 'INTERNAL', message: `Database operation failed (code ${primary}).` };
  }

  if (isQuotaError(err)) {
    return { code: 'QUOTA', message: 'Device storage is full.' };
  }

  return { code: 'INTERNAL', message: 'Database operation failed.' };
}

function checkWorkerCapabilities(): void {
  const supported =
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function' &&
    typeof FileSystemFileHandle !== 'undefined' &&
    'createSyncAccessHandle' in FileSystemFileHandle.prototype &&
    typeof navigator.locks?.request === 'function';

  if (!supported) {
    throw new WorkerDbError(
      'UNSUPPORTED',
      'This browser does not support encrypted local storage.'
    );
  }
}

async function acquireWebLock(lockName: string): Promise<(() => void) | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    void navigator.locks
      .request(lockName, { ifAvailable: true }, (lock) => {
        if (!lock) {
          settled = true;
          resolve(null);
          return;
        }
        return new Promise<void>((release) => {
          settled = true;
          resolve(() => release());
        });
      })
      .catch((err: unknown) => {
        if (!settled) reject(err);
      });
  });
}

function releaseHeldLock(): void {
  const release = releaseLock;
  releaseLock = null;
  if (release) {
    release();
  }
}

function closeOpenDb(): void {
  const currentDb = db;
  db = null;
  if (currentDb?.isOpen()) {
    try {
      currentDb.close();
    } catch {
      // Best-effort close during shutdown
    }
  }
}

function pausePoolBestEffort(): void {
  const currentPool = poolUtil;
  if (!currentPool) return;
  try {
    currentPool.pauseVfs();
  } catch {
    // Best-effort handle release during shutdown
  }
}

async function initSahPoolWithRetry(
  mod: Sqlite3Module,
  poolName: string,
  pid: string
): Promise<OpfsSAHPoolUtil> {
  const options = {
    name: poolName,
    directory: `/${STORE_ROOT_DIR}/${pid}/eb`,
    initialCapacity: 6,
    preserveOnInitFailure: true,
    forceReinitIfPreviouslyFailed: true,
  };

  for (let attempt = 0; attempt <= POOL_INIT_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await mod.installOpfsSAHPoolVfs(options);
    } catch (err) {
      if (isQuotaError(err)) {
        throw new WorkerDbError('QUOTA', 'Device storage is full.');
      }
      if (isNoModificationAllowedError(err) && attempt < POOL_INIT_RETRY_DELAYS_MS.length) {
        await delay(POOL_INIT_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw new WorkerDbError('VFS_INIT_FAILED', 'Local storage pool failed to initialize.');
    }
  }

  throw new WorkerDbError('VFS_INIT_FAILED', 'Local storage pool failed to initialize.');
}

async function readOrCreateMeta(
  pid: string,
  accountHash: string,
  appVersion: string
): Promise<StartResult> {
  const root = await navigator.storage.getDirectory();
  const smDir = await root.getDirectoryHandle(STORE_ROOT_DIR, { create: true });
  const pidDir = await smDir.getDirectoryHandle(pid, { create: true });

  try {
    const existingHandle = (await pidDir.getFileHandle(META_FILE_NAME, {
      create: false,
    })) as SyncFileHandle;
    const access = await existingHandle.createSyncAccessHandle();
    try {
      const size = access.getSize();
      const bytes = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        const read = access.read(bytes.subarray(offset), { at: offset });
        if (read <= 0) break;
        offset += read;
      }
      const meta = parseLocalStoreMeta(new TextDecoder().decode(bytes.subarray(0, offset)));
      if (!meta) {
        throw new WorkerDbError(
          'STORE_CORRUPT',
          'Store metadata file is corrupted and cannot be read.'
        );
      }
      return { salt: decodeSaltBase64Url(meta.salt), created: false };
    } finally {
      access.close();
    }
  } catch (err) {
    if (!isNotFoundError(err)) {
      throw err;
    }
  }

  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTE_LENGTH));
  const meta: LocalStoreMeta = {
    v: 1,
    salt: encodeSaltBase64Url(salt),
    accountHash,
    createdAt: new Date().toISOString(),
    appVersion,
  };
  const encoded = new TextEncoder().encode(JSON.stringify(meta));

  const newHandle = (await pidDir.getFileHandle(META_FILE_NAME, {
    create: true,
  })) as SyncFileHandle;
  const access = await newHandle.createSyncAccessHandle();
  try {
    access.truncate(0);
    let offset = 0;
    while (offset < encoded.byteLength) {
      const written = access.write(encoded.subarray(offset), { at: offset });
      if (written <= 0) {
        throw new WorkerDbError('INTERNAL', 'Failed to write store metadata.');
      }
      offset += written;
    }
    access.flush();
  } finally {
    access.close();
  }

  return { salt, created: true };
}

function requireOpenDb(): Sqlite3Db {
  if (!db || !db.isOpen()) {
    throw new WorkerDbError('NOT_OPEN', 'Database is not open.');
  }
  return db;
}

async function handleStart(
  pid: string,
  accountHash: string,
  appVersion: string
): Promise<StartResult> {
  checkWorkerCapabilities();

  if (!isValidStorePid(pid)) {
    throw new WorkerDbError('INTERNAL', 'Invalid store partition identifier.');
  }
  if (releaseLock !== null) {
    throw new WorkerDbError('INTERNAL', 'Database worker is already started.');
  }

  const lock = await acquireWebLock(`sm-eb-db-${pid}`);
  if (!lock) {
    throw new WorkerDbError('LOCKED_BY_OTHER_TAB', 'EmotionBook is open in another tab.');
  }
  releaseLock = lock;

  try {
    const mod = (await import(
      /* @vite-ignore */ `${SQLITE3MC_BASE}sqlite3.mjs`
    )) as Sqlite3ModuleExports;
    const loaded = await mod.default();
    sqlite3 = loaded;

    const poolName = `sm-eb-${pid}`;
    const pool = await initSahPoolWithRetry(loaded, poolName, pid);
    poolUtil = pool;

    const rc = loaded.capi.sqlite3mc_vfs_create(poolName, 0);
    if (rc !== loaded.capi.SQLITE_OK) {
      throw new WorkerDbError('CIPHER_MISSING', 'Encrypted SQLite VFS is unavailable.');
    }

    const metaResult = await readOrCreateMeta(pid, accountHash, appVersion);
    activePid = pid;
    activeVfsName = `multipleciphers-${poolName}`;
    return metaResult;
  } catch (err) {
    pausePoolBestEffort();
    poolUtil = null;
    activePid = null;
    activeVfsName = null;
    releaseHeldLock();
    throw err;
  }
}

function handleOpen(keyBuffer: ArrayBuffer): { schemaVersion: number } {
  const keyBytes = new Uint8Array(keyBuffer);
  let nextDb: Sqlite3Db | null = null;

  try {
    if (!sqlite3 || !activeVfsName) {
      throw new WorkerDbError('NOT_OPEN', 'Database worker has not been started.');
    }
    if (db?.isOpen()) {
      throw new WorkerDbError('INTERNAL', 'Database is already open.');
    }
    if (keyBytes.byteLength !== SALT_BYTE_LENGTH) {
      throw new WorkerDbError('INTERNAL', 'Invalid database key length.');
    }

    const rawHex = bytesToHex(keyBytes);
    nextDb = new sqlite3.oo1.DB({
      filename: '/emotionbook.db',
      vfs: activeVfsName,
      flags: 'c',
    });

    try {
      nextDb.exec("PRAGMA cipher = 'chacha20'");
      nextDb.exec(`PRAGMA key = 'raw:${rawHex}'`);
    } catch (err) {
      const message = getErrorMessage(err);
      if (message.toLowerCase().includes('encryption is not supported')) {
        throw new WorkerDbError('CIPHER_MISSING', 'Encrypted SQLite VFS is unavailable.');
      }
      throw err;
    } finally {
      keyBytes.fill(0);
    }

    try {
      nextDb.selectValue('SELECT count(*) FROM sqlite_master');
    } catch (err) {
      const rc = getSqliteResultCode(err);
      if (rc !== null && (rc & 0xff) === SQLITE_NOTADB_CODE) {
        throw new WorkerDbError('WRONG_KEY', 'Database key does not match this store.');
      }
      throw err;
    }

    nextDb.exec('PRAGMA foreign_keys = ON');
    const schemaVersion = migrate(nextDb);
    db = nextDb;
    nextDb = null;
    return { schemaVersion };
  } finally {
    keyBytes.fill(0);
    if (nextDb?.isOpen()) {
      try {
        nextDb.close();
      } catch {
        // Best-effort close on open failure
      }
    }
  }
}

function handleClose(): void {
  closeOpenDb();
  pausePoolBestEffort();
  poolUtil = null;
  activePid = null;
  activeVfsName = null;
  releaseHeldLock();
}

async function handleWipe(): Promise<void> {
  const pidToDelete = activePid;
  let wipeError: unknown = null;
  let hasError = false;
  try {
    closeOpenDb();
    if (poolUtil) {
      try {
        await poolUtil.removeVfs();
      } catch (err) {
        hasError = true;
        wipeError = err;
        pausePoolBestEffort();
      } finally {
        poolUtil = null;
      }
    }
    if (pidToDelete) {
      try {
        const root = await navigator.storage.getDirectory();
        const smDir = await root.getDirectoryHandle(STORE_ROOT_DIR, { create: false });
        await smDir.removeEntry(pidToDelete, { recursive: true });
      } catch (err) {
        if (!isNotFoundError(err) && !hasError) {
          hasError = true;
          wipeError = err;
        }
      }
    }
    if (hasError) {
      throw wipeError;
    }
  } finally {
    activePid = null;
    activeVfsName = null;
    releaseHeldLock();
  }
}

async function dispatchRequest(req: DbRequest): Promise<{ result: unknown; transfer?: Transferable[] }> {
  switch (req.kind) {
    case 'start': {
      const started = await handleStart(req.pid, req.accountHash, req.appVersion);
      const saltCopy = started.salt.slice();
      return {
        result: { salt: saltCopy, created: started.created } satisfies StartResult,
        transfer: [saltCopy.buffer],
      };
    }
    case 'open': {
      return { result: handleOpen(req.key) };
    }
    case 'listYears': {
      const currentDb = requireOpenDb();
      return { result: currentDb.transaction(() => dbOps.listYears(currentDb)) };
    }
    case 'loadYear': {
      const currentDb = requireOpenDb();
      return { result: currentDb.transaction(() => dbOps.loadYear(currentDb, req.year)) };
    }
    case 'loadAll': {
      const currentDb = requireOpenDb();
      return { result: currentDb.transaction(() => dbOps.loadAll(currentDb)) };
    }
    case 'putRecord': {
      const currentDb = requireOpenDb();
      return {
        result: currentDb.transaction('IMMEDIATE', () => dbOps.putRecord(currentDb, req.row, req.now)),
      };
    }
    case 'deleteRecord': {
      const currentDb = requireOpenDb();
      return {
        result: currentDb.transaction('IMMEDIATE', () =>
          dbOps.deleteRecord(currentDb, req.id, req.deletedAt, req.now)
        ),
      };
    }
    case 'importRows': {
      const currentDb = requireOpenDb();
      return {
        result: currentDb.transaction('IMMEDIATE', () =>
          dbOps.importRows(currentDb, req.rows, req.now)
        ),
      };
    }
    case 'mergeRemote': {
      const currentDb = requireOpenDb();
      return {
        result: currentDb.transaction('IMMEDIATE', () =>
          dbOps.mergeRemote(currentDb, req.file, req.rows, req.tombstones, req.now)
        ),
      };
    }
    case 'getDriveFiles': {
      const currentDb = requireOpenDb();
      return { result: currentDb.transaction(() => dbOps.getDriveFiles(currentDb)) };
    }
    case 'getDirtyMonths': {
      const currentDb = requireOpenDb();
      return { result: currentDb.transaction(() => dbOps.getDirtyMonths(currentDb)) };
    }
    case 'exportMonth': {
      const currentDb = requireOpenDb();
      return {
        result: currentDb.transaction(() =>
          dbOps.exportMonth(currentDb, req.month, req.tombstoneCutoff)
        ),
      };
    }
    case 'markMonthSynced': {
      const currentDb = requireOpenDb();
      currentDb.transaction('IMMEDIATE', () =>
        dbOps.markMonthSynced(currentDb, req.month, req.fileId, req.md5, req.snapshotSeq)
      );
      return { result: undefined };
    }
    case 'clearDirty': {
      const currentDb = requireOpenDb();
      currentDb.transaction('IMMEDIATE', () =>
        dbOps.clearDirty(currentDb, req.month, req.snapshotSeq)
      );
      return { result: undefined };
    }
    case 'forgetDriveFile': {
      const currentDb = requireOpenDb();
      currentDb.transaction('IMMEDIATE', () => dbOps.forgetDriveFile(currentDb, req.name));
      return { result: undefined };
    }
    case 'markLegacyTrashed': {
      const currentDb = requireOpenDb();
      currentDb.transaction('IMMEDIATE', () => dbOps.markLegacyTrashed(currentDb, req.name));
      return { result: undefined };
    }
    case 'getRecordMonths': {
      const currentDb = requireOpenDb();
      return { result: currentDb.transaction(() => dbOps.getRecordMonths(currentDb, req.ids)) };
    }
    case 'getSyncSummary': {
      const currentDb = requireOpenDb();
      return { result: currentDb.transaction(() => dbOps.getSyncSummary(currentDb)) };
    }
    case 'setKv': {
      const currentDb = requireOpenDb();
      currentDb.transaction('IMMEDIATE', () => dbOps.setKv(currentDb, req.key, req.value));
      return { result: undefined };
    }
    case 'close': {
      handleClose();
      return { result: undefined };
    }
    case 'wipe': {
      await handleWipe();
      return { result: undefined };
    }
  }
}

self.onmessage = (event: MessageEvent<DbRequestMessage>) => {
  const { id, request } = event.data;
  queue = queue.then(async () => {
    try {
      const { result, transfer } = await dispatchRequest(request);
      postResponse({ id, ok: true, result }, transfer);
    } catch (err) {
      postResponse({ id, ok: false, error: toDbErrorPayload(err) });
    }
  });
};
