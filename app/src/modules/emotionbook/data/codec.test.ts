import { describe, expect, it } from 'vitest';
import {
  classifyFileName,
  mergeView,
  parseRemoteFile,
  serializeMonthFile,
  TOMBSTONE_RETENTION_DAYS,
} from './codec';
import { prepareRecord, toRecordRow } from './prepareRecord';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

describe('codec (WP-3)', () => {
  it('classifies monthly, legacy year, and unrelated file names', () => {
    expect(classifyFileName('2026-01.age')).toEqual({ kind: 'month', partitionKey: '2026-01' });
    expect(classifyFileName('2026-12.age')).toEqual({ kind: 'month', partitionKey: '2026-12' });
    expect(classifyFileName('2025.age')).toEqual({ kind: 'legacy-year', partitionKey: '2025' });

    expect(classifyFileName('2026-00.age')).toBeNull();
    expect(classifyFileName('2026-13.age')).toBeNull();
    expect(classifyFileName('emotionbook/2026-12.age')).toBeNull();
    expect(classifyFileName('manifest.age')).toBeNull();
    expect(classifyFileName('2026-12.json')).toBeNull();
  });

  it('parses legacy v1 files with updatedAt = 0 and derives monthKey from dateTime', () => {
    const legacyJson = JSON.stringify({
      version: 1,
      year: '2025',
      updatedAt: '2025-12-31T23:00:00.000Z',
      records: [
        {
          id: 'r-old',
          dateTime: new Date(2025, 0, 15, 10, 0).toISOString(),
          situation: 'Winter morning',
          automaticThoughts: 'Peaceful',
          emotionIntensity: 35,
          coreEmotion: 'happy',
          updatedAt: '2025-12-31T23:00:00.000Z', // Ignored for legacy files
        },
        {
          id: 'r-new',
          dateTime: new Date(2025, 11, 20, 18, 0).toISOString(),
          situation: 'Year end',
          automaticThoughts: 'Reflective',
          emotionIntensity: 'not-a-number',
        },
        null,
        { id: '', situation: 'missing id', dateTime: '2025-01-01T00:00:00.000Z' },
        { id: 'bad-sit', situation: '', dateTime: '2025-01-01T00:00:00.000Z' },
        { id: 'bad-date', situation: 'ok', dateTime: 'invalid-date' },
      ],
    });

    const parsed = parseRemoteFile('2025.age', legacyJson);
    expect(parsed.kind).toBe('legacy-year');
    expect(parsed.partitionKey).toBe('2025');
    expect(parsed.invalid).toBe(4);
    expect(parsed.tombstones).toEqual([]);
    expect(parsed.rows.map((r) => r.id)).toEqual(['r-new', 'r-old']);
    expect(parsed.rows[0].updatedAt).toBe(0);
    expect(parsed.rows[0].avgIntensity).toBe(50);
    expect(parsed.rows[0].monthKey).toBe('2025-12');
    expect(parsed.rows[1].updatedAt).toBe(0);
    expect(parsed.rows[1].monthKey).toBe('2025-01');
    expect(parsed.rows[1].emotions[0]?.emotionId).toBe('happy');
  });

  it('round-trips v2 monthly files including non-Latin text and fixes monthKey to the file month', () => {
    const now = Date.parse('2026-12-22T12:00:00.000Z');
    const r1 = toRecordRow(
      prepareRecord(
        {
          dateTime: new Date('2026-12-01T08:00:00.000Z'),
          situation: 'সকালের চা ও চিন্তা — सुबह की चाय',
          automaticThoughts: 'Quiet mind 🙂',
          emotionIntensity: 30,
          emotionSelections: [{ coreEmotion: 'happy', secondaryEmotion: 'content' }],
          emotionIntensities: [{ emotionId: 'content', intensity: 30 }],
        },
        { id: 'id-1' }
      ),
      now - 2000,
      '2026-12'
    );
    const r2 = toRecordRow(
      prepareRecord(
        {
          dateTime: new Date('2026-12-20T15:30:00.000Z'),
          situation: 'Afternoon walk',
          automaticThoughts: 'Feeling lighter',
          emotionIntensity: 45,
        },
        { id: 'id-2' }
      ),
      now - 1000,
      '2026-12'
    );

    const json = serializeMonthFile(
      '2026-12',
      [
        { payload: r1.payload, updatedAt: r1.updatedAt },
        { payload: r2.payload, updatedAt: r2.updatedAt },
      ],
      [
        { id: 'del-dup', deletedAt: now - 5 * MS_PER_DAY },
        { id: 'del-dup', deletedAt: now - 1 * MS_PER_DAY },
        { id: 'del-expired', deletedAt: now - (TOMBSTONE_RETENTION_DAYS + 1) * MS_PER_DAY },
        { id: 'del-kept', deletedAt: now - TOMBSTONE_RETENTION_DAYS * MS_PER_DAY },
      ],
      now
    );

    const parsedJson = JSON.parse(json) as {
      format: string;
      version: number;
      month: string;
      records: Array<{ id: string }>;
      deleted: Array<{ id: string; deletedAt: string }>;
    };
    expect(parsedJson.format).toBe('silent-memoirs/emotionbook-month');
    expect(parsedJson.version).toBe(2);
    expect(parsedJson.month).toBe('2026-12');
    expect(parsedJson.records.map((r) => r.id)).toEqual(['id-2', 'id-1']);
    expect(parsedJson.deleted).toEqual([
      { id: 'del-dup', deletedAt: new Date(now - MS_PER_DAY).toISOString() },
      { id: 'del-kept', deletedAt: new Date(now - TOMBSTONE_RETENTION_DAYS * MS_PER_DAY).toISOString() },
    ]);

    const reparsed = parseRemoteFile('2026-12.age', json);
    expect(reparsed.invalid).toBe(0);
    expect(reparsed.rows.map((r) => r.id)).toEqual(['id-2', 'id-1']);
    expect(reparsed.rows[1].situation).toBe('সকালের চা ও চিন্তা — सुबह की चाय');
    expect(reparsed.rows[1].thoughts).toBe('Quiet mind 🙂');
    expect(reparsed.rows[1].updatedAt).toBe(now - 2000);
    expect(reparsed.rows[0].monthKey).toBe('2026-12');
    expect(reparsed.tombstones).toHaveLength(2);
  });

  it('uses the v2 file month key even if a record timestamp falls in another month (D-22)', () => {
    const json = serializeMonthFile(
      '2026-12',
      [
        {
          payload: JSON.stringify({
            id: 'tz-shift',
            dateTime: '2026-11-30T23:30:00.000Z',
            situation: 'Timezone edge',
            automaticThoughts: '',
            emotionIntensity: 50,
          }),
          updatedAt: Date.parse('2026-12-01T00:00:00.000Z'),
        },
      ],
      [],
      Date.parse('2026-12-01T00:00:00.000Z')
    );

    const parsed = parseRemoteFile('2026-12.age', json);
    expect(parsed.rows[0].monthKey).toBe('2026-12');
    expect(parsed.rows[0].year).toBe(2026);
  });

  it('counts invalid tombstones and throws on unrecognized names or non-object root', () => {
    const json = JSON.stringify({
      version: 2,
      records: [],
      deleted: [
        'not-object',
        { id: '', deletedAt: '2026-12-01T00:00:00.000Z' },
        { id: 'd1', deletedAt: 'not-a-date' },
        { id: 'd2', deletedAt: '2026-12-01T00:00:00.000Z' },
      ],
    });
    const parsed = parseRemoteFile('2026-12.age', json);
    expect(parsed.invalid).toBe(3);
    expect(parsed.tombstones).toEqual([
      { id: 'd2', deletedAt: Date.parse('2026-12-01T00:00:00.000Z') },
    ]);

    expect(() => parseRemoteFile('unknown.age', '{}')).toThrow(/Unrecognized/);
    expect(() => parseRemoteFile('2026-12.age', 'null')).toThrow(/Invalid/);
  });

  it('mergeView prioritizes v2 month files over legacy on ties and applies tombstones/resurrections', () => {
    const legacy = parseRemoteFile(
      '2026.age',
      JSON.stringify({
        version: 1,
        records: [
          {
            id: 'tie',
            dateTime: '2026-01-10T10:00:00.000Z',
            situation: 'legacy version',
            automaticThoughts: '',
            emotionIntensity: 50,
          },
          {
            id: 'deleted-in-month',
            dateTime: '2026-01-11T10:00:00.000Z',
            situation: 'to delete',
            automaticThoughts: '',
            emotionIntensity: 50,
          },
          {
            id: 'legacy-only',
            dateTime: '2026-01-12T10:00:00.000Z',
            situation: 'keep me',
            automaticThoughts: '',
            emotionIntensity: 50,
          },
        ],
      })
    );

    const month = parseRemoteFile(
      '2026-01.age',
      JSON.stringify({
        format: 'silent-memoirs/emotionbook-month',
        version: 2,
        month: '2026-01',
        records: [
          {
            id: 'tie',
            dateTime: '2026-01-10T10:00:00.000Z',
            situation: 'month v2 version',
            automaticThoughts: '',
            emotionIntensity: 60,
            updatedAt: 0,
          },
          {
            id: 'resurrected',
            dateTime: '2026-01-15T10:00:00.000Z',
            situation: 'came back',
            automaticThoughts: '',
            emotionIntensity: 70,
            updatedAt: '2026-01-20T00:00:00.000Z',
          },
        ],
        deleted: [
          { id: 'deleted-in-month', deletedAt: '2026-01-12T00:00:00.000Z' },
          { id: 'resurrected', deletedAt: '2026-01-18T00:00:00.000Z' },
        ],
      })
    );

    // Pass legacy first to verify mergeView orders month files ahead of legacy files.
    const merged = mergeView([legacy, month]);
    expect(merged.live.map((r) => [r.id, r.situation])).toEqual([
      ['resurrected', 'came back'],
      ['legacy-only', 'keep me'],
      ['tie', 'month v2 version'],
    ]);
    expect(merged.tombstones).toEqual([
      { id: 'deleted-in-month', deletedAt: Date.parse('2026-01-12T00:00:00.000Z') },
    ]);
  });

  it('rejects unknown file format/version and survives malformed nested emotion entries (M-07)', () => {
    expect(() =>
      parseRemoteFile(
        '2026-12.age',
        JSON.stringify({ format: 'other/format', version: 2, records: [] })
      )
    ).toThrow(/Unsupported EmotionBook file format/);

    expect(() =>
      parseRemoteFile('2026-12.age', JSON.stringify({ version: 3, records: [] }))
    ).toThrow(/Unsupported EmotionBook file version/);

    expect(() =>
      parseRemoteFile('2026-12.age', JSON.stringify({ version: 0, records: [] }))
    ).toThrow(/Unsupported EmotionBook file version/);

    expect(() =>
      parseRemoteFile('2026-12.age', JSON.stringify({ version: '2', records: [] }))
    ).toThrow(/Unsupported EmotionBook file version/);

    const parsed = parseRemoteFile(
      '2026-12.age',
      JSON.stringify({
        format: 'silent-memoirs/emotionbook-month',
        version: 2,
        records: [
          {
            id: 'malformed-emotions',
            dateTime: '2026-12-10T10:00:00.000Z',
            situation: 'Still parseable',
            emotionIntensity: 40,
            emotionSelections: [null, 42, { coreEmotion: 123, secondaryEmotion: 'calm' }],
            emotionIntensities: [null, { emotionId: 99, intensity: 50 }, { emotionId: 'calm', intensity: 65 }],
          },
        ],
      })
    );
    expect(parsed.invalid).toBe(0);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0].emotions).toEqual([
      {
        position: 0,
        core: null,
        secondary: 'calm',
        tertiary: null,
        emotionId: 'calm',
        intensity: 65,
      },
    ]);
  });

  it('mergeView resolves exact-timestamp ties deterministically regardless of input order (L-07)', () => {
    const mJan = parseRemoteFile(
      '2026-01.age',
      JSON.stringify({
        version: 2,
        records: [
          {
            id: 'tie-id',
            dateTime: '2026-01-10T10:00:00.000Z',
            situation: 'January copy',
            emotionIntensity: 50,
            updatedAt: '2026-02-01T00:00:00.000Z',
          },
        ],
      })
    );
    const mFeb = parseRemoteFile(
      '2026-02.age',
      JSON.stringify({
        version: 2,
        records: [
          {
            id: 'tie-id',
            dateTime: '2026-02-10T10:00:00.000Z',
            situation: 'February copy',
            emotionIntensity: 50,
            updatedAt: '2026-02-01T00:00:00.000Z',
          },
        ],
      })
    );

    const ab = mergeView([mJan, mFeb]);
    const ba = mergeView([mFeb, mJan]);
    expect(ab.live.map((r) => r.situation)).toEqual(['January copy']);
    expect(ba.live.map((r) => r.situation)).toEqual(['January copy']);
  });
});
