export type SyncPhase = 'list' | 'pull' | 'push' | 'migrate';

export interface SyncProgress {
  phase: SyncPhase;
  done: number;
  total: number;
}

export interface SyncReport {
  pulled: string[];
  uploaded: string[];
  trashed: string[];
  remoteWins: number;
  durationMs: number;
}

export type SyncReason = 'manual' | 'logout' | 'app-open';

export interface BootstrapProgress {
  done: number;
  total: number;
}

export interface BootstrapResult {
  pulledFiles: string[];
  skippedFiles: number;
  totalFiles: number;
  invalidCount: number;
}
