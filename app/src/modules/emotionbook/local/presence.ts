export interface LocalStoreMeta {
  v: 1;
  salt: string;
  accountHash: string;
  createdAt: string;
  appVersion: string;
}

export const STORE_ROOT_DIR = 'sm';
export const META_FILE_NAME = 'meta.json';
export const SALT_BYTE_LENGTH = 32;

const PID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export function isValidStorePid(pid: string): boolean {
  return PID_PATTERN.test(pid);
}

export function isNotFoundError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotFoundError';
}

export function isLocalStoreSupported(): boolean {
  // Note: FileSystemFileHandle.prototype.createSyncAccessHandle is [Exposed=DedicatedWorker],
  // so it is absent on Window scope and verified inside db.worker.ts during start().
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function' &&
    typeof FileSystemFileHandle !== 'undefined' &&
    typeof navigator.locks?.request === 'function' &&
    typeof Worker !== 'undefined'
  );
}

export function encodeSaltBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeSaltBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLength));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function parseLocalStoreMeta(raw: string): LocalStoreMeta | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 1) return null;
    if (typeof obj.salt !== 'string' || !obj.salt) return null;
    if (typeof obj.accountHash !== 'string' || !obj.accountHash) return null;
    if (typeof obj.createdAt !== 'string' || !obj.createdAt) return null;
    if (typeof obj.appVersion !== 'string' || !obj.appVersion) return null;
    const saltBytes = decodeSaltBase64Url(obj.salt);
    if (saltBytes.byteLength !== SALT_BYTE_LENGTH) return null;
    return {
      v: 1,
      salt: obj.salt,
      accountHash: obj.accountHash,
      createdAt: obj.createdAt,
      appVersion: obj.appVersion,
    };
  } catch {
    return null;
  }
}

async function getStoreRootDir(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') {
    return null;
  }
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(STORE_ROOT_DIR, { create: false });
  } catch (err) {
    if (isNotFoundError(err)) return null;
    throw err;
  }
}

export type LocalStoreInspection =
  | { status: 'missing' }
  | { status: 'corrupt' }
  | { status: 'valid'; meta: LocalStoreMeta };

export async function inspectLocalStore(pid: string): Promise<LocalStoreInspection> {
  if (!isValidStorePid(pid)) return { status: 'missing' };
  const smDir = await getStoreRootDir();
  if (!smDir) return { status: 'missing' };
  try {
    const pidDir = await smDir.getDirectoryHandle(pid, { create: false });
    const metaHandle = await pidDir.getFileHandle(META_FILE_NAME, { create: false });
    const file = await metaHandle.getFile();
    const meta = parseLocalStoreMeta(await file.text());
    return meta ? { status: 'valid', meta } : { status: 'corrupt' };
  } catch (err) {
    if (isNotFoundError(err)) return { status: 'missing' };
    throw err;
  }
}

export async function readMeta(pid: string): Promise<LocalStoreMeta | null> {
  const inspection = await inspectLocalStore(pid);
  return inspection.status === 'valid' ? inspection.meta : null;
}

export async function hasLocalStore(pid: string): Promise<boolean> {
  const inspection = await inspectLocalStore(pid);
  return inspection.status === 'valid';
}

export async function readAccountHash(pid: string): Promise<string | null> {
  const meta = await readMeta(pid);
  return meta ? meta.accountHash : null;
}

export async function listStores(): Promise<{ pid: string; accountHash: string }[]> {
  const smDir = await getStoreRootDir();
  if (!smDir) return [];

  const stores: { pid: string; accountHash: string }[] = [];
  const iterable = smDir as unknown as {
    entries(): AsyncIterable<[string, FileSystemHandle]>;
  };

  for await (const [name, handle] of iterable.entries()) {
    if (handle.kind !== 'directory' || !isValidStorePid(name)) continue;
    try {
      const meta = await readMeta(name);
      if (meta) {
        stores.push({ pid: name, accountHash: meta.accountHash });
      }
    } catch (err) {
      const errName = err instanceof Error ? err.name : 'unknown';
      console.warn(`Skipping unreadable EmotionBook store entry (${errName}).`);
    }
  }

  return stores;
}

export async function removeLocalStore(pid: string): Promise<void> {
  if (!isValidStorePid(pid)) return;
  const smDir = await getStoreRootDir();
  if (!smDir) return;
  try {
    await smDir.removeEntry(pid, { recursive: true });
  } catch (err) {
    if (isNotFoundError(err)) return;
    throw err;
  }
}
