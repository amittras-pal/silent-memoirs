import { describe, expect, it } from 'vitest';
import {
  daysSince,
  formatBytes,
  formatRelativeTime,
  formatSinceDate,
  getSafeSyncErrorMessage,
  isLockedByOtherTabError,
} from './format';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

describe('sync format helpers (WP-9)', () => {
  it('formats relative time, since dates, and days since', () => {
    const now = Date.parse('2026-12-22T12:00:00.000Z');
    expect(formatRelativeTime(now - 2 * 60 * 60 * 1000, now)).toBe('2 hours ago');
    expect(formatSinceDate(now)).toBe('Dec 22, 2026');
    expect(daysSince(now - 1000, now)).toBe(1);
    expect(daysSince(now - 5 * MS_PER_DAY, now)).toBe(5);
  });

  it('formats byte sizes and handles invalid inputs', () => {
    expect(formatBytes(undefined)).toBe('Unknown');
    expect(formatBytes(-5)).toBe('Unknown');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GB');
  });

  it('detects LOCKED_BY_OTHER_TAB and extracts safe error messages', () => {
    expect(isLockedByOtherTabError({ code: 'LOCKED_BY_OTHER_TAB' })).toBe(true);
    expect(isLockedByOtherTabError({ code: 'WRONG_KEY' })).toBe(false);
    expect(isLockedByOtherTabError(null)).toBe(false);

    expect(getSafeSyncErrorMessage(new Error('Network down'), 'fallback')).toBe('Network down');
    expect(getSafeSyncErrorMessage(new Error(''), 'fallback')).toBe('fallback');
    expect(getSafeSyncErrorMessage('raw string', 'fallback')).toBe('fallback');
  });
});
