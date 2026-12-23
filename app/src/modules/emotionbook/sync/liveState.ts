import type { SyncProgress } from './types';

export interface LiveSyncState {
  open: boolean;
  bootstrapComplete: boolean | null;
  schemaVersion: number | null;
  unsyncedCount: number | null;
  syncing: boolean;
  lastPulledAt: number;
  progress: SyncProgress | null;
}

export const EMPTY_LIVE_SYNC_STATE: LiveSyncState = {
  open: false,
  bootstrapComplete: null,
  schemaVersion: null,
  unsyncedCount: null,
  syncing: false,
  lastPulledAt: 0,
  progress: null,
};

const stateByPid = new Map<string, LiveSyncState>();
const listenersByPid = new Map<string, Set<() => void>>();

function notify(pid: string): void {
  const listeners = listenersByPid.get(pid);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

export function getLiveSyncState(pid: string | null): LiveSyncState {
  if (!pid) return EMPTY_LIVE_SYNC_STATE;
  return stateByPid.get(pid) ?? EMPTY_LIVE_SYNC_STATE;
}

export function setLiveSyncState(pid: string, patch: Partial<LiveSyncState>): LiveSyncState {
  const prev = stateByPid.get(pid) ?? EMPTY_LIVE_SYNC_STATE;
  const next: LiveSyncState = { ...prev, ...patch };
  stateByPid.set(pid, next);
  notify(pid);
  return next;
}

export function clearLiveSyncState(pid: string): void {
  if (!stateByPid.has(pid)) return;
  stateByPid.delete(pid);
  notify(pid);
}

export function subscribeLiveSyncState(pid: string | null, cb: () => void): () => void {
  if (!pid) return () => {};
  let set = listenersByPid.get(pid);
  if (!set) {
    set = new Set();
    listenersByPid.set(pid, set);
  }
  set.add(cb);
  return () => {
    const current = listenersByPid.get(pid);
    if (!current) return;
    current.delete(cb);
    if (current.size === 0) {
      listenersByPid.delete(pid);
    }
  };
}
