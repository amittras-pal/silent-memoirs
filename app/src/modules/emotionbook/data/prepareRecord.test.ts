import { describe, expect, it } from 'vitest';
import { fromPayload, prepareRecord, toRecordRow } from './prepareRecord';

describe('prepareRecord / toRecordRow / fromPayload (WP-3)', () => {
  it('prepares a record with cloned Date, normalized selections/intensities, and averaged intensity', () => {
    const sourceDate = new Date('2026-12-22T09:12:00.000Z');
    const prepared = prepareRecord({
      dateTime: sourceDate,
      situation: 'Meeting ran late',
      automaticThoughts: 'I am behind schedule',
      emotionIntensity: 20,
      emotionSelections: [
        { coreEmotion: ' angry ', secondaryEmotion: 'frustrated', tertiaryEmotion: 'annoyed' },
        { coreEmotion: 'angry', secondaryEmotion: 'frustrated', tertiaryEmotion: 'annoyed' },
        { coreEmotion: 'sad', secondaryEmotion: ' ', tertiaryEmotion: undefined },
        { coreEmotion: '   ' },
      ],
      emotionIntensities: [
        { emotionId: ' annoyed ', intensity: 120 },
        { emotionId: 'annoyed', intensity: 10 },
        { emotionId: 'sad', intensity: -10 },
      ],
      coreEmotion: 'angry',
    });

    // Mutating original date does not mutate prepared record.
    sourceDate.setFullYear(2000);
    expect(prepared.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(prepared.dateTime.toISOString()).toBe('2026-12-22T09:12:00.000Z');
    expect(prepared.emotionSelections).toEqual([
      { coreEmotion: 'angry', secondaryEmotion: 'frustrated', tertiaryEmotion: 'annoyed' },
      { coreEmotion: 'sad' },
    ]);
    expect(prepared.emotionIntensities).toEqual([
      { emotionId: 'annoyed', intensity: 100 },
      { emotionId: 'sad', intensity: 0 },
    ]);
    expect(prepared.emotionIntensity).toBe(50);
    expect(prepared.coreEmotion).toBe('angry');
    expect(prepared.secondaryEmotion).toBeUndefined();
    expect('updatedAt' in prepared).toBe(false);
  });

  it('preserves explicit id when updating', () => {
    const updated = prepareRecord(
      {
        dateTime: new Date('2026-12-22T09:12:00.000Z'),
        situation: 'Updated situation',
        automaticThoughts: 'Calmer now',
        emotionIntensity: 40,
      },
      { id: 'fixed-id' }
    );
    expect(updated.id).toBe('fixed-id');
    expect(updated.emotionIntensity).toBe(40);
  });

  it('converts v2 and legacy records to canonical RecordRow without updatedAt in payload', () => {
    const v2 = prepareRecord(
      {
        dateTime: new Date(2026, 11, 22, 9, 12),
        situation: 'আজকের দিন — आज का दिन',
        automaticThoughts: 'Calm reflection',
        emotionIntensity: 55,
        emotionSelections: [
          { coreEmotion: 'angry', secondaryEmotion: 'frustrated', tertiaryEmotion: 'annoyed' },
          { coreEmotion: 'fearful', secondaryEmotion: 'anxious' },
        ],
        emotionIntensities: [{ emotionId: 'annoyed', intensity: 80 }],
      },
      { id: 'rec-1' }
    );

    const row = toRecordRow(v2, 1_766_000_000_000, '2026-11');
    expect(row.monthKey).toBe('2026-11');
    expect(row.year).toBe(2026);
    expect(row.updatedAt).toBe(1_766_000_000_000);
    expect(row.situation).toBe('আজকের দিন — आज का दिन');
    expect(row.emotions).toEqual([
      {
        position: 0,
        core: 'angry',
        secondary: 'frustrated',
        tertiary: 'annoyed',
        emotionId: 'annoyed',
        intensity: 80,
      },
      {
        position: 1,
        core: 'fearful',
        secondary: 'anxious',
        tertiary: null,
        emotionId: 'anxious',
        intensity: 80,
      },
    ]);

    const parsedPayload = JSON.parse(row.payload) as Record<string, unknown>;
    expect('updatedAt' in parsedPayload).toBe(false);
    expect(typeof parsedPayload.dateTime).toBe('string');

    // Legacy record without emotionSelections array still emits emotion rows
    const legacyRow = toRecordRow(
      {
        id: 'legacy-1',
        dateTime: new Date(2025, 4, 10, 8, 0),
        situation: 'Old entry',
        automaticThoughts: '',
        emotionIntensity: 65,
        coreEmotion: 'sad',
        secondaryEmotion: 'lonely',
      },
      0
    );
    expect(legacyRow.monthKey).toBe('2025-05');
    expect(legacyRow.emotions).toEqual([
      {
        position: 0,
        core: 'sad',
        secondary: 'lonely',
        tertiary: null,
        emotionId: 'lonely',
        intensity: 65,
      },
    ]);

    expect(() =>
      toRecordRow(
        {
          id: 'bad',
          dateTime: new Date('invalid'),
          situation: 'x',
          automaticThoughts: '',
          emotionIntensity: 50,
        },
        0
      )
    ).toThrow(RangeError);
  });

  it('fromPayload restores Date and omits updatedAt when updatedAt <= 0', () => {
    const payload = JSON.stringify({
      id: 'rec-2',
      dateTime: '2026-12-22T09:12:00.000Z',
      situation: 'Test',
      automaticThoughts: 'Thoughts',
      emotionIntensity: 70,
    });

    const withTs = fromPayload(payload, 1_766_000_000_000);
    expect(withTs.dateTime).toBeInstanceOf(Date);
    expect(withTs.updatedAt).toBe(new Date(1_766_000_000_000).toISOString());

    const withoutTs = fromPayload(payload, 0);
    expect(withoutTs.dateTime).toBeInstanceOf(Date);
    expect('updatedAt' in withoutTs).toBe(false);
  });
});
