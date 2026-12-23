import type { ThoughtRecord } from '../types';
import type { ThoughtRecordInput } from './prepareRecord';

export type RepositoryMode = 'drive' | 'local';

export interface EmotionBookRepository {
  readonly mode: RepositoryMode;
  listYears(): Promise<string[]>;
  loadYear(year: string): Promise<ThoughtRecord[]>;
  create(input: ThoughtRecordInput): Promise<ThoughtRecord>;
  update(id: string, input: ThoughtRecordInput): Promise<ThoughtRecord>;
  remove(record: ThoughtRecord): Promise<void>;
  exportAll(): Promise<ThoughtRecord[]>;
  importAll(records: ThoughtRecord[]): Promise<{ imported: number; skipped: number }>;
}
