import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgeIdentity } from '../../../lib/crypto';
import type { GoogleDriveStorage } from '../../../lib/storage';
import { installMockBrowserEnv, type MockWindowEnv } from '../../../test/browserEnv';
import { writeStatusBeacon, readStatusBeacon } from '../sync/statusBeacon';
import type { LocalStoreInspection } from './presence';

const mockState = {
  inspection: { status: 'missing' } as LocalStoreInspection,
  openedCreated: false,
  isOpen: false,
  pid: null as string | null,
  wipeCalls: 0,
  openCalls: 0,
  bootstrapCalls: 0,
  syncCalls: 0,
  openGate: null as Promise<void> | null,
};

vi.mock('./presence', () => ({
  inspectLocalStore: vi.fn(async () => mockState.inspection),
}));

vi.mock('./openLocalStore', () => ({
  openLocalStoreOnce: vi.fn(async (args: { pid: string }) => {
    mockState.openCalls++;
    if (mockState.openGate) {
      await mockState.openGate;
    }
    mockState.isOpen = true;
    mockState.pid = args.pid;
    return { created: mockState.openedCreated, schemaVersion: 1 };
  }),
}));

vi.mock('./dbClient', () => {
  class MockDbClientError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.name = 'DbClientError';
      this.code = code;
    }
  }
  return {
    DbClientError: MockDbClientError,
    dbClient: {
      get isOpen() {
        return mockState.isOpen;
      },
      get pid() {
        return mockState.pid;
      },
      call: vi.fn(async (req: { kind: string }) => {
        if (req.kind === 'wipe') {
          mockState.wipeCalls++;
          mockState.isOpen = false;
          mockState.pid = null;
          return undefined;
        }
        if (req.kind === 'getSyncSummary') {
          return {
            unsyncedCount: 0,
            unsyncedSince: null,
            lastSyncAt: 1000,
            lastError: null,
            bootstrapState: 'complete',
          };
        }
        return undefined;
      }),
      shutdown: vi.fn(async () => {
        mockState.isOpen = false;
        mockState.pid = null;
      }),
    },
  };
});

vi.mock('./bootstrap', () => ({
  bootstrapLocalStore: vi.fn(async () => {
    mockState.bootstrapCalls++;
    return { pulledFiles: [], skippedFiles: 0, totalFiles: 0, invalidCount: 0 };
  }),
}));

vi.mock('./syncEngine', () => ({
  syncEmotionBook: vi.fn(async () => {
    mockState.syncCalls++;
    return { pulled: [], uploaded: [], trashed: [], remoteWins: 0, durationMs: 1 };
  }),
}));

describe('syncEmotionBookNow (H-01, H-03, H-04)', () => {
  let env: MockWindowEnv;
  const identity: AgeIdentity = {
    publicKey: 'age1testpublic',
    secretKey: 'AGE-SECRET-KEY-1SYNCENTRYTESTKEY',
  };
  const storage = {
    listDirectoryItems: async () => [],
  } as unknown as GoogleDriveStorage;

  beforeEach(() => {
    env = installMockBrowserEnv();
    mockState.inspection = { status: 'missing' };
    mockState.openedCreated = false;
    mockState.isOpen = false;
    mockState.pid = null;
    mockState.wipeCalls = 0;
    mockState.openCalls = 0;
    mockState.bootstrapCalls = 0;
    mockState.syncCalls = 0;
    mockState.openGate = null;
  });

  afterEach(() => {
    env.restore();
  });

  it('refuses to recreate store or clear unsyncedSince when enrolled store was evicted (H-03)', async () => {
    const { syncEmotionBookNow } = await import('./syncEntry');
    const pid = 'pid-evicted';
    writeStatusBeacon(pid, { enrolled: true, unsyncedSince: 12345 });
    mockState.inspection = { status: 'missing' };

    await expect(
      syncEmotionBookNow({
        storage,
        identity,
        pid,
        accountHash: 'acct-1',
        ensureFreshToken: async () => {},
        reason: 'app-open',
      })
    ).rejects.toMatchObject({ code: 'DATA_CLEARED' });

    expect(mockState.openCalls).toBe(0);
    expect(mockState.bootstrapCalls).toBe(0);
    expect(readStatusBeacon(pid)).toMatchObject({
      enrolled: true,
      unsyncedSince: 12345,
    });
  });

  it('wipes stub and preserves statusBeacon if store disappears between inspect and open (H-03)', async () => {
    const { syncEmotionBookNow } = await import('./syncEntry');
    const pid = 'pid-race-evict';
    writeStatusBeacon(pid, { enrolled: true, unsyncedSince: 55555 });
    mockState.inspection = {
      status: 'valid',
      meta: {
        v: 1,
        salt: 's',
        accountHash: 'acct-1',
        createdAt: '2026-12-22T00:00:00.000Z',
        appVersion: '1.1.0',
      },
    };
    mockState.openedCreated = true;

    await expect(
      syncEmotionBookNow({
        storage,
        identity,
        pid,
        accountHash: 'acct-1',
        ensureFreshToken: async () => {},
        reason: 'manual',
      })
    ).rejects.toMatchObject({ code: 'DATA_CLEARED' });

    expect(mockState.wipeCalls).toBe(1);
    expect(mockState.bootstrapCalls).toBe(0);
    expect(readStatusBeacon(pid)?.unsyncedSince).toBe(55555);
  });

  it('rejects with STORE_CORRUPT without touching statusBeacon when meta.json is corrupt (H-04)', async () => {
    const { syncEmotionBookNow } = await import('./syncEntry');
    const pid = 'pid-corrupt';
    writeStatusBeacon(pid, { enrolled: true, unsyncedSince: 77777 });
    mockState.inspection = { status: 'corrupt' };

    await expect(
      syncEmotionBookNow({
        storage,
        identity,
        pid,
        accountHash: 'acct-1',
        ensureFreshToken: async () => {},
        reason: 'manual',
      })
    ).rejects.toMatchObject({ code: 'STORE_CORRUPT' });

    expect(mockState.openCalls).toBe(0);
    expect(readStatusBeacon(pid)?.unsyncedSince).toBe(77777);
  });

  it('deduplicates concurrent syncEmotionBookNow calls for the same pid (H-01)', async () => {
    const { syncEmotionBookNow } = await import('./syncEntry');
    const pid = 'pid-singleflight';
    mockState.inspection = {
      status: 'valid',
      meta: {
        v: 1,
        salt: 's',
        accountHash: 'acct-1',
        createdAt: '2026-12-22T00:00:00.000Z',
        appVersion: '1.1.0',
      },
    };
    let releaseOpen!: () => void;
    mockState.openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });

    const args = {
      storage,
      identity,
      pid,
      accountHash: 'acct-1',
      ensureFreshToken: async () => {},
      reason: 'manual' as const,
    };
    const p1 = syncEmotionBookNow(args);
    const p2 = syncEmotionBookNow(args);
    expect(p1).toBe(p2);

    releaseOpen();
    await Promise.all([p1, p2]);
    expect(mockState.openCalls).toBe(1);
    expect(mockState.syncCalls).toBe(1);
  });
});
