import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMockBrowserEnv, type MockWindowEnv } from '../../../test/browserEnv';
import {
  clearStatusBeacon,
  markUnsynced,
  parseStatusBeacon,
  readStatusBeacon,
  statusBeaconKey,
  subscribeStatusBeacon,
  writeStatusBeacon,
} from './statusBeacon';

describe('statusBeacon (WP-9)', () => {
  let env: MockWindowEnv;

  beforeEach(() => {
    env = installMockBrowserEnv();
  });

  afterEach(() => {
    env.restore();
  });

  it('parses valid v1 payloads and rejects corrupt or wrong-version entries', () => {
    expect(parseStatusBeacon(null)).toBeNull();
    expect(parseStatusBeacon('{bad json')).toBeNull();
    expect(parseStatusBeacon(JSON.stringify({ v: 2, enrolled: true }))).toBeNull();
    expect(parseStatusBeacon(JSON.stringify({ v: 1, enrolled: 'yes' }))).toBeNull();
    expect(
      parseStatusBeacon(
        JSON.stringify({
          v: 1,
          enrolled: true,
          lastSyncAt: -1,
          unsyncedSince: 5000,
          lastError: '   ',
        })
      )
    ).toEqual({
      v: 1,
      enrolled: true,
      lastSyncAt: null,
      unsyncedSince: 5000,
      lastError: null,
    });
  });

  it('writes patches, preserves oldest unsyncedSince in markUnsynced, and notifies same/other tabs', () => {
    const pid = 'pid-beacon';
    const cb = vi.fn();
    const unsub = subscribeStatusBeacon(pid, cb);

    expect(readStatusBeacon(pid)).toBeNull();
    markUnsynced(pid, 1000);
    expect(readStatusBeacon(pid)).toEqual({
      v: 1,
      enrolled: true,
      lastSyncAt: null,
      unsyncedSince: 1000,
      lastError: null,
    });
    expect(cb).toHaveBeenCalledTimes(1);

    // Calling markUnsynced again keeps original unsyncedSince (1000).
    markUnsynced(pid, 9999);
    expect(readStatusBeacon(pid)?.unsyncedSince).toBe(1000);
    expect(cb).toHaveBeenCalledTimes(1);

    writeStatusBeacon(pid, { lastSyncAt: 2000, unsyncedSince: null, lastError: 'network' });
    expect(readStatusBeacon(pid)).toEqual({
      v: 1,
      enrolled: true,
      lastSyncAt: 2000,
      unsyncedSince: null,
      lastError: 'network',
    });
    expect(cb).toHaveBeenCalledTimes(2);

    // Cross-tab storage event for matching key and null key trigger callback; unrelated key does not.
    env.windowTarget.dispatchEvent(new StorageEvent('storage', { key: 'other-key' }));
    expect(cb).toHaveBeenCalledTimes(2);
    env.windowTarget.dispatchEvent(new StorageEvent('storage', { key: statusBeaconKey(pid) }));
    env.windowTarget.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(cb).toHaveBeenCalledTimes(4);

    clearStatusBeacon(pid);
    expect(readStatusBeacon(pid)).toBeNull();
    expect(cb).toHaveBeenCalledTimes(5);

    unsub();
    writeStatusBeacon(pid, { enrolled: true });
    expect(cb).toHaveBeenCalledTimes(5);
  });
});
