import { describe, expect, it, vi } from 'vitest';
import {
  clearLiveSyncState,
  EMPTY_LIVE_SYNC_STATE,
  getLiveSyncState,
  setLiveSyncState,
  subscribeLiveSyncState,
} from './liveState';

describe('liveState (WP-7 / WP-9)', () => {
  it('merges patches, notifies per-pid subscribers, and clears state cleanly', () => {
    const pid = 'pid-live-test';
    const cb = vi.fn();
    expect(getLiveSyncState(null)).toBe(EMPTY_LIVE_SYNC_STATE);
    expect(getLiveSyncState(pid)).toBe(EMPTY_LIVE_SYNC_STATE);

    const unsubNull = subscribeLiveSyncState(null, cb);
    unsubNull();

    const unsub = subscribeLiveSyncState(pid, cb);
    setLiveSyncState(pid, { open: true, schemaVersion: 1 });
    expect(getLiveSyncState(pid)).toMatchObject({
      open: true,
      schemaVersion: 1,
      unsyncedCount: null,
      syncing: false,
    });
    expect(cb).toHaveBeenCalledTimes(1);

    setLiveSyncState(pid, { unsyncedCount: 4, syncing: true });
    expect(getLiveSyncState(pid)).toMatchObject({
      open: true,
      schemaVersion: 1,
      unsyncedCount: 4,
      syncing: true,
    });
    expect(cb).toHaveBeenCalledTimes(2);

    clearLiveSyncState(pid);
    expect(getLiveSyncState(pid)).toBe(EMPTY_LIVE_SYNC_STATE);
    expect(cb).toHaveBeenCalledTimes(3);

    // Clearing again is a no-op.
    clearLiveSyncState(pid);
    expect(cb).toHaveBeenCalledTimes(3);

    unsub();
    setLiveSyncState(pid, { open: true });
    expect(cb).toHaveBeenCalledTimes(3);
    clearLiveSyncState(pid);
  });
});
