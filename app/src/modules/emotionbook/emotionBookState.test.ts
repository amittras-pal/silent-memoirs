import { describe, expect, it } from 'vitest';
import { createInitialEmotionBookState, emotionBookReducer } from './emotionBookState';
import type { ThoughtRecord } from './types';

function makeRecord(id: string, dateIso: string, situation = id): ThoughtRecord {
  return {
    id,
    dateTime: new Date(dateIso),
    situation,
    automaticThoughts: '',
    emotionIntensity: 50,
  };
}

describe('emotionBookReducer (M-10)', () => {
  it('sets loading back to true on INIT_START (repository switch)', () => {
    const loaded = {
      ...createInitialEmotionBookState('2026'),
      loading: false,
      records: [makeRecord('r1', '2026-01-01T10:00:00.000Z')],
    };
    const next = emotionBookReducer(loaded, { type: 'INIT_START' });
    expect(next.loading).toBe(true);
  });

  it('preserves pagination on UPSERT_RECORD edits and clamps page when moving a record out', () => {
    const records = Array.from({ length: 11 }, (_, i) =>
      makeRecord(`r${i}`, `2026-01-${String(20 - i).padStart(2, '0')}T10:00:00.000Z`)
    );
    const state = {
      ...createInitialEmotionBookState('2026'),
      availableYears: ['2026'],
      records,
      loading: false,
      page: 2,
      pageSize: 10,
    };

    // Editing an existing record in the same year preserves page 2.
    const edited = emotionBookReducer(state, {
      type: 'UPSERT_RECORD',
      record: makeRecord('r5', '2026-01-15T10:00:00.000Z', 'updated'),
    });
    expect(edited.page).toBe(2);
    expect(edited.records.find((r) => r.id === 'r5')?.situation).toBe('updated');

    // Moving the 11th record to 2025 removes it from 2026, adds 2025, and clamps page 2 -> 1.
    const moved = emotionBookReducer(state, {
      type: 'UPSERT_RECORD',
      record: makeRecord('r10', '2025-12-01T10:00:00.000Z', 'moved'),
    });
    expect(moved.availableYears).toEqual(['2026', '2025']);
    expect(moved.records).toHaveLength(10);
    expect(moved.page).toBe(1);
  });

  it('preserves page on REMOVE_RECORD and switches activeYear if emptied with other years remaining', () => {
    const records = Array.from({ length: 12 }, (_, i) =>
      makeRecord(`r${i}`, `2026-01-${String(20 - i).padStart(2, '0')}T10:00:00.000Z`)
    );
    const state = {
      ...createInitialEmotionBookState('2026'),
      availableYears: ['2026', '2025'],
      records,
      loading: false,
      page: 2,
      pageSize: 10,
    };

    const afterOne = emotionBookReducer(state, { type: 'REMOVE_RECORD', id: 'r11' });
    expect(afterOne.page).toBe(2);
    expect(afterOne.records).toHaveLength(11);

    const singleState = {
      ...createInitialEmotionBookState('2026'),
      availableYears: ['2026', '2025'],
      records: [makeRecord('only', '2026-01-01T10:00:00.000Z')],
      loading: false,
      page: 1,
      pageSize: 10,
    };
    const emptied = emotionBookReducer(singleState, {
      type: 'REMOVE_RECORD',
      id: 'only',
      years: ['2025'],
    });
    expect(emptied.records).toEqual([]);
    expect(emptied.activeYear).toBe('2025');
  });

  it('handles REFRESH_RECORDS without resetting page, adopting newly populated year, and ignoring stale year responses', () => {
    const records = Array.from({ length: 12 }, (_, i) =>
      makeRecord(`r${i}`, `2026-01-${String(20 - i).padStart(2, '0')}T10:00:00.000Z`)
    );
    const state = {
      ...createInitialEmotionBookState('2026'),
      availableYears: ['2026'],
      records,
      loading: false,
      page: 2,
      pageSize: 10,
    };

    // Background pull for the same year keeps page 2.
    const sameYear = emotionBookReducer(state, {
      type: 'REFRESH_RECORDS',
      records: [...records, makeRecord('pulled', '2026-01-25T10:00:00.000Z')],
      years: ['2026'],
      requestedYear: '2026',
      fallbackYear: '2026',
    });
    expect(sameYear.page).toBe(2);
    expect(sameYear.records).toHaveLength(13);

    // Stale response for another valid year does not clobber visible records.
    const stale = emotionBookReducer(state, {
      type: 'REFRESH_RECORDS',
      records: [makeRecord('old-2025', '2025-01-01T10:00:00.000Z')],
      years: ['2026', '2025'],
      requestedYear: '2025',
      fallbackYear: '2026',
    });
    expect(stale.activeYear).toBe('2026');
    expect(stale.records).toHaveLength(12);
    expect(stale.availableYears).toEqual(['2026', '2025']);

    // Empty initial state adopts populated earlier year from background pull.
    const emptyState = {
      ...createInitialEmotionBookState('2026'),
      availableYears: [],
      records: [],
      loading: false,
    };
    const adopted = emotionBookReducer(emptyState, {
      type: 'REFRESH_RECORDS',
      records: [makeRecord('p25', '2025-03-01T10:00:00.000Z')],
      years: ['2025'],
      requestedYear: '2025',
      fallbackYear: '2026',
    });
    expect(adopted.activeYear).toBe('2025');
    expect(adopted.records.map((r) => r.id)).toEqual(['p25']);
    expect(adopted.page).toBe(1);
  });
});
