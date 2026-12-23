import { decryptData, encryptData, type AgeIdentity } from '../../../lib/crypto';
import { getRecordEmotionSelections, type ThoughtRecord } from '../types';
import {
  classifyFileName,
  mergeView,
  parseRemoteFile,
  serializeMonthFile,
  TOMBSTONE_RETENTION_DAYS,
  type ParsedRemoteFile,
  type RemoteTombstone,
} from './codec';
import type { EmotionBookDriveGateway, RemoteFileMeta } from './driveGateway';
import { monthKeyOf } from './monthKey';
import {
  fromPayload,
  prepareRecord,
  toRecordRow,
  type RecordRow,
  type ThoughtRecordInput,
} from './prepareRecord';
import type { EmotionBookRepository } from './repository';

const DOWNLOAD_CONCURRENCY = 4;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface MonthState {
  rows: Map<string, RecordRow>;
  tombstones: Map<string, number>;
}

function emptyMonthState(): MonthState {
  return { rows: new Map(), tombstones: new Map() };
}

function cloneMonthState(state: MonthState): MonthState {
  return {
    rows: new Map(state.rows),
    tombstones: new Map(state.tombstones),
  };
}

function monthStateFromParsed(parsed: ParsedRemoteFile): MonthState {
  const rows = new Map<string, RecordRow>();
  for (const row of parsed.rows) {
    const prev = rows.get(row.id);
    if (!prev || row.updatedAt >= prev.updatedAt) {
      rows.set(row.id, row);
    }
  }

  const tombstones = new Map<string, number>();
  for (const tombstone of parsed.tombstones) {
    const prev = tombstones.get(tombstone.id);
    if (prev === undefined || tombstone.deletedAt > prev) {
      tombstones.set(tombstone.id, tombstone.deletedAt);
    }
  }

  return { rows, tombstones };
}

function monthStateToParsed(month: string, state: MonthState): ParsedRemoteFile {
  const tombstones: RemoteTombstone[] = Array.from(state.tombstones.entries()).map(
    ([id, deletedAt]) => ({ id, deletedAt })
  );
  return {
    kind: 'month',
    partitionKey: month,
    rows: Array.from(state.rows.values()),
    tombstones,
    invalid: 0,
  };
}

/**
 * Drops tombstones older than TOMBSTONE_RETENTION_DAYS (365 days).
 * Drive-only mode never migrates or trashes legacy `YYYY.age` files, so legacy
 * files require at least one local-store migration sync within 365 days to
 * prevent deleted legacy records from reappearing after tombstone expiry.
 */
function pruneTombstones(tombstones: Map<string, number>, now: number): RemoteTombstone[] {
  const cutoff = now - TOMBSTONE_RETENTION_DAYS * MS_PER_DAY;
  const active: RemoteTombstone[] = [];
  for (const [id, deletedAt] of tombstones) {
    if (deletedAt >= cutoff) {
      active.push({ id, deletedAt });
    }
  }
  return active;
}

async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      await worker(items[current]);
    }
  });
  await Promise.all(runners);
}

export class DriveEmotionBookRepository implements EmotionBookRepository {
  readonly mode = 'drive' as const;

  private readonly gateway: EmotionBookDriveGateway;
  private readonly identity: AgeIdentity;
  private readonly now: () => number;

  private listing: Map<string, RemoteFileMeta> | null = null;
  private readonly monthCache = new Map<string, MonthState>();
  private readonly legacyCache = new Map<string, ParsedRemoteFile>();
  private readonly recordMonthIndex = new Map<string, string>();

  constructor(
    gateway: EmotionBookDriveGateway,
    identity: AgeIdentity,
    now: () => number = () => Date.now()
  ) {
    this.gateway = gateway;
    this.identity = identity;
    this.now = now;
  }

