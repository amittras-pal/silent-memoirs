import { describe, expect, it } from 'vitest';
import { loadSqlite3mcNode, openMemoryDb } from '../../../test/sqlite3mcNode';
import { prepareRecord, toRecordRow } from '../data/prepareRecord';
import * as dbOps from './dbOps';
import { CURRENT_SCHEMA_VERSION, migrate } from './schema';

function makeRow(opts: {
  id: string;
  date: Date;
  situation: string;
  thoughts?: string;
  updatedAt: number;
  monthKey?: string;
  coreEmotion?: string;
  secondaryEmotion?: string;
  tertiaryEmotion?: string;
  intensity?: number;
}) {
  const rec = prepareRecord(
    {
      dateTime: opts.date,
      situation: opts.situation,
      automaticThoughts: opts.thoughts ?? '',
      emotionIntensity: opts.intensity ?? 55,
      emotionSelections: opts.coreEmotion
        ? [
            {
              coreEmotion: opts.coreEmotion,
              secondaryEmotion: opts.secondaryEmotion,
              tertiaryEmotion: opts.tertiaryEmotion,
            },
          ]
        : [],
      emotionIntensities: opts.coreEmotion
        ? [
            {
              emotionId: opts.tertiaryEmotion ?? opts.secondaryEmotion ?? opts.coreEmotion,
              intensity: opts.intensity ?? 55,
            },
          ]
        : [],
    },
    { id: opts.id }
  );
  return toRecordRow(rec, opts.updatedAt, opts.monthKey);
}

