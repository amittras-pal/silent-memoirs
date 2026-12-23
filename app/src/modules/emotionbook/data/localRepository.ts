import { getRecordEmotionSelections, type ThoughtRecord } from '../types';
import { dbClient, type EmotionBookDbClient } from '../local/dbClient';
import { monthKeyOf } from './monthKey';
import {
  fromPayload,
  prepareRecord,
  toRecordRow,
  type RecordRow,
  type ThoughtRecordInput,
} from './prepareRecord';
import type { EmotionBookRepository, RepositoryMode } from './repository';

export interface LocalEmotionBookRepositoryOptions {
  client?: EmotionBookDbClient;
  now?: () => number;
  onMutated?: (at: number) => void;
}

export class LocalEmotionBookRepository implements EmotionBookRepository {
  readonly mode: RepositoryMode = 'local';
  private readonly client: EmotionBookDbClient;
  private readonly now: () => number;
  private readonly onMutated?: (at: number) => void;

  constructor(options: LocalEmotionBookRepositoryOptions = {}) {
    this.client = options.client ?? dbClient;
    this.now = options.now ?? (() => Date.now());
    this.onMutated = options.onMutated;
  }

  async listYears(): Promise<string[]> {
    const years = await this.client.call({ kind: 'listYears' });
    return years.map(String);
  }

  async loadYear(year: string): Promise<ThoughtRecord[]> {
    const numericYear = Number.parseInt(year, 10);
    if (!Number.isFinite(numericYear)) return [];
    const items = await this.client.call({ kind: 'loadYear', year: numericYear });
    return items.map((item) => fromPayload(item.payload, item.updatedAt));
  }

  async create(input: ThoughtRecordInput): Promise<ThoughtRecord> {
    const now = this.now();
    const prepared = prepareRecord(input);
    if (prepared.dateTime.getTime() > now) {
      throw new RangeError('Thought record date cannot be in the future.');
    }
    const row = toRecordRow(prepared, now, monthKeyOf(prepared.dateTime));
    await this.client.call({ kind: 'putRecord', row, now });
    this.onMutated?.(now);
    return { ...prepared, updatedAt: new Date(now).toISOString() };
  }

  async update(id: string, input: ThoughtRecordInput): Promise<ThoughtRecord> {
    const now = this.now();
    const prepared = prepareRecord(input, { id });
    if (prepared.dateTime.getTime() > now) {
      throw new RangeError('Thought record date cannot be in the future.');
    }
    const row = toRecordRow(prepared, now, monthKeyOf(prepared.dateTime));
    await this.client.call({ kind: 'putRecord', row, now });
    this.onMutated?.(now);
    return { ...prepared, updatedAt: new Date(now).toISOString() };
  }

  async remove(record: ThoughtRecord): Promise<void> {
    const now = this.now();
    const result = await this.client.call({
      kind: 'deleteRecord',
      id: record.id,
      deletedAt: now,
      now,
    });
    if (result.deleted) {
      this.onMutated?.(now);
    }
  }

  async exportAll(): Promise<ThoughtRecord[]> {
    const items = await this.client.call({ kind: 'loadAll' });
    return items.map((item) => fromPayload(item.payload, item.updatedAt));
  }

  async importAll(records: ThoughtRecord[]): Promise<{ imported: number; skipped: number }> {
    const now = this.now();
    const rows: RecordRow[] = [];
    let invalidSkipped = 0;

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
        invalidSkipped++;
        continue;
      }
      const dateTime = new Date(raw.dateTime);
      if (Number.isNaN(dateTime.getTime()) || dateTime.getTime() > now) {
        invalidSkipped++;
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

      rows.push(toRecordRow(prepared, now, monthKeyOf(prepared.dateTime)));
    }

    if (rows.length === 0) {
      return { imported: 0, skipped: invalidSkipped };
    }

    const result = await this.client.call({ kind: 'importRows', rows, now });
    if (result.imported > 0) {
      this.onMutated?.(now);
    }
    return { imported: result.imported, skipped: invalidSkipped + result.skipped };
  }
}
