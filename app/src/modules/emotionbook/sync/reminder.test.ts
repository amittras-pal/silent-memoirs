import { describe, expect, it } from 'vitest';
import { computeReminderLevel, WARNING_RECORD_COUNT_THRESHOLD } from './reminder';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

describe('computeReminderLevel (WP-9)', () => {
  const now = Date.parse('2026-12-22T12:00:00.000Z');

  it('returns none when nothing is unsynced', () => {
    expect(computeReminderLevel({ unsyncedSince: null, unsyncedCount: null }, now, 3)).toBe('none');
    expect(computeReminderLevel({ unsyncedSince: null, unsyncedCount: 0 }, now, 3)).toBe('none');
  });

  it('returns info below reminderDays and below 30 records', () => {
    expect(
      computeReminderLevel({ unsyncedSince: now - 2.99 * MS_PER_DAY, unsyncedCount: 1 }, now, 3)
    ).toBe('info');
    expect(
      computeReminderLevel(
        { unsyncedSince: now - 1000, unsyncedCount: WARNING_RECORD_COUNT_THRESHOLD - 1 },
        now,
        7
      )
    ).toBe('info');
    // Future timestamp clamps to 0 days.
    expect(computeReminderLevel({ unsyncedSince: now + MS_PER_DAY, unsyncedCount: 1 }, now, 1)).toBe(
      'info'
    );
  });

  it('returns warning at exact reminderDays threshold or 30+ records', () => {
    for (const days of [1, 3, 7] as const) {
      expect(
        computeReminderLevel({ unsyncedSince: now - days * MS_PER_DAY, unsyncedCount: 1 }, now, days)
      ).toBe('warning');
    }
    expect(
      computeReminderLevel(
        { unsyncedSince: now - 1000, unsyncedCount: WARNING_RECORD_COUNT_THRESHOLD },
        now,
        7
      )
    ).toBe('warning');
    expect(
      computeReminderLevel({ unsyncedSince: null, unsyncedCount: WARNING_RECORD_COUNT_THRESHOLD }, now, 3)
    ).toBe('warning');
  });

  it('returns critical at max(7, 2 * reminderDays)', () => {
    // reminderDays = 1 -> critical at 7 days (not 2)
    expect(computeReminderLevel({ unsyncedSince: now - 6.99 * MS_PER_DAY, unsyncedCount: 5 }, now, 1)).toBe('warning');
    expect(computeReminderLevel({ unsyncedSince: now - 7 * MS_PER_DAY, unsyncedCount: 5 }, now, 1)).toBe('critical');

    // reminderDays = 3 -> critical at 7 days (not 6)
    expect(computeReminderLevel({ unsyncedSince: now - 6.99 * MS_PER_DAY, unsyncedCount: 5 }, now, 3)).toBe('warning');
    expect(computeReminderLevel({ unsyncedSince: now - 7 * MS_PER_DAY, unsyncedCount: 5 }, now, 3)).toBe('critical');

    // reminderDays = 7 -> critical at 14 days
    expect(computeReminderLevel({ unsyncedSince: now - 13.99 * MS_PER_DAY, unsyncedCount: 5 }, now, 7)).toBe('warning');
    expect(computeReminderLevel({ unsyncedSince: now - 14 * MS_PER_DAY, unsyncedCount: 5 }, now, 7)).toBe('critical');
  });
});
