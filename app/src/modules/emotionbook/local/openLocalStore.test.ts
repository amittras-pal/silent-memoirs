import { describe, expect, it, vi } from 'vitest';
import type { AgeIdentity } from '../../../lib/crypto';
import { getLiveSyncState, clearLiveSyncState } from '../sync/liveState';
import { DbClientError, type EmotionBookDbClient } from './dbClient';
import { openLocalStore } from './openLocalStore';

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
});
