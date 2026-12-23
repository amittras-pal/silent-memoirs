import { afterEach, describe, expect, it } from 'vitest';
import {
  decodeSaltBase64Url,
  encodeSaltBase64Url,
  hasLocalStore,
  inspectLocalStore,
  isLocalStoreSupported,
  isNotFoundError,
  isValidStorePid,
  listStores,
  META_FILE_NAME,
  parseLocalStoreMeta,
  readAccountHash,
  readMeta,
  removeLocalStore,
  SALT_BYTE_LENGTH,
  STORE_ROOT_DIR,
} from './presence';

interface MockEntry {
  kind: 'file' | 'directory';
  content?: string;
  children?: Map<string, MockEntry>;
}

function makeNotFoundError(): DOMException {
  return new DOMException('Entry not found', 'NotFoundError');
}

function createMockOpfs(rootEntries: Map<string, MockEntry>) {
  function toDirHandle(entries: Map<string, MockEntry>): FileSystemDirectoryHandle {
    return {
      kind: 'directory',
      name: '',
      async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
        const existing = entries.get(name);
        if (existing) {
          if (existing.kind !== 'directory' || !existing.children) {
            throw new DOMException('Type mismatch', 'TypeMismatchError');
          }
          return toDirHandle(existing.children);
        }
        if (opts?.create) {
          const children = new Map<string, MockEntry>();
          entries.set(name, { kind: 'directory', children });
          return toDirHandle(children);
        }
        throw makeNotFoundError();
      },
      async getFileHandle(name: string) {
        const existing = entries.get(name);
        if (!existing || existing.kind !== 'file') {
          throw makeNotFoundError();
        }
        return {
          kind: 'file',
          name,
          async getFile() {
            return {
              async text() {
                return existing.content ?? '';
              },
            };
          },
        } as unknown as FileSystemFileHandle;
      },
      async removeEntry(name: string) {
        if (!entries.has(name)) {
          throw makeNotFoundError();
        }
        entries.delete(name);
      },
      async *entries() {
        for (const [name, entry] of entries) {
          yield [
            name,
            {
              kind: entry.kind,
              name,
            } as FileSystemHandle,
          ];
        }
      },
    } as unknown as FileSystemDirectoryHandle;
  }

  return toDirHandle(rootEntries);
}