describe('schema + dbOps against vendored sqlite3mc in Node 24 (WP-5)', () => {
  it('applies migrations idempotently and supports foreign key cascade + analytics SQL', async () => {
    const db = await openMemoryDb();
    try {
      expect(Number(db.selectValue('PRAGMA user_version'))).toBe(CURRENT_SCHEMA_VERSION);
      expect(migrate(db)).toBe(CURRENT_SCHEMA_VERSION);

      const row = makeRow({
        id: 'r1',
        date: new Date(2026, 11, 20, 9, 0),
        situation: 'বাংলা ও हिन्दी টেস্ট',
        thoughts: 'Deep thought',
        updatedAt: 1000,
        coreEmotion: 'angry',
        secondaryEmotion: 'frustrated',
        tertiaryEmotion: 'annoyed',
        intensity: 72,
      });
      dbOps.putRecord(db, row, 2000);

      const analytics = db.selectObjects<{ emotionId: string; cnt: number; avgInt: number }>(
        `SELECT e.emotion_id AS emotionId, count(*) AS cnt, avg(e.intensity) AS avgInt
         FROM record_emotion e
         JOIN record r ON r.id = e.record_id
         WHERE r.deleted_at IS NULL AND r.year = 2026
         GROUP BY 1`
      );
      expect(analytics).toEqual([{ emotionId: 'annoyed', cnt: 1, avgInt: 72 }]);

      // Deleting from record cascades to record_emotion.
      db.exec('DELETE FROM record WHERE id = ?', { bind: ['r1'] });
      expect(Number(db.selectValue('SELECT count(*) FROM record_emotion'))).toBe(0);
    } finally {
      db.close();
    }
  });

  it('handles putRecord, cross-month move priority, deleteRecord content wiping, and list/load ordering', async () => {
    const db = await openMemoryDb();
    try {
      const r1 = makeRow({
        id: 'r1',
        date: new Date(2026, 0, 10, 10, 0),
        situation: 'Jan entry',
        thoughts: 'secret thoughts',
        updatedAt: 1000,
        coreEmotion: 'sad',
      });
      const r2 = makeRow({
        id: 'r2',
        date: new Date(2025, 11, 15, 10, 0),
        situation: 'Dec entry',
        updatedAt: 1100,
      });
      expect(dbOps.putRecord(db, r1, 1000)).toEqual({ changeSeq: 1 });
      expect(dbOps.putRecord(db, r2, 1100)).toEqual({ changeSeq: 2 });

      expect(dbOps.listYears(db)).toEqual([2026, 2025]);
      expect(dbOps.loadYear(db, 2026)).toEqual([{ payload: r1.payload, updatedAt: 1000 }]);
      expect(dbOps.loadAll(db)).toHaveLength(2);

      // Sync 2026-01 first so moving r1 out marks 2026-01 as priority 1 (lost record only).
      dbOps.markMonthSynced(db, '2026-01', 'f-jan', 'm-jan', 1);

      // Move r1 from 2026-01 to 2026-02 -> 2026-02 priority 0, 2026-01 priority 1
      const r1Moved = makeRow({
        id: 'r1',
        date: new Date(2026, 1, 10, 10, 0),
        situation: 'Moved to Feb',
        updatedAt: 2000,
        coreEmotion: 'happy',
      });
      expect(dbOps.putRecord(db, r1Moved, 2000)).toEqual({ changeSeq: 3 });

      expect(dbOps.getDirtyMonths(db)).toEqual([
        { monthKey: '2025-12', reason: 'local', priority: 0, since: 1100, dirtySeq: 2 },
        { monthKey: '2026-02', reason: 'local', priority: 0, since: 2000, dirtySeq: 3 },
        { monthKey: '2026-01', reason: 'local', priority: 1, since: 2000, dirtySeq: 3 },
      ]);

      // deleteRecord clears content and emotions, and is idempotent.
      expect(dbOps.deleteRecord(db, 'missing', 3000, 3000)).toEqual({
        changeSeq: 0,
        deleted: false,
      });
      expect(dbOps.deleteRecord(db, 'r1', 3000, 3000)).toEqual({ changeSeq: 4, deleted: true });
      expect(dbOps.deleteRecord(db, 'r1', 3500, 3500)).toEqual({ changeSeq: 4, deleted: false });

      const raw = db.selectObject<{
        situation: string;
        thoughts: string;
        payload: string;
        deletedAt: number;
      }>('SELECT situation, thoughts, payload, deleted_at AS deletedAt FROM record WHERE id = ?', [
        'r1',
      ]);
      expect(raw).toEqual({
        situation: '',
        thoughts: '',
        payload: '{}',
        deletedAt: 3000,
      });
      expect(Number(db.selectValue('SELECT count(*) FROM record_emotion WHERE record_id = ?', ['r1']))).toBe(0);
      expect(dbOps.loadYear(db, 2026)).toEqual([]);
      expect(dbOps.listYears(db)).toEqual([2025]);
    } finally {
      db.close();
    }
  });

  it('implements month_dirty since transitions between migration and local reasons', async () => {
    const db = await openMemoryDb();
    try {
      // Legacy merge marks 2025-05 dirty with reason 'migration' and old timestamp.
      const legacyRow = makeRow({
        id: 'leg-1',
        date: new Date(2025, 4, 1, 9, 0),
        situation: 'Legacy',
        updatedAt: 0,
      });
      dbOps.mergeRemote(
        db,
        { name: '2025.age', id: 'f-leg', md5: 'm1', kind: 'legacy-year', partitionKey: '2025' },
        [legacyRow],
        [],
        1000
      );
      expect(dbOps.getDirtyMonths(db)).toEqual([
        { monthKey: '2025-05', reason: 'migration', priority: 0, since: 1000, dirtySeq: 0 },
      ]);
      // Migration-only months do NOT trigger unsynced reminders.
      expect(dbOps.getSyncSummary(db)).toEqual({
        unsyncedCount: 0,
        unsyncedSince: null,
        lastSyncAt: null,
        lastError: null,
        bootstrapState: 'pending',
      });

      // Upgrading migration -> local resets `since` to local write time (5000).
      const localRow = makeRow({
        id: 'loc-1',
        date: new Date(2025, 4, 2, 9, 0),
        situation: 'Local write',
        updatedAt: 5000,
      });
      dbOps.putRecord(db, localRow, 5000);
      expect(dbOps.getDirtyMonths(db)).toEqual([
        { monthKey: '2025-05', reason: 'local', priority: 0, since: 5000, dirtySeq: 1 },
      ]);

      // Subsequent migration merge into an already-local month preserves local reason and since (5000).
      const legacyRow2 = makeRow({
        id: 'leg-2',
        date: new Date(2025, 4, 3, 9, 0),
        situation: 'Legacy 2',
        updatedAt: 0,
      });
      dbOps.mergeRemote(
        db,
        { name: '2025.age', id: 'f-leg', md5: 'm2', kind: 'legacy-year', partitionKey: '2025' },
        [legacyRow2],
        [],
        500
      );
      expect(dbOps.getDirtyMonths(db)).toEqual([
        { monthKey: '2025-05', reason: 'local', priority: 0, since: 5000, dirtySeq: 1 },
      ]);
      expect(dbOps.getSyncSummary(db).unsyncedCount).toBe(1);
      expect(dbOps.getSyncSummary(db).unsyncedSince).toBe(5000);
    } finally {
      db.close();
    }
  });

  it('merges remote rows and tombstones, handles importRows, snapshot clearing, and chunked getRecordMonths', async () => {
    const db = await openMemoryDb();
    try {
      const local = makeRow({
        id: 'shared',
        date: new Date(2026, 2, 10, 9, 0),
        situation: 'Local v1',
        updatedAt: 1000,
      });
      dbOps.putRecord(db, local, 1000);

      // Tie keeps local; newer remote replaces; missing row stays; tombstone stub inserts; newer tombstone applies.
      const tie = makeRow({
        id: 'shared',
        date: new Date(2026, 2, 10, 9, 0),
        situation: 'Remote tie',
        updatedAt: 1000,
      });
      const remoteNew = makeRow({
        id: 'remote-new',
        date: new Date(2026, 2, 11, 9, 0),
        situation: 'Remote only',
        updatedAt: 1200,
        monthKey: '2026-03',
      });
      const merge1 = dbOps.mergeRemote(
        db,
        { name: '2026-03.age', id: 'f-mar', md5: 'md5-1', kind: 'month', partitionKey: '2026-03' },
        [tie, remoteNew],
        [{ id: 'stub-del', deletedAt: 1500 }],
        2000
      );
      expect(merge1).toEqual({
        inserted: 1,
        replaced: 0,
        kept: 1,
        tombstoned: 1,
        tombstonesApplied: 0,
      });

      // Newer remote replaces local row and clears change_seq to 0.
      const remoteWin = makeRow({
        id: 'shared',
        date: new Date(2026, 2, 10, 9, 0),
        situation: 'Remote wins',
        updatedAt: 2000,
        monthKey: '2026-03',
      });
      const merge2 = dbOps.mergeRemote(
        db,
        { name: '2026-03.age', id: 'f-mar', md5: 'md5-2', kind: 'month', partitionKey: '2026-03' },
        [remoteWin],
        [],
        2500
      );
      expect(merge2).toEqual({
        inserted: 0,
        replaced: 1,
        kept: 0,
        tombstoned: 0,
        tombstonesApplied: 0,
      });
      expect(
        db.selectValue<number>('SELECT change_seq FROM record WHERE id = ?', ['shared'])
      ).toBe(0);

      // importRows skips both live ('shared') and tombstoned ('stub-del') IDs and shares one change_seq per batch.
      const imported = dbOps.importRows(
        db,
        [
          local,
          makeRow({ id: 'stub-del', date: new Date(2026, 2, 1, 0, 0), situation: 'revive?', updatedAt: 3000 }),
          makeRow({ id: 'imp-1', date: new Date(2026, 3, 1, 9, 0), situation: 'Imp 1', updatedAt: 3000 }),
          makeRow({ id: 'imp-2', date: new Date(2026, 3, 2, 9, 0), situation: 'Imp 2', updatedAt: 3000 }),
        ],
        3000
      );
      expect(imported).toEqual({ imported: 2, skipped: 2 });

      // Snapshot export before a concurrent write keeps dirty row when markMonthSynced runs with old snapshotSeq.
      const snap = dbOps.exportMonth(db, '2026-04', 0);
      expect(snap.records).toHaveLength(2);
      dbOps.putRecord(
        db,
        makeRow({ id: 'imp-3', date: new Date(2026, 3, 3, 9, 0), situation: 'During sync', updatedAt: 4000 }),
        4000
      );
      dbOps.markMonthSynced(db, '2026-04', 'f-apr', 'md5-apr', snap.snapshotSeq);
      expect(dbOps.getDirtyMonths(db).some((d) => d.monthKey === '2026-04')).toBe(true);
      expect(dbOps.getSyncSummary(db).unsyncedCount).toBe(1);

      // Legacy trashed + forgetDriveFile helpers.
      dbOps.mergeRemote(
        db,
        { name: '2024.age', id: 'f-24', md5: 'm24', kind: 'legacy-year', partitionKey: '2024' },
        [],
        [],
        4000
      );
      dbOps.markLegacyTrashed(db, '2024.age');
      expect(dbOps.getDriveFiles(db).find((f) => f.name === '2024.age')?.state).toBe('trashed');
      dbOps.forgetDriveFile(db, '2024.age');
      expect(dbOps.getDriveFiles(db).find((f) => f.name === '2024.age')).toBeUndefined();

      // getRecordMonths chunks > 500 IDs cleanly.
      const manyIds = Array.from({ length: 650 }, (_, i) => `missing-${i}`);
      manyIds.push('shared', 'imp-1');
      expect(dbOps.getRecordMonths(db, [])).toEqual([]);
      expect(dbOps.getRecordMonths(db, manyIds)).toEqual(['2026-03', '2026-04']);
    } finally {
      db.close();
    }
  });

  it('encrypts pages with ChaCha20 via multipleciphers-unix using raw:<64 hex> and rejects wrong/short keys', async () => {
    const sqlite3 = await loadSqlite3mcNode();
    const rc = sqlite3.capi.sqlite3mc_vfs_create('unix', 0);
    expect(rc).toBe(sqlite3.capi.SQLITE_OK);

    const filename = `/wp10-enc-${Date.now()}.db`;
    const goodKey = '0123456789abcdef'.repeat(4); // 64 hex chars (256-bit)
    const wrongKey = 'fedcba9876543210'.repeat(4);
    const sentinel = 'TOP_SECRET_SENTINEL_বাংলা_98765';

    const db1 = new sqlite3.oo1.DB({
      filename,
      vfs: 'multipleciphers-unix',
      flags: 'c',
    });
    try {
      db1.exec("PRAGMA cipher = 'chacha20'");
      db1.exec(`PRAGMA key = 'raw:${goodKey}'`);
      db1.exec('PRAGMA foreign_keys = ON');
      migrate(db1);
      dbOps.putRecord(
        db1,
        makeRow({
          id: 'enc-1',
          date: new Date(2026, 11, 22, 10, 0),
          situation: sentinel,
          thoughts: 'confidential thought',
          updatedAt: 1000,
        }),
        1000
      );
    } finally {
      db1.close();
    }

    // Reopen with right key succeeds.
    const db2 = new sqlite3.oo1.DB({
      filename,
      vfs: 'multipleciphers-unix',
      flags: 'r',
    });
    try {
      db2.exec("PRAGMA cipher = 'chacha20'");
      db2.exec(`PRAGMA key = 'raw:${goodKey}'`);
      const loaded = dbOps.loadYear(db2, 2026);
      expect(loaded).toHaveLength(1);
      expect(loaded[0].payload).toContain(sentinel);
    } finally {
      db2.close();
    }

    // Reopen with wrong key fails with SQLITE_NOTADB (code 26).
    const db3 = new sqlite3.oo1.DB({
      filename,
      vfs: 'multipleciphers-unix',
      flags: 'r',
    });
    try {
      db3.exec("PRAGMA cipher = 'chacha20'");
      db3.exec(`PRAGMA key = 'raw:${wrongKey}'`);
      let caughtCode: number | null = null;
      try {
        db3.selectValue('SELECT count(*) FROM sqlite_master');
      } catch (err) {
        caughtCode =
          typeof err === 'object' && err !== null && 'resultCode' in err
            ? Number((err as { resultCode: number }).resultCode) & 0xff
            : null;
      }
      expect(caughtCode).toBe(sqlite3.capi.SQLITE_NOTADB);
      expect(caughtCode).toBe(26);
    } finally {
      db3.close();
    }

    // Short raw key fails with SQLITE_ERROR.
    const db4 = new sqlite3.oo1.DB({
      filename: ':memory:',
      vfs: 'multipleciphers-unix',
    });
    try {
      db4.exec("PRAGMA cipher = 'chacha20'");
      expect(() => db4.exec("PRAGMA key = 'raw:a1b2c3d4'")).toThrow();
    } finally {
      db4.close();
    }

    // Confirm the unencrypted unix VFS rejects the encrypted file with SQLITE_NOTADB (26).
    // Note: raw OPFS byte scanning for plaintext sentinels runs in Playwright E2E.
    const plainDb = new sqlite3.oo1.DB({
      filename,
      vfs: 'unix',
      flags: 'r',
    });
    try {
      let plainCode: number | null = null;
      try {
        plainDb.selectValue('SELECT count(*) FROM sqlite_master');
      } catch (err) {
        plainCode =
          typeof err === 'object' && err !== null && 'resultCode' in err
            ? Number((err as { resultCode: number }).resultCode) & 0xff
            : null;
      }
      expect(plainCode).toBe(sqlite3.capi.SQLITE_NOTADB);
      expect(plainCode).toBe(26);
    } finally {
      plainDb.close();
    }
  });

  it('clamps timestamps against backward clock skew and future legacy occurredAt (M-03)', async () => {
    const db = await openMemoryDb();
    try {
      const initial = makeRow({
        id: 'skew-1',
        date: new Date(2026, 0, 10, 9, 0),
        situation: 'Initial',
        updatedAt: 5000,
      });
      dbOps.putRecord(db, initial, 5000);

      // Backward clock jump on update clamps updated_at above existing.updatedAt + 1.
      const skewedUpdate = makeRow({
        id: 'skew-1',
        date: new Date(2026, 0, 10, 9, 0),
        situation: 'Updated after NTP jump',
        updatedAt: 2000,
      });
      dbOps.putRecord(db, skewedUpdate, 2000);
      expect(
        db.selectValue<number>('SELECT updated_at FROM record WHERE id = ?', ['skew-1'])
      ).toBe(5001);

      // Backward clock jump on delete clamps deleted_at and updated_at above existing.updatedAt + 1.
      dbOps.deleteRecord(db, 'skew-1', 1000, 1000);
      expect(
        db.selectObject<{ updatedAt: number; deletedAt: number }>(
          'SELECT updated_at AS updatedAt, deleted_at AS deletedAt FROM record WHERE id = ?',
          ['skew-1']
        )
      ).toEqual({ updatedAt: 5002, deletedAt: 5002 });

      // Legacy record with future-dated occurredAt is capped to merge `now`.
      const now = Date.parse('2026-12-23T00:00:00.000Z');
      const futureLegacy = makeRow({
        id: 'leg-future',
        date: new Date('2099-05-01T10:00:00.000Z'),
        situation: 'Typo year 2099',
        updatedAt: 0,
      });
      dbOps.mergeRemote(
        db,
        { name: '2099.age', id: 'f-2099', md5: 'm-2099', kind: 'legacy-year', partitionKey: '2099' },
        [futureLegacy],
        [],
        now
      );
      expect(
        db.selectValue<number>('SELECT updated_at FROM record WHERE id = ?', ['leg-future'])
      ).toBe(now);
    } finally {
      db.close();
    }
  });

  it('clears month_dirty when a remote pull replaces every dirty row with nothing kept, and keeps it otherwise (M-08)', async () => {
    const db = await openMemoryDb();
    try {
      // Case 1: single dirty local row overwritten by newer remote -> month_dirty cleared.
      dbOps.putRecord(
        db,
        makeRow({ id: 'win-1', date: new Date(2026, 5, 1, 9, 0), situation: 'Local older', updatedAt: 1000 }),
        1000
      );
      expect(dbOps.getDirtyMonths(db).map((d) => d.monthKey)).toEqual(['2026-06']);

      dbOps.mergeRemote(
        db,
        { name: '2026-06.age', id: 'f-jun', md5: 'm1', kind: 'month', partitionKey: '2026-06' },
        [makeRow({ id: 'win-1', date: new Date(2026, 5, 1, 9, 0), situation: 'Remote newer', updatedAt: 2000, monthKey: '2026-06' })],
        [],
        2500
      );
      expect(dbOps.getDirtyMonths(db)).toEqual([]);
      expect(dbOps.getSyncSummary(db).unsyncedSince).toBeNull();

      // Case 2: local also has an unsynced insert not in remote -> month_dirty remains.
      dbOps.putRecord(
        db,
        makeRow({ id: 'old-edit', date: new Date(2026, 6, 1, 9, 0), situation: 'Local older', updatedAt: 1000 }),
        1000
      );
      dbOps.putRecord(
        db,
        makeRow({ id: 'local-only', date: new Date(2026, 6, 2, 9, 0), situation: 'Local only', updatedAt: 1500 }),
        1500
      );
      dbOps.mergeRemote(
        db,
        { name: '2026-07.age', id: 'f-jul', md5: 'm2', kind: 'month', partitionKey: '2026-07' },
        [makeRow({ id: 'old-edit', date: new Date(2026, 6, 1, 9, 0), situation: 'Remote newer', updatedAt: 3000, monthKey: '2026-07' })],
        [],
        3500
      );
      expect(dbOps.getDirtyMonths(db).map((d) => d.monthKey)).toEqual(['2026-07']);

      // Case 3: remote keeps a newer local record (kept > 0) -> month_dirty remains.
      dbOps.putRecord(
        db,
        makeRow({ id: 'k-1', date: new Date(2026, 7, 1, 9, 0), situation: 'Local older', updatedAt: 1000 }),
        1000
      );
      dbOps.putRecord(
        db,
        makeRow({ id: 'k-2', date: new Date(2026, 7, 2, 9, 0), situation: 'Local newer', updatedAt: 5000 }),
        5000
      );
      dbOps.mergeRemote(
        db,
        { name: '2026-08.age', id: 'f-aug', md5: 'm3', kind: 'month', partitionKey: '2026-08' },
        [
          makeRow({ id: 'k-1', date: new Date(2026, 7, 1, 9, 0), situation: 'Remote wins', updatedAt: 2000, monthKey: '2026-08' }),
          makeRow({ id: 'k-2', date: new Date(2026, 7, 2, 9, 0), situation: 'Remote older', updatedAt: 1000, monthKey: '2026-08' }),
        ],
        [],
        5500
      );
      expect(dbOps.getDirtyMonths(db).map((d) => d.monthKey)).toEqual(['2026-07', '2026-08']);
    } finally {
      db.close();
    }
  });
});
