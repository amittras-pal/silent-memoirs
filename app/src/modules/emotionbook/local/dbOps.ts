import type { RemoteTombstone } from '../data/codec';
import { decideRecord, decideTombstone, type LocalMergeState } from '../data/merge';
import { monthKeyOf, yearOfMonthKey } from '../data/monthKey';
import type { EmotionRow, RecordRow } from '../data/prepareRecord';
import type {
  DbFileRef,
  DeleteRecordResult,
  DirtyMonthRow,
  DriveFileRow,
  ExportMonthResult,
  ImportRowsResult,
  KvKey,
  MergeRemoteResult,
  PutRecordResult,
  StoredRecordItem,
  SyncSummaryResult,
} from './dbProtocol';
import type { Sqlite3Db } from './sqlite3mc';

function toInt(value: number): number {
  return Math.trunc(value);
}

function getKv(db: Sqlite3Db, key: KvKey): string | null {
  const value = db.selectValue<string>('SELECT value FROM kv WHERE key = ?', [key]);
  return typeof value === 'string' ? value : null;
}

export function setKv(db: Sqlite3Db, key: KvKey, value: string): void {
  db.exec(
    `INSERT INTO kv (key, value)
     VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    { bind: [key, value] }
  );
}

function readNextSeq(db: Sqlite3Db): number {
  const raw = getKv(db, 'next_seq');
  if (!raw) return 1;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

function allocNextSeq(db: Sqlite3Db): number {
  const seq = readNextSeq(db);
  setKv(db, 'next_seq', String(seq + 1));
  return seq;
}

function markMonthDirty(
  db: Sqlite3Db,
  monthKey: string,
  reason: 'local' | 'migration',
  priority: number,
  since: number,
  dirtySeq: number
): void {
  db.exec(
    `INSERT INTO month_dirty (month_key, reason, priority, since, dirty_seq)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(month_key) DO UPDATE SET
       reason = CASE
         WHEN month_dirty.reason = 'local' OR excluded.reason = 'local' THEN 'local'
         ELSE 'migration'
       END,
       priority = MIN(month_dirty.priority, excluded.priority),
       since = CASE
         WHEN month_dirty.reason = 'migration' AND excluded.reason = 'local' THEN excluded.since
         WHEN month_dirty.reason = 'local' AND excluded.reason = 'migration' THEN month_dirty.since
         ELSE MIN(month_dirty.since, excluded.since)
       END,
       dirty_seq = MAX(month_dirty.dirty_seq, excluded.dirty_seq)`,
    { bind: [monthKey, reason, toInt(priority), toInt(since), toInt(dirtySeq)] }
  );
}

function replaceRecordEmotions(
  db: Sqlite3Db,
  recordId: string,
  emotions: readonly EmotionRow[]
): void {
  db.exec('DELETE FROM record_emotion WHERE record_id = ?', { bind: [recordId] });
  for (const emotion of emotions) {
    db.exec(
      `INSERT INTO record_emotion
         (record_id, position, core, secondary, tertiary, emotion_id, intensity)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      {
        bind: [
          recordId,
          toInt(emotion.position),
          emotion.core,
          emotion.secondary,
          emotion.tertiary,
          emotion.emotionId,
          Math.round(emotion.intensity),
        ],
      }
    );
  }
}

function upsertLiveRecord(
  db: Sqlite3Db,
  row: RecordRow,
  monthKey: string,
  year: number,
  updatedAt: number,
  changeSeq: number
): void {
  db.exec(
    `INSERT INTO record
       (id, occurred_at, month_key, year, situation, thoughts, avg_intensity, payload, updated_at, deleted_at, change_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(id) DO UPDATE SET
       occurred_at = excluded.occurred_at,
       month_key = excluded.month_key,
       year = excluded.year,
       situation = excluded.situation,
       thoughts = excluded.thoughts,
       avg_intensity = excluded.avg_intensity,
       payload = excluded.payload,
       updated_at = excluded.updated_at,
       deleted_at = NULL,
       change_seq = excluded.change_seq`,
    {
      bind: [
        row.id,
        toInt(row.occurredAt),
        monthKey,
        toInt(year),
        row.situation,
        row.thoughts,
        Math.round(row.avgIntensity),
        row.payload,
        toInt(updatedAt),
        toInt(changeSeq),
      ],
    }
  );
  replaceRecordEmotions(db, row.id, row.emotions);
}

export function listYears(db: Sqlite3Db): number[] {
  return db
    .selectValues<number>(
      'SELECT DISTINCT year FROM record WHERE deleted_at IS NULL ORDER BY year DESC'
    )
    .map((year) => Number(year));
}

