export interface LocalMergeState {
  updatedAt: number;
  deletedAt: number | null;
}

export type RecordMergeDecision = 'insert' | 'replace' | 'keep';
export type TombstoneMergeDecision = 'insert-stub' | 'apply' | 'keep';

export function decideRecord(
  local: LocalMergeState | null,
  remoteUpdatedAt: number
): RecordMergeDecision {
  if (local === null) return 'insert';
  return local.updatedAt < remoteUpdatedAt ? 'replace' : 'keep';
}

export function decideTombstone(
  local: LocalMergeState | null,
  deletedAt: number
): TombstoneMergeDecision {
  if (local === null) return 'insert-stub';
  return local.updatedAt < deletedAt ? 'apply' : 'keep';
}