describe('presence (WP-5)', () => {
  const originalNavigator = globalThis.navigator;

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: originalNavigator,
      configurable: true,
      writable: true,
    });
  });

  function installOpfs(rootEntries: Map<string, MockEntry>) {
    const rootHandle = createMockOpfs(rootEntries);
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        storage: {
          getDirectory: async () => rootHandle,
        },
      },
      configurable: true,
      writable: true,
    });
  }

  it('validates pids, NotFoundError helper, and base64url salt round-trips', () => {
    expect(isValidStorePid('abc123_def-456')).toBe(true);
    expect(isValidStorePid('../escape')).toBe(false);
    expect(isValidStorePid('')).toBe(false);
    expect(isValidStorePid('a/b')).toBe(false);

    expect(isNotFoundError(makeNotFoundError())).toBe(true);
    expect(isNotFoundError(new Error('nope'))).toBe(false);

    const salt = new Uint8Array(SALT_BYTE_LENGTH);
    for (let i = 0; i < salt.length; i++) salt[i] = (i * 13 + 250) % 256;
    const encoded = encodeSaltBase64Url(salt);
    expect(encoded).not.toMatch(/[+/=]/);
    expect(decodeSaltBase64Url(encoded)).toEqual(salt);
  });

  it('parses valid v1 LocalStoreMeta and rejects corrupt/wrong-version/short-salt payloads', () => {
    const validSalt = encodeSaltBase64Url(new Uint8Array(SALT_BYTE_LENGTH).fill(7));
    const validJson = JSON.stringify({
      v: 1,
      salt: validSalt,
      accountHash: 'acct-hash',
      createdAt: '2026-12-22T00:00:00.000Z',
      appVersion: '1.1.0',
    });
    expect(parseLocalStoreMeta(validJson)).toEqual({
      v: 1,
      salt: validSalt,
      accountHash: 'acct-hash',
      createdAt: '2026-12-22T00:00:00.000Z',
      appVersion: '1.1.0',
    });

    expect(parseLocalStoreMeta('{bad')).toBeNull();
    expect(parseLocalStoreMeta(JSON.stringify({ v: 2, salt: validSalt, accountHash: 'a', createdAt: 'x', appVersion: '1' }))).toBeNull();
    expect(
      parseLocalStoreMeta(
        JSON.stringify({
          v: 1,
          salt: encodeSaltBase64Url(new Uint8Array(16)),
          accountHash: 'a',
          createdAt: 'x',
          appVersion: '1',
        })
      )
    ).toBeNull();
  });

  it('reads, lists, checks presence, and removes OPFS stores while skipping invalid entries', async () => {
    const saltA = encodeSaltBase64Url(new Uint8Array(SALT_BYTE_LENGTH).fill(1));
    const saltB = encodeSaltBase64Url(new Uint8Array(SALT_BYTE_LENGTH).fill(2));

    const smChildren = new Map<string, MockEntry>([
      [
        'pid-a',
        {
          kind: 'directory',
          children: new Map([
            [
              META_FILE_NAME,
              {
                kind: 'file',
                content: JSON.stringify({
                  v: 1,
                  salt: saltA,
                  accountHash: 'hash-1',
                  createdAt: '2026-12-22T00:00:00.000Z',
                  appVersion: '1.1.0',
                }),
              },
            ],
          ]),
        },
      ],
      [
        'pid-b',
        {
          kind: 'directory',
          children: new Map([
            [
              META_FILE_NAME,
              {
                kind: 'file',
                content: JSON.stringify({
                  v: 1,
                  salt: saltB,
                  accountHash: 'hash-2',
                  createdAt: '2026-12-22T01:00:00.000Z',
                  appVersion: '1.1.0',
                }),
              },
            ],
          ]),
        },
      ],
      ['bad..pid', { kind: 'directory', children: new Map() }],
      ['stray-file.txt', { kind: 'file', content: 'ignore' }],
      ['empty-dir', { kind: 'directory', children: new Map() }],
    ]);

    installOpfs(new Map([[STORE_ROOT_DIR, { kind: 'directory', children: smChildren }]]));

    expect(await hasLocalStore('pid-a')).toBe(true);
    expect(await hasLocalStore('missing')).toBe(false);
    expect(await hasLocalStore('../bad')).toBe(false);
    expect(await readAccountHash('pid-a')).toBe('hash-1');
    expect(await readMeta('missing')).toBeNull();
    expect(await listStores()).toEqual([
      { pid: 'pid-a', accountHash: 'hash-1' },
      { pid: 'pid-b', accountHash: 'hash-2' },
    ]);

    await removeLocalStore('pid-a');
    await removeLocalStore('missing'); // no-op
    await removeLocalStore('../invalid'); // no-op
    expect(await hasLocalStore('pid-a')).toBe(false);
    expect(await listStores()).toEqual([{ pid: 'pid-b', accountHash: 'hash-2' }]);
  });

  it('isLocalStoreSupported does not require worker-only createSyncAccessHandle on the main thread', () => {
    const originalFileHandle = (globalThis as { FileSystemFileHandle?: unknown }).FileSystemFileHandle;
    const originalWorker = (globalThis as { Worker?: unknown }).Worker;
    try {
      class WindowFileSystemFileHandle {}
      Object.defineProperty(globalThis, 'FileSystemFileHandle', {
        value: WindowFileSystemFileHandle,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'Worker', {
        value: class MockWorker {},
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          storage: { getDirectory: async () => ({}) },
          locks: { request: async () => {} },
        },
        configurable: true,
        writable: true,
      });
      expect(isLocalStoreSupported()).toBe(true);

      Object.defineProperty(globalThis, 'navigator', {
        value: { storage: { getDirectory: async () => ({}) } },
        configurable: true,
        writable: true,
      });
      expect(isLocalStoreSupported()).toBe(false);
    } finally {
      if (originalFileHandle === undefined) {
        delete (globalThis as { FileSystemFileHandle?: unknown }).FileSystemFileHandle;
      } else {
        Object.defineProperty(globalThis, 'FileSystemFileHandle', {
          value: originalFileHandle,
          configurable: true,
          writable: true,
        });
      }
      if (originalWorker === undefined) {
        delete (globalThis as { Worker?: unknown }).Worker;
      } else {
        Object.defineProperty(globalThis, 'Worker', {
          value: originalWorker,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it('distinguishes corrupt/0-byte meta.json from missing stores (H-04)', async () => {
    const smChildren = new Map<string, MockEntry>([
      [
        'pid-empty',
        {
          kind: 'directory',
          children: new Map([[META_FILE_NAME, { kind: 'file', content: '' }]]),
        },
      ],
      [
        'pid-badjson',
        {
          kind: 'directory',
          children: new Map([[META_FILE_NAME, { kind: 'file', content: '{broken' }]]),
        },
      ],
    ]);

    installOpfs(new Map([[STORE_ROOT_DIR, { kind: 'directory', children: smChildren }]]));

    expect(await inspectLocalStore('pid-empty')).toEqual({ status: 'corrupt' });
    expect(await inspectLocalStore('pid-badjson')).toEqual({ status: 'corrupt' });
    expect(await inspectLocalStore('pid-missing')).toEqual({ status: 'missing' });
    expect(await hasLocalStore('pid-empty')).toBe(false);
    expect(await readMeta('pid-badjson')).toBeNull();

    await removeLocalStore('pid-empty');
    expect(await inspectLocalStore('pid-empty')).toEqual({ status: 'missing' });
  });

  it('listStores skips unreadable entries while returning healthy stores (L-03)', async () => {
    const validSalt = encodeSaltBase64Url(new Uint8Array(SALT_BYTE_LENGTH).fill(9));
    const smChildren = new Map<string, MockEntry>([
      ['pid-broken', { kind: 'directory', children: new Map([[META_FILE_NAME, { kind: 'file', content: '' }]]) }],
      [
        'pid-ok',
        {
          kind: 'directory',
          children: new Map([
            [
              META_FILE_NAME,
              {
                kind: 'file',
                content: JSON.stringify({
                  v: 1,
                  salt: validSalt,
                  accountHash: 'hash-ok',
                  createdAt: '2026-12-23T00:00:00.000Z',
                  appVersion: '1.1.0',
                }),
              },
            ],
          ]),
        },
      ],
    ]);

    const baseRoot = createMockOpfs(new Map([[STORE_ROOT_DIR, { kind: 'directory', children: smChildren }]]));
    const wrappedRoot = {
      ...baseRoot,
      async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
        const smHandle = await baseRoot.getDirectoryHandle(name, opts);
        return {
          ...smHandle,
          async getDirectoryHandle(pidName: string, innerOpts?: { create?: boolean }) {
            if (pidName === 'pid-broken') {
              throw new DOMException('Permission denied', 'NotAllowedError');
            }
            return smHandle.getDirectoryHandle(pidName, innerOpts);
          },
          entries: smHandle.entries.bind(smHandle),
        };
      },
    } as unknown as FileSystemDirectoryHandle;

    Object.defineProperty(globalThis, 'navigator', {
      value: { storage: { getDirectory: async () => wrappedRoot } },
      configurable: true,
      writable: true,
    });

    expect(await listStores()).toEqual([{ pid: 'pid-ok', accountHash: 'hash-ok' }]);
  });
});