export function loadYear(db: Sqlite3Db, year: number): StoredRecordItem[] {
  return db.selectObjects<StoredRecordItem>(
    `SELECT payload, updated_at AS updatedAt
     FROM record
     WHERE year = ? AND deleted_at IS NULL
     ORDER BY occurred_at DESC, id ASC`,
    [toInt(year)]
  );
}

export function loadAll(db: Sqlite3Db): StoredRecordItem[] {
  return db.selectObjects<StoredRecordItem>(
    `SELECT payload, updated_at AS updatedAt
     FROM record
     WHERE deleted_at IS NULL
     ORDER BY occurred_at DESC, id ASC`
  );
}

export function putRecord(
  db: Sqlite3Db,
  row: RecordRow,
  now: number = Date.now()
): PutRecordResult {
  const existing = db.selectObject<{ monthKey: string; updatedAt: number }>(
    'SELECT month_key AS monthKey, updated_at AS updatedAt FROM record WHERE id = ?',
    [row.id]
  );
  const clampedUpdatedAt = existing
    ? Math.max(toInt(row.updatedAt), toInt(existing.updatedAt) + 1)
    : toInt(row.updatedAt);
  const seq = allocNextSeq(db);
  upsertLiveRecord(db, row, row.monthKey, row.year, clampedUpdatedAt, seq);
  markMonthDirty(db, row.monthKey, 'local', 0, now, seq);
  if (existing && existing.monthKey !== row.monthKey) {
    markMonthDirty(db, existing.monthKey, 'local', 1, now, seq);
  }
  return { changeSeq: seq };
}

export function deleteRecord(
  db: Sqlite3Db,
  id: string,
  deletedAt: number,
  now: number = Date.now()
): DeleteRecordResult {
  const existing = db.selectObject<{
    monthKey: string;
    updatedAt: number;
    deletedAt: number | null;
    changeSeq: number;
  }>(
    `SELECT month_key AS monthKey,
            updated_at AS updatedAt,
            deleted_at AS deletedAt,
            change_seq AS changeSeq
     FROM record
     WHERE id = ?`,
    [id]
  );

  if (!existing) {
    return { changeSeq: 0, deleted: false };
  }
  if (existing.deletedAt !== null) {
    return { changeSeq: existing.changeSeq, deleted: false };
  }

  const seq = allocNextSeq(db);
  const ts = Math.max(toInt(deletedAt), toInt(existing.updatedAt) + 1);
  db.exec(
    `UPDATE record
     SET situation = '',
         thoughts = '',
         avg_intensity = 0,
         payload = '{}',
         updated_at = ?,
         deleted_at = ?,
         change_seq = ?
     WHERE id = ?`,
    { bind: [ts, ts, seq, id] }
  );
  db.exec('DELETE FROM record_emotion WHERE record_id = ?', { bind: [id] });
  markMonthDirty(db, existing.monthKey, 'local', 0, now, seq);
  return { changeSeq: seq, deleted: true };
}

export function importRows(
  db: Sqlite3Db,
  rows: readonly RecordRow[],
  now: number = Date.now()
): ImportRowsResult {
  let imported = 0;
  let skipped = 0;
  let seq: number | null = null;
  const touchedMonths = new Set<string>();

  for (const row of rows) {
    const exists = db.selectValue<number>('SELECT 1 FROM record WHERE id = ?', [row.id]);
    if (exists !== undefined) {
      skipped++;
      continue;
    }

    if (seq === null) {
      seq = allocNextSeq(db);
    }

    upsertLiveRecord(db, row, row.monthKey, row.year, row.updatedAt, seq);
    touchedMonths.add(row.monthKey);
    imported++;
  }

  if (seq !== null) {
    for (const monthKey of touchedMonths) {
      markMonthDirty(db, monthKey, 'local', 0, now, seq);
    }
  }

  return { imported, skipped };
}