  private async ensureListing(): Promise<Map<string, RemoteFileMeta>> {
    if (this.listing) return this.listing;

    const files = await this.gateway.list();
    const map = new Map<string, RemoteFileMeta>();
    for (const file of files) {
      if (classifyFileName(file.name)) {
        map.set(file.name, file);
      }
    }
    this.listing = map;
    return map;
  }

  private async downloadAndParse(file: RemoteFileMeta): Promise<ParsedRemoteFile> {
    const encrypted = await this.gateway.download(file);
    const json = await decryptData(this.identity.secretKey, encrypted);
    return parseRemoteFile(file.name, json);
  }

  private async ensureMonthLoaded(month: string): Promise<MonthState> {
    const cached = this.monthCache.get(month);
    if (cached) return cached;

    const listing = await this.ensureListing();
    const meta = listing.get(`${month}.age`);
    if (!meta) {
      const empty = emptyMonthState();
      this.monthCache.set(month, empty);
      return empty;
    }

    const parsed = await this.downloadAndParse(meta);
    const state = monthStateFromParsed(parsed);
    this.monthCache.set(month, state);
    return state;
  }

  private async persistMonth(month: string, state: MonthState, now: number): Promise<void> {
    const fileName = `${month}.age`;
    const records = Array.from(state.rows.values()).map((row) => ({
      payload: row.payload,
      updatedAt: row.updatedAt,
    }));
    const activeTombstones = pruneTombstones(state.tombstones, now);
    const listing = await this.ensureListing();

    if (records.length === 0 && activeTombstones.length === 0) {
      const existingMeta = listing.get(fileName);
      if (existingMeta) {
        await this.gateway.trash(existingMeta);
        listing.delete(fileName);
      }
      this.monthCache.set(month, emptyMonthState());
      return;
    }

    const json = serializeMonthFile(month, records, activeTombstones, now);
    const encrypted = await encryptData(this.identity.publicKey, json);
    const uploadedMeta = await this.gateway.upload(fileName, encrypted);
    listing.set(fileName, uploadedMeta);

    const committedTombstones = new Map<string, number>();
    for (const tombstone of activeTombstones) {
      committedTombstones.set(tombstone.id, tombstone.deletedAt);
    }
    this.monthCache.set(month, { rows: new Map(state.rows), tombstones: committedTombstones });
  }

  private indexRecordMonth(row: RecordRow): void {
    const existingMonth = this.recordMonthIndex.get(row.id);
    if (existingMonth && existingMonth !== row.monthKey) {
      const existingUpdatedAt = this.monthCache.get(existingMonth)?.rows.get(row.id)?.updatedAt;
      if (existingUpdatedAt !== undefined && existingUpdatedAt >= row.updatedAt) {
        return;
      }
    }
    this.recordMonthIndex.set(row.id, row.monthKey);
  }

  private collectYearFiles(year: string): ParsedRemoteFile[] {
    const files: ParsedRemoteFile[] = [];
    const prefix = `${year}-`;
    for (const [month, state] of this.monthCache) {
      if (month.startsWith(prefix)) {
        files.push(monthStateToParsed(month, state));
      }
    }
    const legacy = this.legacyCache.get(year);
    if (legacy) {
      files.push(legacy);
    }
    return files;
  }

  async listYears(): Promise<string[]> {
    const listing = await this.ensureListing();
    const years = new Set<string>();
    for (const name of listing.keys()) {
      const classified = classifyFileName(name);
      if (!classified) continue;
      years.add(
        classified.kind === 'month' ? classified.partitionKey.slice(0, 4) : classified.partitionKey
      );
    }
    return Array.from(years).sort((a, b) => Number(b) - Number(a));
  }

