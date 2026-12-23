import {
  DEFAULT_EMOTION_INTENSITY,
  type EmotionIntensity,
  type EmotionSelection,
  type ThoughtRecord,
} from '../types';
import { decideRecord, decideTombstone, type LocalMergeState } from './merge';
import { toRecordRow, type RecordRow } from './prepareRecord';

export const EMOTIONBOOK_DIR = 'emotionbook';
/**
 * Tombstone retention window (days). Legacy `YYYY.age` files are only removed by
 * local-store migration syncs, so legacy files require at least one migration
 * sync within 365 days to keep deleted legacy records from reappearing.
 */
export const TOMBSTONE_RETENTION_DAYS = 365;

const MONTH_FILE_FORMAT = 'silent-memoirs/emotionbook-month';
const MAX_SUPPORTED_FILE_VERSION = 2;
const MONTH_FILE_REGEX = /^(\d{4})-(0[1-9]|1[0-2])\.age$/;
const LEGACY_YEAR_FILE_REGEX = /^(\d{4})\.age$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type RemoteFileKind = 'month' | 'legacy-year';

export interface RemoteTombstone {
  id: string;
  deletedAt: number;
}

export interface ParsedRemoteFile {
  kind: RemoteFileKind;
  partitionKey: string;
  rows: RecordRow[];
  tombstones: RemoteTombstone[];
  invalid: number;
}

export function classifyFileName(
  name: string
): { kind: RemoteFileKind; partitionKey: string } | null {
  const monthMatch = MONTH_FILE_REGEX.exec(name);
  if (monthMatch) {
    return { kind: 'month', partitionKey: `${monthMatch[1]}-${monthMatch[2]}` };
  }

  const legacyMatch = LEGACY_YEAR_FILE_REGEX.exec(name);
  if (legacyMatch) {
    return { kind: 'legacy-year', partitionKey: legacyMatch[1] };
  }

  return null;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'string') {
    if (!value.trim()) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

function toThoughtRecord(raw: Record<string, unknown>): ThoughtRecord | null {
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (typeof raw.situation !== 'string' || !raw.situation) return null;

  const occurredAt = parseTimestamp(raw.dateTime);
  if (occurredAt === null) return null;

  const numericIntensity = Number(raw.emotionIntensity);
  const record: ThoughtRecord = {
    id: raw.id,
    dateTime: new Date(occurredAt),
    situation: raw.situation,
    automaticThoughts: typeof raw.automaticThoughts === 'string' ? raw.automaticThoughts : '',
    emotionIntensity: Number.isFinite(numericIntensity)
      ? numericIntensity
      : DEFAULT_EMOTION_INTENSITY,
  };

  if (Array.isArray(raw.emotionIntensities)) {
    record.emotionIntensities = raw.emotionIntensities.filter(
      (entry): entry is EmotionIntensity =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as Record<string, unknown>).emotionId === 'string' &&
        (typeof (entry as Record<string, unknown>).intensity === 'number' ||
          typeof (entry as Record<string, unknown>).intensity === 'string')
    );
  }
  if (Array.isArray(raw.emotionSelections)) {
    record.emotionSelections = raw.emotionSelections
      .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
      .map((entry): EmotionSelection => ({
        ...(typeof entry.coreEmotion === 'string' ? { coreEmotion: entry.coreEmotion } : {}),
        ...(typeof entry.secondaryEmotion === 'string'
          ? { secondaryEmotion: entry.secondaryEmotion }
          : {}),
        ...(typeof entry.tertiaryEmotion === 'string'
          ? { tertiaryEmotion: entry.tertiaryEmotion }
          : {}),
      }));
  }
  if (typeof raw.coreEmotion === 'string') {
    record.coreEmotion = raw.coreEmotion;
  }
  if (typeof raw.secondaryEmotion === 'string') {
    record.secondaryEmotion = raw.secondaryEmotion;
  }
  if (typeof raw.tertiaryEmotion === 'string') {
    record.tertiaryEmotion = raw.tertiaryEmotion;
  }

  return record;
}