export function mergeRemote(
  db: Sqlite3Db,
  file: DbFileRef,
  rows: readonly RecordRow[],
  tombstones: readonly RemoteTombstone[],
  now: number = Date.now()
): MergeRemoteResult {
  let inserted = 0;
  let replaced = 0;
  let kept = 0;
  let tombstoned = 0;
  let tombstonesApplied = 0;
  let replacedByRemote = 0;
  const migrationMonths = new Set<string>();

  for (const row of rows) {
    const existing = db.selectObject<{ updatedAt: number; deletedAt: number | null }>(
      'SELECT updated_at AS updatedAt, deleted_at AS deletedAt FROM record WHERE id = ?',
      [row.id]
    );
    const local: LocalMergeState | null = existing
      ? { updatedAt: existing.updatedAt, deletedAt: existing.deletedAt }
      : null;

    const decision = decideRecord(local, row.updatedAt);
    if (decision === 'keep') {
      kept++;
      continue;
    }

    const targetMonthKey = file.kind === 'month' ? file.partitionKey : row.monthKey;
    const targetYear = yearOfMonthKey(targetMonthKey);
    const storedUpdatedAt =
      file.kind === 'legacy-year' && row.updatedAt === 0
        ? Math.min(toInt(row.occurredAt), toInt(now))
        : toInt(row.updatedAt);

    upsertLiveRecord(db, row, targetMonthKey, targetYear, storedUpdatedAt, 0);

    if (decision === 'insert') {
      inserted++;
      if (file.kind === 'legacy-year') {
        migrationMonths.add(targetMonthKey);
      }
    } else {
      replaced++;
      replacedByRemote++;
    }
  }

  for (const tombstone of tombstones) {
    const existing = db.selectObject<{ updatedAt: number; deletedAt: number | null }>(
      'SELECT updated_at AS updatedAt, deleted_at AS deletedAt FROM record WHERE id = ?',
      [tombstone.id]
    );
    const local: LocalMergeState | null = existing
      ? { updatedAt: existing.updatedAt, deletedAt: existing.deletedAt }
      : null;

    const decision = decideTombstone(local, tombstone.deletedAt);
    if (decision === 'keep') {
      kept++;
      continue;
    }

    const ts = toInt(tombstone.deletedAt);
    if (decision === 'insert-stub') {
      const stubMonthKey =
        file.kind === 'month' ? file.partitionKey : monthKeyOf(new Date(ts));
      const stubYear = yearOfMonthKey(stubMonthKey);
      db.exec(
        `INSERT INTO record
           (id, occurred_at, month_key, year, situation, thoughts, avg_intensity, payload, updated_at, deleted_at, change_seq)
         VALUES (?, ?, ?, ?, '', '', 0, '{}', ?, ?, 0)`,
        { bind: [tombstone.id, ts, stubMonthKey, toInt(stubYear), ts, ts] }
      );
    } else {
      if (file.kind === 'month') {
        const targetYear = yearOfMonthKey(file.partitionKey);
        db.exec(
          `UPDATE record
           SET month_key = ?,
               year = ?,
               situation = '',
               thoughts = '',
               avg_intensity = 0,
               payload = '{}',
               updated_at = ?,
               deleted_at = ?,
               change_seq = 0
           WHERE id = ?`,
          { bind: [file.partitionKey, toInt(targetYear), ts, ts, tombstone.id] }
        );
      } else {
        db.exec(
          `UPDATE record
           SET situation = '',
               thoughts = '',
               avg_intensity = 0,
               payload = '{}',
               updated_at = ?,
               deleted_at = ?,
               change_seq = 0
           WHERE id = ?`,
          { bind: [ts, ts, tombstone.id] }
        );
      }
      db.exec('DELETE FROM record_emotion WHERE record_id = ?', { bind: [tombstone.id] });
      tombstonesApplied++;
      replacedByRemote++;
    }
    tombstoned++;
  }

  for (const monthKey of migrationMonths) {
    markMonthDirty(db, monthKey, 'migration', 0, now, 0);
  }

  if (
    file.kind === 'month' &&
    replacedByRemote > 0 &&
    kept === 0 &&
    !migrationMonths.has(file.partitionKey)
  ) {
    const remainingDirtyRows = Number(
      db.selectValue(
        'SELECT count(*) FROM record WHERE month_key = ? AND change_seq > 0',
        [file.partitionKey]
      ) ?? 0
    );
    if (remainingDirtyRows === 0) {
      db.exec("DELETE FROM month_dirty WHERE month_key = ? AND reason = 'local'", {
        bind: [file.partitionKey],
      });
    }
  }

  db.exec(
    `INSERT INTO drive_file (name, kind, partition_key, file_id, md5, synced_seq, state)
     VALUES (?, ?, ?, ?, ?, 0, 'active')
     ON CONFLICT(name) DO UPDATE SET
       kind = excluded.kind,
       partition_key = excluded.partition_key,
       file_id = excluded.file_id,
       md5 = excluded.md5,
       state = 'active'`,
    { bind: [file.name, file.kind, file.partitionKey, file.id, file.md5] }
  );

  return { inserted, replaced, kept, tombstoned, tombstonesApplied };
}

export function getDriveFiles(db: Sqlite3Db): DriveFileRow[] {
  return db.selectObjects<DriveFileRow>(
    `SELECT name,
            kind,
            partition_key AS partitionKey,
            file_id AS fileId,
            md5,
            synced_seq AS syncedSeq,
            state
     FROM drive_file
     ORDER BY name ASC`
  );
}

