export interface StatusBeacon {
  v: 1;
  enrolled: boolean;
  lastSyncAt: number | null;
  unsyncedSince: number | null;
  lastError: string | null;
}

export type StatusBeaconPatch = Partial<Omit<StatusBeacon, 'v'>>;

export const STATUS_BEACON_EVENT = 'sm:eb-status';

export function statusBeaconKey(pid: string): string {
  return `sm:eb:status:${pid}`;
}

function emptyBeacon(): StatusBeacon {
  return {
    v: 1,
    enrolled: false,
    lastSyncAt: null,
    unsyncedSince: null,
    lastError: null,
  };
}

function toNullableTimestamp(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function toNullableString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function emitBeaconChange(pid: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<{ pid: string }>(STATUS_BEACON_EVENT, { detail: { pid } }));
}

export function parseStatusBeacon(raw: string | null): StatusBeacon | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 1) return null;
    if (typeof obj.enrolled !== 'boolean') return null;
    return {
      v: 1,
      enrolled: obj.enrolled,
      lastSyncAt: toNullableTimestamp(obj.lastSyncAt),
      unsyncedSince: toNullableTimestamp(obj.unsyncedSince),
      lastError: toNullableString(obj.lastError),
    };
  } catch {
    return null;
  }
}

export function readStatusBeacon(pid: string): StatusBeacon | null {
  if (typeof localStorage === 'undefined' || !pid) return null;
  try {
    return parseStatusBeacon(localStorage.getItem(statusBeaconKey(pid)));
  } catch {
    return null;
  }
}

export function writeStatusBeacon(pid: string, patch: StatusBeaconPatch): StatusBeacon {
  const current = readStatusBeacon(pid) ?? emptyBeacon();
  const next: StatusBeacon = {
    v: 1,
    enrolled: patch.enrolled !== undefined ? patch.enrolled : current.enrolled,
    lastSyncAt: patch.lastSyncAt !== undefined ? toNullableTimestamp(patch.lastSyncAt) : current.lastSyncAt,
    unsyncedSince:
      patch.unsyncedSince !== undefined
        ? toNullableTimestamp(patch.unsyncedSince)
        : current.unsyncedSince,
    lastError: patch.lastError !== undefined ? toNullableString(patch.lastError) : current.lastError,
  };

  if (typeof localStorage !== 'undefined' && pid) {
    try {
      localStorage.setItem(statusBeaconKey(pid), JSON.stringify(next));
    } catch {
      // Ignore storage write failures; DB remains authoritative.
    }
    emitBeaconChange(pid);
  }
  return next;
}

export function markUnsynced(pid: string, at: number = Date.now()): StatusBeacon {
  const current = readStatusBeacon(pid);
  if (current && current.unsyncedSince !== null) {
    return current;
  }
  return writeStatusBeacon(pid, {
    enrolled: true,
    unsyncedSince: at,
  });
}

export function clearStatusBeacon(pid: string): void {
  if (typeof localStorage === 'undefined' || !pid) return;
  try {
    localStorage.removeItem(statusBeaconKey(pid));
  } catch {
    // Ignore storage removal errors.
  }
  emitBeaconChange(pid);
}

export function subscribeStatusBeacon(pid: string, cb: () => void): () => void {
  if (typeof window === 'undefined' || !pid) {
    return () => {};
  }

  const key = statusBeaconKey(pid);
  const handleStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) {
      cb();
    }
  };
  const handleCustom = (event: Event) => {
    const customEvent = event as CustomEvent<{ pid?: string }>;
    if (customEvent.detail?.pid === pid) {
      cb();
    }
  };

  window.addEventListener('storage', handleStorage);
  window.addEventListener(STATUS_BEACON_EVENT, handleCustom as EventListener);
  return () => {
    window.removeEventListener('storage', handleStorage);
    window.removeEventListener(STATUS_BEACON_EVENT, handleCustom as EventListener);
  };
}
