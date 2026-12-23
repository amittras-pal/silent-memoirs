import type { RemoteFileKind, RemoteTombstone } from '../data/codec';
import type { RecordRow } from '../data/prepareRecord';

export type DbErrorCode =
  | 'UNSUPPORTED'
  | 'LOCKED_BY_OTHER_TAB'
  | 'VFS_INIT_FAILED'
  | 'CIPHER_MISSING'
  | 'WRONG_KEY'
  | 'QUOTA'
  | 'NOT_OPEN'
  | 'STORE_CORRUPT'
  | 'DATA_CLEARED'
  | 'INTERNAL';

export type KvKey = 'next_seq' | 'last_sync_at' | 'last_sync_error' | 'bootstrap_state';

export interface DbFileRef {
  name: string;
  id: string;
  md5: string | null;
  kind: RemoteFileKind;
  partitionKey: string;
}

export interface StartResult {
  salt: Uint8Array;
  created: boolean;
}

export interface OpenResult {
  schemaVersion: number;
}

export interface StoredRecordItem {
  payload: string;
  updatedAt: number;
}

export interface PutRecordResult {
  changeSeq: number;
}

export interface DeleteRecordResult {
  changeSeq: number;
  deleted: boolean;
}

export interface ImportRowsResult {
  imported: number;
  skipped: number;
}

export interface MergeRemoteResult {
  inserted: number;
  replaced: number;
  kept: number;
  tombstoned: number;
  tombstonesApplied: number;
}

export interface DriveFileRow {
  name: string;
  kind: RemoteFileKind;
  partitionKey: string;
  fileId: string | null;
  md5: string | null;
  syncedSeq: number;
  state: 'active' | 'trashed';
}

export interface DirtyMonthRow {
  monthKey: string;
  reason: 'local' | 'migration';
  priority: number;
  since: number;
  dirtySeq: number;
}

export interface ExportMonthResult {
  snapshotSeq: number;
  fileId: string | null;
  records: StoredRecordItem[];
  tombstones: RemoteTombstone[];
}

export interface SyncSummaryResult {
  unsyncedCount: number;
  unsyncedSince: number | null;
  lastSyncAt: number | null;
  lastError: string | null;
  bootstrapState: 'pending' | 'complete';
}

export type DbRequest =
  | { kind: 'start'; pid: string; accountHash: string; appVersion: string }
  | { kind: 'open'; key: ArrayBuffer }
  | { kind: 'listYears' }
  | { kind: 'loadYear'; year: number }
  | { kind: 'loadAll' }
  | { kind: 'putRecord'; row: RecordRow; now?: number }
  | { kind: 'deleteRecord'; id: string; deletedAt: number; now?: number }
  | { kind: 'importRows'; rows: RecordRow[]; now?: number }
  | {
      kind: 'mergeRemote';
      file: DbFileRef;
      rows: RecordRow[];
      tombstones: RemoteTombstone[];
      now?: number;
    }
  | { kind: 'getDriveFiles' }
  | { kind: 'getDirtyMonths' }
  | { kind: 'exportMonth'; month: string; tombstoneCutoff: number }
  | { kind: 'markMonthSynced'; month: string; fileId: string; md5: string | null; snapshotSeq: number }
  | { kind: 'clearDirty'; month: string; snapshotSeq: number }
  | { kind: 'forgetDriveFile'; name: string }
  | { kind: 'markLegacyTrashed'; name: string }
  | { kind: 'getRecordMonths'; ids: string[] }
  | { kind: 'getSyncSummary' }
  | { kind: 'setKv'; key: KvKey; value: string }
  | { kind: 'close' }
  | { kind: 'wipe' };

export interface DbResultMap {
  start: StartResult;
  open: OpenResult;
  listYears: number[];
  loadYear: StoredRecordItem[];
  loadAll: StoredRecordItem[];
  putRecord: PutRecordResult;
  deleteRecord: DeleteRecordResult;
  importRows: ImportRowsResult;
  mergeRemote: MergeRemoteResult;
  getDriveFiles: DriveFileRow[];
  getDirtyMonths: DirtyMonthRow[];
  exportMonth: ExportMonthResult;
  markMonthSynced: void;
  clearDirty: void;
  forgetDriveFile: void;
  markLegacyTrashed: void;
  getRecordMonths: string[];
  getSyncSummary: SyncSummaryResult;
  setKv: void;
  close: void;
  wipe: void;
}

export interface DbRequestMessage {
  id: number;
  request: DbRequest;
}

export interface DbErrorPayload {
  code: DbErrorCode;
  message: string;
}

export type DbResponseMessage =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: DbErrorPayload };