export function parseRemoteFile(name: string, json: string): ParsedRemoteFile {
  const classified = classifyFileName(name);
  if (!classified) {
    throw new Error(`Unrecognized EmotionBook file name: ${name}`);
  }

  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid EmotionBook file payload');
  }

  const fileObj = parsed as Record<string, unknown>;
  if (fileObj.format !== undefined && fileObj.format !== MONTH_FILE_FORMAT) {
    throw new Error(`Unsupported EmotionBook file format: ${String(fileObj.format)}`);
  }
  if (
    fileObj.version !== undefined &&
    (typeof fileObj.version !== 'number' ||
      !Number.isInteger(fileObj.version) ||
      fileObj.version < 1 ||
      fileObj.version > MAX_SUPPORTED_FILE_VERSION)
  ) {
    throw new Error(`Unsupported EmotionBook file version: ${String(fileObj.version)}`);
  }

  const rows: RecordRow[] = [];
  const tombstones: RemoteTombstone[] = [];
  let invalid = 0;

  if (Array.isArray(fileObj.records)) {
    const fileMonth = classified.kind === 'month' ? classified.partitionKey : undefined;
    for (const entry of fileObj.records) {
      if (!entry || typeof entry !== 'object') {
        invalid++;
        continue;
      }
      const raw = entry as Record<string, unknown>;
      const record = toThoughtRecord(raw);
      if (!record) {
        invalid++;
        continue;
      }

      let updatedAt = 0;
      if (classified.kind === 'month') {
        const parsedUpdatedAt = parseTimestamp(raw.updatedAt);
        if (parsedUpdatedAt !== null && parsedUpdatedAt > 0) {
          updatedAt = parsedUpdatedAt;
        }
      }

      rows.push(toRecordRow(record, updatedAt, fileMonth));
    }
  }

  rows.sort((a, b) => b.occurredAt - a.occurredAt);

  if (Array.isArray(fileObj.deleted)) {
    for (const entry of fileObj.deleted) {
      if (!entry || typeof entry !== 'object') {
        invalid++;
        continue;
      }
      const raw = entry as Record<string, unknown>;
      if (typeof raw.id !== 'string' || !raw.id) {
        invalid++;
        continue;
      }
      const deletedAt = parseTimestamp(raw.deletedAt);
      if (deletedAt === null) {
        invalid++;
        continue;
      }
      tombstones.push({ id: raw.id, deletedAt });
    }
  }

  return {
    kind: classified.kind,
    partitionKey: classified.partitionKey,
    rows,
    tombstones,
    invalid,
  };
}

export function serializeMonthFile(
  month: string,
  records: { payload: string; updatedAt: number }[],
  tombstones: RemoteTombstone[],
  now: number
): string {
  const serializedRecords = records
    .map(({ payload, updatedAt }) => {
      const obj = JSON.parse(payload) as Record<string, unknown>;
      const occurredAt = parseTimestamp(obj.dateTime) ?? 0;
      const id = typeof obj.id === 'string' ? obj.id : '';
      const entry: Record<string, unknown> =
        updatedAt > 0
          ? { ...obj, updatedAt: new Date(updatedAt).toISOString() }
          : { ...obj };
      return { occurredAt, id, entry };
    })
    .sort((a, b) => b.occurredAt - a.occurredAt || a.id.localeCompare(b.id))
    .map((item) => item.entry);

  const cutoff = now - TOMBSTONE_RETENTION_DAYS * MS_PER_DAY;
  const latestTombstones = new Map<string, number>();
  for (const tombstone of tombstones) {
    if (tombstone.deletedAt < cutoff) continue;
    const prev = latestTombstones.get(tombstone.id);
    if (prev === undefined || tombstone.deletedAt > prev) {
      latestTombstones.set(tombstone.id, tombstone.deletedAt);
    }
  }

  const deleted = Array.from(latestTombstones.entries())
    .map(([id, deletedAt]) => ({ id, deletedAt }))
    .sort((a, b) => b.deletedAt - a.deletedAt || a.id.localeCompare(b.id))
    .map(({ id, deletedAt }) => ({ id, deletedAt: new Date(deletedAt).toISOString() }));

  return JSON.stringify({
    format: MONTH_FILE_FORMAT,
    version: 2,
    month,
    updatedAt: new Date(now).toISOString(),
    records: serializedRecords,
    deleted,
  });
}

export function mergeView(
  files: ParsedRemoteFile[]
): { live: RecordRow[]; tombstones: RemoteTombstone[] } {
  const orderedFiles = [
    ...files
      .filter((file) => file.kind === 'month')
      .sort((a, b) => a.partitionKey.localeCompare(b.partitionKey)),
    ...files
      .filter((file) => file.kind === 'legacy-year')
      .sort((a, b) => a.partitionKey.localeCompare(b.partitionKey)),
  ];

  const stateById = new Map<
    string,
    { updatedAt: number; deletedAt: number | null; row: RecordRow | null }
  >();

  for (const file of orderedFiles) {
    for (const row of file.rows) {
      const existing = stateById.get(row.id);
      const local: LocalMergeState | null = existing
        ? { updatedAt: existing.updatedAt, deletedAt: existing.deletedAt }
        : null;
      const decision = decideRecord(local, row.updatedAt);
      if (decision === 'insert' || decision === 'replace') {
        stateById.set(row.id, { updatedAt: row.updatedAt, deletedAt: null, row });
      }
    }

    for (const tombstone of file.tombstones) {
      const existing = stateById.get(tombstone.id);
      const local: LocalMergeState | null = existing
        ? { updatedAt: existing.updatedAt, deletedAt: existing.deletedAt }
        : null;
      const decision = decideTombstone(local, tombstone.deletedAt);
      if (decision === 'insert-stub' || decision === 'apply') {
        stateById.set(tombstone.id, {
          updatedAt: tombstone.deletedAt,
          deletedAt: tombstone.deletedAt,
          row: null,
        });
      }
    }
  }

  const live: RecordRow[] = [];
  const tombstones: RemoteTombstone[] = [];

  for (const [id, entry] of stateById) {
    if (entry.deletedAt !== null) {
      tombstones.push({ id, deletedAt: entry.deletedAt });
    } else if (entry.row !== null) {
      live.push(entry.row);
    }
  }

  live.sort((a, b) => b.occurredAt - a.occurredAt);
  tombstones.sort((a, b) => b.deletedAt - a.deletedAt);

  return { live, tombstones };
}
