import type { ReminderDays } from './prefs';

export type ReminderLevel = 'none' | 'info' | 'warning' | 'critical';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const WARNING_RECORD_COUNT_THRESHOLD = 30;

export function computeReminderLevel(
  input: { unsyncedSince: number | null; unsyncedCount: number | null },
  now: number,
  reminderDays: ReminderDays
): ReminderLevel {
  const hasUnsyncedSince = input.unsyncedSince !== null;
  const hasUnsyncedCount = input.unsyncedCount !== null && input.unsyncedCount > 0;

  if (!hasUnsyncedSince && !hasUnsyncedCount) {
    return 'none';
  }

  const ageDays =
    input.unsyncedSince !== null ? Math.max(0, (now - input.unsyncedSince) / MS_PER_DAY) : 0;
  const criticalDays = Math.max(7, 2 * reminderDays);

  if (input.unsyncedSince !== null && ageDays >= criticalDays) {
    return 'critical';
  }

  if (
    (input.unsyncedSince !== null && ageDays >= reminderDays) ||
    (input.unsyncedCount !== null && input.unsyncedCount >= WARNING_RECORD_COUNT_THRESHOLD)
  ) {
    return 'warning';
  }

  return 'info';
}
