import { describe, expect, it, vi } from 'vitest';
import type { AgeIdentity } from '../../../lib/crypto';
import { getLiveSyncState, clearLiveSyncState } from '../sync/liveState';
import { DbClientError, type EmotionBookDbClient } from './dbClient';
import { openLocalStore, openLocalStoreOnce } from './openLocalStore';

describe('openLocalStore (WP-5 / WP-7)', () => {
  const identity: AgeIdentity = {
    publicKey: 'age1examplepublickey',
    secretKey: 'AGE-SECRET-KEY-1OPENLOCALSTORETESTKEY',
  };

  it('orchestrates start -> deriveDbKey -> open and records live sync state', async () => {
    const pid = 'pid-open-ok';
    clearLiveSyncState(pid);
    const salt = new Uint8Array(32).fill(4);
    let receivedKey: Uint8Array | null = null;

    const client = {
      start: vi.fn(async () => ({ salt, created: true })),
      open: vi.fn(async (key: Uint8Array) => {
        receivedKey = key.slice();
        return { schemaVersion: 1 };
      }),
      shutdown: vi.fn(async () => {}),
    } as unknown as EmotionBookDbClient;

    const result = await openLocalStore({
      pid,
      accountHash: 'acct-1',
      identity,
      appVersion: '1.1.0',
      client,
    });

    expect(result).toEqual({ created: true, schemaVersion: 1 });
    expect(client.start).toHaveBeenCalledWith(pid, 'acct-1', '1.1.0');
    expect(receivedKey).not.toBeNull();
    expect(receivedKey!).toHaveLength(32);
    expect(getLiveSyncState(pid)).toMatchObject({ open: true, schemaVersion: 1 });
    clearLiveSyncState(pid);
  });

  it('zeroes dbKey and shuts down with open-failed when open rejects', async () => {
    const pid = 'pid-open-fail';
    const salt = new Uint8Array(32).fill(8);
    let capturedKeyRef: Uint8Array | null = null;

    const client = {
      start: vi.fn(async () => ({ salt, created: false })),
      open: vi.fn(async (key: Uint8Array) => {
        capturedKeyRef = key;
        throw new DbClientError('WRONG_KEY', 'Bad key');
      }),
      shutdown: vi.fn(async () => {}),
    } as unknown as EmotionBookDbClient;

    await expect(
      openLocalStore({
        pid,
        accountHash: 'acct-1',
        identity,
        client,
      })
    ).rejects.toMatchObject({ code: 'WRONG_KEY' });

    expect(capturedKeyRef).not.toBeNull();
    expect(capturedKeyRef!.every((b) => b === 0)).toBe(true);
    expect(client.shutdown).toHaveBeenCalledWith('open-failed');
  });

  it('deduplicates concurrent openLocalStoreOnce calls and skips restarting an open client (H-01)', async () => {
    const pid = 'pid-once';
    clearLiveSyncState(pid);
    const salt = new Uint8Array(32).fill(3);
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });

    let openFlag = false;
    let pidVal: string | null = null;
    const client = {
      get isOpen() {
        return openFlag;
      },
      get pid() {
        return pidVal;
      },
      start: vi.fn(async (p: string) => {
        await startGate;
        pidVal = p;
        return { salt, created: false };
      }),
      open: vi.fn(async () => {
        openFlag = true;
        return { schemaVersion: 1 };
      }),
      shutdown: vi.fn(async () => {
        openFlag = false;
        pidVal = null;
      }),
    } as unknown as EmotionBookDbClient;

    const p1 = openLocalStoreOnce({ pid, accountHash: 'acct-1', identity, client });
    const p2 = openLocalStoreOnce({ pid, accountHash: 'acct-1', identity, client });
    releaseStart();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ created: false, schemaVersion: 1 });
    expect(r2).toEqual({ created: false, schemaVersion: 1 });
    expect(client.start).toHaveBeenCalledTimes(1);
    expect(client.open).toHaveBeenCalledTimes(1);

    // Calling again once open returns without calling start() or open().
    const r3 = await openLocalStoreOnce({ pid, accountHash: 'acct-1', identity, client });
    expect(r3).toEqual({ created: false, schemaVersion: 1 });
    expect(client.start).toHaveBeenCalledTimes(1);
    clearLiveSyncState(pid);
  });
});
