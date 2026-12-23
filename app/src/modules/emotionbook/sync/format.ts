import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { UnauthorizedError } from '../../../lib/storage';

dayjs.extend(relativeTime);

const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const SESSION_EXPIRED_MESSAGE = 'Google Drive session expired. Please reconnect.';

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
  if (err instanceof UnauthorizedError) {
    return SESSION_EXPIRED_MESSAGE;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return fallback;
}

export function formatPendingUnsyncedStatus(unsyncedCount: number | null): string {
  if (unsyncedCount !== null && unsyncedCount > 0) {
    return unsyncedCount === 1
      ? '1 change not backed up yet'
      : `${unsyncedCount} changes not backed up yet`;
  }
  return "Pending changes aren't backed up yet";
}

export function formatPendingUnsyncedBanner(
  unsyncedCount: number | null,
  sinceLabel: string
): string {
  if (unsyncedCount !== null && unsyncedCount > 0) {
    return unsyncedCount === 1
      ? `1 thought record change exists only on this device${sinceLabel}. Sync now to back it up.`
      : `${unsyncedCount} thought record changes exist only on this device${sinceLabel}. Sync now to back them up.`;
  }
  return `Pending thought record changes exist only on this device${sinceLabel}. Sync now to back them up.`;
}

export function formatPendingUnsyncedRemoval(unsyncedCount: number | null): string {
  if (unsyncedCount !== null && unsyncedCount > 0) {
    return unsyncedCount === 1
      ? `1 change that isn't on Google Drive will be lost permanently.`
      : `${unsyncedCount} changes that aren't on Google Drive will be lost permanently.`;
  }
  return `Pending changes that aren't on Google Drive will be lost permanently.`;
}