  async loadYear(year: string): Promise<ThoughtRecord[]> {
    const listing = await this.ensureListing();
    const toDownload: RemoteFileMeta[] = [];

    for (const [name, meta] of listing) {
      const classified = classifyFileName(name);
      if (!classified) continue;
      if (classified.kind === 'month' && classified.partitionKey.startsWith(`${year}-`)) {
        if (!this.monthCache.has(classified.partitionKey)) {
          toDownload.push(meta);
        }
      } else if (classified.kind === 'legacy-year' && classified.partitionKey === year) {
        if (!this.legacyCache.has(year)) {
          toDownload.push(meta);
        }
      }
    }

    await mapWithConcurrency(toDownload, DOWNLOAD_CONCURRENCY, async (meta) => {
      const parsed = await this.downloadAndParse(meta);
      if (parsed.kind === 'month') {
        this.monthCache.set(parsed.partitionKey, monthStateFromParsed(parsed));
      } else {
        this.legacyCache.set(parsed.partitionKey, parsed);
      }
    });

    const { live, tombstones } = mergeView(this.collectYearFiles(year));
    for (const row of live) {
      this.indexRecordMonth(row);
    }
    const yearPrefix = `${year}-`;
    for (const tombstone of tombstones) {
      if (this.recordMonthIndex.get(tombstone.id)?.startsWith(yearPrefix)) {
        this.recordMonthIndex.delete(tombstone.id);
      }
    }

    return live.map((row) => fromPayload(row.payload, row.updatedAt));
  }

  async create(input: ThoughtRecordInput): Promise<ThoughtRecord> {
    const now = this.now();
    const record = prepareRecord(input, {});
    if (record.dateTime.getTime() > now) {
      throw new RangeError('Thought record date cannot be in the future.');
    }
    const month = monthKeyOf(record.dateTime);
    const row = toRecordRow(record, now, month);

    const currentState = await this.ensureMonthLoaded(month);
    const nextState = cloneMonthState(currentState);
    nextState.rows.set(row.id, row);
    nextState.tombstones.delete(row.id);

    await this.persistMonth(month, nextState, now);
    this.recordMonthIndex.set(row.id, month);

    return fromPayload(row.payload, row.updatedAt);
  }

  async update(id: string, input: ThoughtRecordInput): Promise<ThoughtRecord> {
    const now = this.now();
    const updated = prepareRecord(input, { id });
    if (updated.dateTime.getTime() > now) {
      throw new RangeError('Thought record date cannot be in the future.');
    }
    const newMonth = monthKeyOf(updated.dateTime);
    const oldMonth = this.recordMonthIndex.get(id) ?? newMonth;

    const currentDest = await this.ensureMonthLoaded(newMonth);
    const currentSrc = oldMonth === newMonth ? currentDest : await this.ensureMonthLoaded(oldMonth);
    const existingUpdatedAt =
      currentSrc.rows.get(id)?.updatedAt ?? currentDest.rows.get(id)?.updatedAt;
    const writeTs =
      existingUpdatedAt !== undefined ? Math.max(now, existingUpdatedAt + 1) : now;
    const row = toRecordRow(updated, writeTs, newMonth);

    const nextDest = cloneMonthState(currentDest);
    nextDest.rows.set(id, row);
    nextDest.tombstones.delete(id);

    if (oldMonth === newMonth) {
      await this.persistMonth(newMonth, nextDest, now);
      this.recordMonthIndex.set(id, newMonth);
      return fromPayload(row.payload, row.updatedAt);
    }

    // Upload destination month first so an interrupted move never drops the record from Drive.
    await this.persistMonth(newMonth, nextDest, now);
    this.recordMonthIndex.set(id, newMonth);

    if (currentSrc.rows.has(id)) {
      const nextSrc = cloneMonthState(currentSrc);
      nextSrc.rows.delete(id);
      await this.persistMonth(oldMonth, nextSrc, now);
    }

    return fromPayload(row.payload, row.updatedAt);
  }

