import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';

dayjs.extend(relativeTime);

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function formatRelativeTime(timestamp: number, now: number = Date.now()): string {
  return dayjs(timestamp).from(dayjs(now));
}

export function formatSinceDate(timestamp: number): string {
  return dayjs(timestamp).format('MMM D, YYYY');
}

export function daysSince(timestamp: number, now: number = Date.now()): number {
  return Math.max(1, Math.floor((now - timestamp) / MS_PER_DAY));
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return 'Unknown';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function isLockedByOtherTabError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    err.code === 'LOCKED_BY_OTHER_TAB'
  );
}

export function getSafeSyncErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return fallback;
}
