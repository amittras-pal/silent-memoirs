import { describe, expect, it } from 'vitest';
import { monthKeyOf, yearOfMonthKey } from './monthKey';

describe('monthKey (WP-3)', () => {
  it('formats local YYYY-MM with zero padding', () => {
    expect(monthKeyOf(new Date(2026, 0, 15, 12, 0))).toBe('2026-01');
    expect(monthKeyOf(new Date(2026, 8, 5, 8, 30))).toBe('2026-09');
    expect(monthKeyOf(new Date(2026, 11, 31, 23, 59, 59))).toBe('2026-12');
  });

  it('handles Dec -> Jan year rollover and DST boundary dates in local time', () => {
    const decEnd = new Date(2025, 11, 31, 23, 59, 59, 999);
    const janStart = new Date(2026, 0, 1, 0, 0, 0, 0);
    expect(monthKeyOf(decEnd)).toBe('2025-12');
    expect(monthKeyOf(janStart)).toBe('2026-01');

    // Spring-forward / fall-back calendar dates in US/EU DST months
    const marchDst = new Date(2026, 2, 8, 1, 30, 0);
    const marchAfterDst = new Date(2026, 2, 8, 3, 30, 0);
    const novDst = new Date(2026, 10, 1, 1, 30, 0);
    expect(monthKeyOf(marchDst)).toBe('2026-03');
    expect(monthKeyOf(marchAfterDst)).toBe('2026-03');
    expect(monthKeyOf(novDst)).toBe('2026-11');
  });

  it('throws RangeError on invalid dates', () => {
    expect(() => monthKeyOf(new Date('not-a-date'))).toThrow(RangeError);
  });

  it('extracts numeric year from monthKey', () => {
    expect(yearOfMonthKey('2026-12')).toBe(2026);
    expect(yearOfMonthKey('0999-01')).toBe(999);
  });
});