  async remove(record: ThoughtRecord): Promise<void> {
    const now = this.now();
    const dateTime = record.dateTime instanceof Date ? record.dateTime : new Date(record.dateTime);
    const month = this.recordMonthIndex.get(record.id) ?? monthKeyOf(dateTime);

    const currentState = await this.ensureMonthLoaded(month);
    const existingUpdatedAt =
      currentState.rows.get(record.id)?.updatedAt ?? currentState.tombstones.get(record.id);
    const deletedAt =
      existingUpdatedAt !== undefined ? Math.max(now, existingUpdatedAt + 1) : now;
    const nextState = cloneMonthState(currentState);
    nextState.rows.delete(record.id);
    nextState.tombstones.set(record.id, deletedAt);

    await this.persistMonth(month, nextState, now);
    this.recordMonthIndex.delete(record.id);
  }

  private collectAllFiles(): ParsedRemoteFile[] {
    const files: ParsedRemoteFile[] = [];
    for (const [month, state] of this.monthCache) {
      files.push(monthStateToParsed(month, state));
    }
    for (const legacy of this.legacyCache.values()) {
      files.push(legacy);
    }
    return files;
  }

  async exportAll(): Promise<ThoughtRecord[]> {
    const years = await this.listYears();
    for (const year of years) {
      await this.loadYear(year);
    }
    const { live } = mergeView(this.collectAllFiles());
    return live.map((row) => fromPayload(row.payload, row.updatedAt));
  }

  async importAll(
    records: ThoughtRecord[]
  ): Promise<{ imported: number; skipped: number }> {
    const now = this.now();
    const years = await this.listYears();
    for (const year of years) {
      await this.loadYear(year);
    }

    const { live, tombstones } = mergeView(this.collectAllFiles());
    const existingIds = new Set<string>([
      ...live.map((row) => row.id),
      ...tombstones.map((tombstone) => tombstone.id),
    ]);
    const pendingByMonth = new Map<string, RecordRow[]>();
    let imported = 0;
    let skipped = 0;

    for (const raw of records) {
      if (
        !raw ||
        typeof raw !== 'object' ||
        typeof raw.id !== 'string' ||
        !raw.id ||
        typeof raw.situation !== 'string' ||
        !raw.situation ||
        (typeof raw.dateTime !== 'string' &&
          typeof raw.dateTime !== 'number' &&
          !(raw.dateTime instanceof Date))
      ) {
        skipped++;
        continue;
      }
      const dateTime = new Date(raw.dateTime);
      if (Number.isNaN(dateTime.getTime()) || dateTime.getTime() > now) {
        skipped++;
        continue;
      }
      if (existingIds.has(raw.id)) {
        skipped++;
        continue;
      }

      const selections = getRecordEmotionSelections(raw);
      const primarySelection = selections[0];
      const prepared = prepareRecord(
        {
          dateTime,
          situation: raw.situation,
          automaticThoughts: typeof raw.automaticThoughts === 'string' ? raw.automaticThoughts : '',
          emotionIntensity: raw.emotionIntensity,
          emotionSelections: selections,
          emotionIntensities: raw.emotionIntensities,
          coreEmotion: primarySelection?.coreEmotion,
          secondaryEmotion: primarySelection?.secondaryEmotion,
          tertiaryEmotion: primarySelection?.tertiaryEmotion,
        },
        { id: raw.id }
      );

      const month = monthKeyOf(prepared.dateTime);
      const row = toRecordRow(prepared, now, month);
      existingIds.add(row.id);

      const bucket = pendingByMonth.get(month);
      if (bucket) {
        bucket.push(row);
      } else {
        pendingByMonth.set(month, [row]);
      }
      imported++;
    }

    for (const [month, rows] of pendingByMonth) {
      const currentState = await this.ensureMonthLoaded(month);
      const nextState = cloneMonthState(currentState);
      for (const row of rows) {
        nextState.rows.set(row.id, row);
        nextState.tombstones.delete(row.id);
      }
      await this.persistMonth(month, nextState, now);
      for (const row of rows) {
        this.recordMonthIndex.set(row.id, month);
      }
    }

    return { imported, skipped };
  }
}
