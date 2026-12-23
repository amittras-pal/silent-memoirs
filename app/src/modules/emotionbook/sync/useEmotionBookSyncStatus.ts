import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  EMPTY_LIVE_SYNC_STATE,
  getLiveSyncState,
  subscribeLiveSyncState,
} from './liveState';
import { defaultPrefs, prefsKey, readPrefs, subscribePrefs, type EmotionBookPrefs } from './prefs';
import { computeReminderLevel, type ReminderLevel } from './reminder';
import { parseStatusBeacon, statusBeaconKey, subscribeStatusBeacon } from './statusBeacon';
import type { SyncProgress } from './types';

export interface EmotionBookSyncStatus {
  enrolled: boolean;
  lastSyncAt: number | null;
  unsyncedSince: number | null;
  unsyncedCount: number | null;
  syncing: boolean;
  lastError: string | null;
  level: ReminderLevel;
  open: boolean;
  schemaVersion: number | null;
  progress: SyncProgress | null;
  prefs: EmotionBookPrefs;
}

const CLOCK_TICK_MS = 60 * 1000;

function readStorageRaw(key: string | null): string | null {
  if (!key || typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function useEmotionBookSyncStatus(pid: string | null): EmotionBookSyncStatus {
  const [now, setNow] = useState(() => Date.now());

  const beaconKey = pid ? statusBeaconKey(pid) : null;
  const userPrefsKey = pid ? prefsKey(pid) : null;

  const subscribeBeacon = useCallback(
    (cb: () => void) => (pid ? subscribeStatusBeacon(pid, cb) : () => {}),
    [pid]
  );
  const getBeaconRaw = useCallback(() => readStorageRaw(beaconKey), [beaconKey]);
  const beaconRaw = useSyncExternalStore(subscribeBeacon, getBeaconRaw, () => null);

  const subscribeUserPrefs = useCallback(
    (cb: () => void) => (pid ? subscribePrefs(pid, cb) : () => {}),
    [pid]
  );
  const getPrefsRaw = useCallback(() => readStorageRaw(userPrefsKey), [userPrefsKey]);
  const prefsRaw = useSyncExternalStore(subscribeUserPrefs, getPrefsRaw, () => null);

  const subscribeLive = useCallback(
    (cb: () => void) => subscribeLiveSyncState(pid, cb),
    [pid]
  );
  const getLiveSnapshot = useCallback(
    () => (pid ? getLiveSyncState(pid) : EMPTY_LIVE_SYNC_STATE),
    [pid]
  );
  const live = useSyncExternalStore(subscribeLive, getLiveSnapshot, getLiveSnapshot);

  const beacon = useMemo(() => parseStatusBeacon(beaconRaw), [beaconRaw]);
  const prefs = useMemo(() => {
    void prefsRaw;
    return pid ? readPrefs(pid) : defaultPrefs();
  }, [pid, prefsRaw]);

  useEffect(() => {
    if (!beacon?.enrolled || (beacon.unsyncedSince === null && (live.unsyncedCount ?? 0) === 0)) {
      return;
    }
    const timer = setInterval(() => {
      setNow(Date.now());
    }, CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, [beacon?.enrolled, beacon?.unsyncedSince, live.unsyncedCount]);

  return useMemo<EmotionBookSyncStatus>(() => {
    const enrolled = beacon?.enrolled ?? false;
    const unsyncedSince = beacon?.unsyncedSince ?? null;
    const unsyncedCount = live.open ? live.unsyncedCount : null;
    const level = enrolled
      ? computeReminderLevel({ unsyncedSince, unsyncedCount }, now, prefs.reminderDays)
      : 'none';

    return {
      enrolled,
      lastSyncAt: beacon?.lastSyncAt ?? null,
      unsyncedSince,
      unsyncedCount,
      syncing: live.syncing,
      lastError: beacon?.lastError ?? null,
      level,
      open: live.open,
      schemaVersion: live.schemaVersion,
      progress: live.progress,
      prefs,
    };
  }, [beacon, live, now, prefs]);
}
