export type ReminderDays = 1 | 3 | 7;

export interface EmotionBookPrefs {
  v: 1;
  reminderDays: ReminderDays;
  syncOnOpen: boolean;
  enrollPromptDismissed: boolean;
}

export type EmotionBookPrefsPatch = Partial<Omit<EmotionBookPrefs, 'v'>>;

export const PREFS_EVENT = 'sm:eb-prefs';
export const DEFAULT_REMINDER_DAYS: ReminderDays = 3;

export function prefsKey(pid: string): string {
  return `sm:eb:prefs:${pid}`;
}

export function defaultPrefs(): EmotionBookPrefs {
  return {
    v: 1,
    reminderDays: DEFAULT_REMINDER_DAYS,
    syncOnOpen: false,
    enrollPromptDismissed: false,
  };
}

function isValidReminderDays(value: unknown): value is ReminderDays {
  return value === 1 || value === 3 || value === 7;
}

function emitPrefsChange(pid: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<{ pid: string }>(PREFS_EVENT, { detail: { pid } }));
}

export function parsePrefs(raw: string | null): EmotionBookPrefs {
  if (!raw) return defaultPrefs();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaultPrefs();
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 1) return defaultPrefs();
    return {
      v: 1,
      reminderDays: isValidReminderDays(obj.reminderDays)
        ? obj.reminderDays
        : DEFAULT_REMINDER_DAYS,
      syncOnOpen: typeof obj.syncOnOpen === 'boolean' ? obj.syncOnOpen : false,
      enrollPromptDismissed:
        typeof obj.enrollPromptDismissed === 'boolean' ? obj.enrollPromptDismissed : false,
    };
  } catch {
    return defaultPrefs();
  }
}

export function readPrefs(pid: string): EmotionBookPrefs {
  if (typeof localStorage === 'undefined' || !pid) {
    return defaultPrefs();
  }
  try {
    return parsePrefs(localStorage.getItem(prefsKey(pid)));
  } catch {
    return defaultPrefs();
  }
}

export function writePrefs(pid: string, patch: EmotionBookPrefsPatch): EmotionBookPrefs {
  const current = readPrefs(pid);
  const next: EmotionBookPrefs = {
    v: 1,
    reminderDays:
      patch.reminderDays !== undefined && isValidReminderDays(patch.reminderDays)
        ? patch.reminderDays
        : current.reminderDays,
    syncOnOpen: patch.syncOnOpen !== undefined ? patch.syncOnOpen : current.syncOnOpen,
    enrollPromptDismissed:
      patch.enrollPromptDismissed !== undefined
        ? patch.enrollPromptDismissed
        : current.enrollPromptDismissed,
  };

  if (typeof localStorage !== 'undefined' && pid) {
    try {
      localStorage.setItem(prefsKey(pid), JSON.stringify(next));
    } catch {
      // Ignore storage write errors.
    }
    emitPrefsChange(pid);
  }
  return next;
}

export function clearPrefs(pid: string): void {
  if (typeof localStorage === 'undefined' || !pid) return;
  try {
    localStorage.removeItem(prefsKey(pid));
  } catch {
    // Ignore storage removal errors.
  }
  emitPrefsChange(pid);
}

export function subscribePrefs(pid: string, cb: () => void): () => void {
  if (typeof window === 'undefined' || !pid) {
    return () => {};
  }

  const key = prefsKey(pid);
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
  window.addEventListener(PREFS_EVENT, handleCustom as EventListener);
  return () => {
    window.removeEventListener('storage', handleStorage);
    window.removeEventListener(PREFS_EVENT, handleCustom as EventListener);
  };
}