export function getDirtyMonths(db: Sqlite3Db): DirtyMonthRow[] {
  return db.selectObjects<DirtyMonthRow>(
    `SELECT month_key AS monthKey,
            reason,
            priority,
            since,
            dirty_seq AS dirtySeq
     FROM month_dirty
     ORDER BY priority ASC, month_key ASC`
  );
}

export function exportMonth(
  db: Sqlite3Db,
  month: string,
  tombstoneCutoff: number
): ExportMonthResult {
  const snapshotSeq = readNextSeq(db) - 1;
  const fileId =
    db.selectValue<string | null>('SELECT file_id FROM drive_file WHERE name = ?', [
      `${month}.age`,
    ]) ?? null;
  const records = db.selectObjects<StoredRecordItem>(
    `SELECT payload, updated_at AS updatedAt
     FROM record
     WHERE month_key = ? AND deleted_at IS NULL
     ORDER BY occurred_at DESC, id ASC`,
    [month]
  );
  const tombstones = db.selectObjects<RemoteTombstone>(
    `SELECT id, deleted_at AS deletedAt
     FROM record
     WHERE month_key = ? AND deleted_at IS NOT NULL AND deleted_at >= ?
     ORDER BY deleted_at DESC, id ASC`,
    [month, toInt(tombstoneCutoff)]
  );

  return { snapshotSeq, fileId, records, tombstones };
}

export function markMonthSynced(
  db: Sqlite3Db,
  month: string,
  fileId: string,
  md5: string | null,
  snapshotSeq: number
): void {
  const seq = toInt(snapshotSeq);
  db.exec(
    `INSERT INTO drive_file (name, kind, partition_key, file_id, md5, synced_seq, state)
     VALUES (?, 'month', ?, ?, ?, ?, 'active')
     ON CONFLICT(name) DO UPDATE SET
       kind = 'month',
       partition_key = excluded.partition_key,
       file_id = excluded.file_id,
       md5 = excluded.md5,
       synced_seq = MAX(drive_file.synced_seq, excluded.synced_seq),
       state = 'active'`,
    { bind: [`${month}.age`, month, fileId, md5, seq] }
  );
  clearDirty(db, month, seq);
}

export function clearDirty(db: Sqlite3Db, month: string, snapshotSeq: number): void {
  db.exec('DELETE FROM month_dirty WHERE month_key = ? AND dirty_seq <= ?', {
    bind: [month, toInt(snapshotSeq)],
  });
}

export function forgetDriveFile(db: Sqlite3Db, name: string): void {
  db.exec('DELETE FROM drive_file WHERE name = ?', { bind: [name] });
}

export function markLegacyTrashed(db: Sqlite3Db, name: string): void {
  db.exec(
    "UPDATE drive_file SET state = 'trashed' WHERE name = ? AND kind = 'legacy-year'",
    { bind: [name] }
  );
}

const RECORD_MONTHS_CHUNK_SIZE = 500;

export function getRecordMonths(db: Sqlite3Db, ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  const months = new Set<string>();
  for (let i = 0; i < ids.length; i += RECORD_MONTHS_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + RECORD_MONTHS_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const found = db.selectValues<string>(
      `SELECT DISTINCT month_key FROM record WHERE id IN (${placeholders})`,
      chunk
    );
    for (const month of found) {
      if (typeof month === 'string' && month) {
        months.add(month);
      }
    }
  }
  return Array.from(months).sort((a, b) => a.localeCompare(b));
}

export function getSyncSummary(db: Sqlite3Db): SyncSummaryResult {
  const unsyncedCount = Number(
    db.selectValue(
      `SELECT count(*)
       FROM record r
       LEFT JOIN drive_file f ON f.name = r.month_key || '.age'
       WHERE r.change_seq > coalesce(f.synced_seq, 0)`
    ) ?? 0
  );

  const rawSince = db.selectValue<number | null>(
    "SELECT min(since) FROM month_dirty WHERE reason = 'local'"
  );
  const unsyncedSince = typeof rawSince === 'number' && Number.isFinite(rawSince) ? rawSince : null;

  const rawLastSync = getKv(db, 'last_sync_at');
  let lastSyncAt: number | null = null;
  if (rawLastSync) {
    const parsed = Number(rawLastSync);
    if (Number.isFinite(parsed) && parsed >= 0) {
      lastSyncAt = parsed;
    }
  }

  const rawLastError = getKv(db, 'last_sync_error');
  const lastError = rawLastError ? rawLastError : null;
  const bootstrapState = getKv(db, 'bootstrap_state') === 'complete' ? 'complete' : 'pending';

  return { unsyncedCount, unsyncedSince, lastSyncAt, lastError, bootstrapState };
}
