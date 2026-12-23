import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateAgeIdentity, type AgeIdentity } from '../../../lib/crypto';
import { installMockBrowserEnv, type MockWindowEnv } from '../../../test/browserEnv';
import { FakeDriveGateway } from '../../../test/fakeDriveGateway';
import { createInMemoryDbClient, openMemoryDb } from '../../../test/sqlite3mcNode';
import { getLiveSyncState, setLiveSyncState } from '../sync/liveState';
import { readPrefs, writePrefs } from '../sync/prefs';
import { readStatusBeacon, writeStatusBeacon } from '../sync/statusBeacon';
import { DbClientError, type EmotionBookDbClient } from './dbClient';
import { cancelEnrollment, enrollLocalStore, removeLocalStoreData } from './enrollment';

describe('enrollment and removal (WP-7 / WP-9)', () => {
  let identity: AgeIdentity;
  let env: MockWindowEnv;
  const originalNavigator = globalThis.navigator;
  const originalWorker = globalThis.Worker;
  const originalFileHandle = (globalThis as { FileSystemFileHandle?: unknown }).FileSystemFileHandle;

  beforeAll(async () => {
    identity = await generateAgeIdentity();
  });

  beforeEach(() => {
    env = installMockBrowserEnv();
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: originalNavigator,
      configurable: true,
      writable: true,
    });
    if (originalWorker === undefined) {
      delete (globalThis as { Worker?: unknown }).Worker;
    } else {
      vi.stubGlobal('Worker', originalWorker);
    }
    if (originalFileHandle === undefined) {
      delete (globalThis as { FileSystemFileHandle?: unknown }).FileSystemFileHandle;
    } else {
      Object.defineProperty(globalThis, 'FileSystemFileHandle', {
        value: originalFileHandle,
        configurable: true,
        writable: true,
      });
    }
    env.restore();
  });

  function installSupportedNavigator(opts?: {
    persistedResult?: boolean;
    persistResult?: boolean;
    persistFn?: () => Promise<boolean>;
    lockAvailable?: boolean;
    onRemoveEntry?: (name: string) => void;
  }) {
    const removeEntry = vi.fn(async (name: string) => {
      opts?.onRemoveEntry?.(name);
    });
    const smDir = { removeEntry };
    const rootDir = {
      getDirectoryHandle: vi.fn(async () => smDir),
    };
    class MockFileSystemFileHandle {
      createSyncAccessHandle() {
        return Promise.resolve({});
      }
    }
    Object.defineProperty(globalThis, 'FileSystemFileHandle', {
      value: MockFileSystemFileHandle,
      configurable: true,
      writable: true,
    });
    vi.stubGlobal('Worker', class MockWorker {});
    const persist = vi.fn(opts?.persistFn ?? (async () => opts?.persistResult ?? false));
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        storage: {
          getDirectory: async () => rootDir,
          persisted: async () => opts?.persistedResult ?? false,
          persist,
        },
        locks: {
          request: async (
            _name: string,
            _opts: unknown,
            cb: (lock: object | null) => Promise<void>
          ) => {
            await cb(opts?.lockAvailable === false ? null : {});
          },
        },
      },
      configurable: true,
      writable: true,
    });
    return { removeEntry, persist };
  }

  it('rejects enrollment with UNSUPPORTED when OPFS APIs are unavailable', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      configurable: true,
      writable: true,
    });
    const gateway = new FakeDriveGateway();
    await expect(
      enrollLocalStore({
        pid: 'pid-u',
        accountHash: 'hash',
        identity,
        gateway,
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('enrolls with denied persist() warning flag and reuses already-open client on retry', async () => {
    installSupportedNavigator({ persistResult: false });
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const result = await enrollLocalStore({
        pid: 'test-pid',
        accountHash: 'acct-hash',
        identity,
        gateway,
        client,
        now: () => 10_000,
      });

      expect(result.persisted).toBe(false);
      expect(result.bootstrap.totalFiles).toBe(0);
      expect(readStatusBeacon('test-pid')?.enrolled).toBe(true);
      expect(getLiveSyncState('test-pid').open).toBe(true);
    } finally {
      db.close();
    }
  });

  it('skips persist() when already persisted and times out if persist() prompt stays pending', async () => {
    vi.useFakeTimers();
    try {
      const db = await openMemoryDb();
      try {
        const client = createInMemoryDbClient(db);
        const gateway = new FakeDriveGateway();

        const already = installSupportedNavigator({ persistedResult: true });
        const r1 = await enrollLocalStore({
          pid: 'test-pid',
          accountHash: 'acct-hash',
          identity,
          gateway,
          client,
          now: () => 10_000,
        });
        expect(r1.persisted).toBe(true);
        expect(already.persist).not.toHaveBeenCalled();

        const hanging = installSupportedNavigator({
          persistedResult: false,
          persistFn: () => new Promise<boolean>(() => {}),
        });
        const pendingEnroll = enrollLocalStore({
          pid: 'test-pid',
          accountHash: 'acct-hash',
          identity,
          gateway,
          client,
          now: () => 11_000,
        });
        await vi.advanceTimersByTimeAsync(2000);
        const r2 = await pendingEnroll;
        expect(hanging.persist).toHaveBeenCalledTimes(1);
        expect(r2.persisted).toBe(false);
      } finally {
        db.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancelEnrollment wipes open store and clears beacon, prefs, and liveState', async () => {
    installSupportedNavigator();
    const pid = 'pid-open';
    writeStatusBeacon(pid, { enrolled: true, lastSyncAt: 100 });
    writePrefs(pid, { syncOnOpen: true });
    setLiveSyncState(pid, { open: true, unsyncedCount: 2 });

    const callSpy = vi.fn(async () => undefined);
    const openClient = {
      isOpen: true,
      isStarted: true,
      pid,
      call: callSpy,
    } as unknown as EmotionBookDbClient;

    await cancelEnrollment(pid, openClient);
    expect(callSpy).toHaveBeenCalledWith({ kind: 'wipe' });
    expect(readStatusBeacon(pid)).toBeNull();
    expect(readPrefs(pid).syncOnOpen).toBe(false);
    expect(getLiveSyncState(pid).open).toBe(false);
  });

  it('removeLocalStoreData checks Web Lock when closed and refuses LOCKED_BY_OTHER_TAB', async () => {
    const pid = 'pid-closed';
    writeStatusBeacon(pid, { enrolled: true });
    const closedClient = {
      isOpen: false,
      isStarted: false,
      pid: null,
    } as unknown as EmotionBookDbClient;

    const locked = installSupportedNavigator({ lockAvailable: false });
    await expect(removeLocalStoreData(pid, closedClient)).rejects.toBeInstanceOf(DbClientError);
    expect(locked.removeEntry).not.toHaveBeenCalled();
    expect(readStatusBeacon(pid)?.enrolled).toBe(true);

    // When a sync is running in the same tab, surface the syncing-specific message (M-09).
    setLiveSyncState(pid, { syncing: true });
    await expect(removeLocalStoreData(pid, closedClient)).rejects.toMatchObject({
      code: 'LOCKED_BY_OTHER_TAB',
      message: expect.stringMatching(/currently syncing/i),
    });
    setLiveSyncState(pid, { syncing: false });

    const unlocked = installSupportedNavigator({ lockAvailable: true });
    await removeLocalStoreData(pid, closedClient);
    expect(unlocked.removeEntry).toHaveBeenCalledWith(pid, { recursive: true });
    expect(readStatusBeacon(pid)).toBeNull();
  });
});
