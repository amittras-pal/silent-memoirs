import { ActionIcon, Indicator, Loader, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconCloudCheck,
  IconCloudExclamation,
  IconCloudUpload,
} from '@tabler/icons-react';
import { useCallback } from 'react';
import { SESSION_REFRESH_TARGET_MS, useSessionManager } from '../../../components/SessionManager';
import { useAppContext } from '../../../contexts/AppContext';
import { UnauthorizedError } from '../../../lib/storage';
import { syncEmotionBookNow } from '../local/syncEntry';
import {
  formatRelativeTime,
  formatSinceDate,
  getSafeSyncErrorMessage,
  isLockedByOtherTabError,
  SESSION_EXPIRED_MESSAGE,
} from './format';
import { useEmotionBookSyncStatus } from './useEmotionBookSyncStatus';

export function EmotionBookSyncIndicator() {
  const { storage, vaultManager, userProfile, devicePartitionId, handleAuthFailure } =
    useAppContext();
  const { triggerRefresh } = useSessionManager();
  const status = useEmotionBookSyncStatus(devicePartitionId);
  const userSub = userProfile?.sub ?? null;

  const handleSync = useCallback(async () => {
    if (!storage || !vaultManager?.identity || !userSub || !devicePartitionId) {
      return;
    }
    if (status.syncing) return;

    const ensureFreshToken = async () => {
      const raw =
        typeof localStorage !== 'undefined' ? localStorage.getItem('token_issued_at') : null;
      const issuedAt = raw ? Number.parseInt(raw, 10) : Number.NaN;
      if (!Number.isFinite(issuedAt) || Date.now() - issuedAt >= SESSION_REFRESH_TARGET_MS) {
        const token = await triggerRefresh(true);
        storage.updateToken(token);
      }
    };

    try {
      const report = await syncEmotionBookNow({
        storage,
        identity: vaultManager.identity,
        pid: devicePartitionId,
        userSub,
        ensureFreshToken,
        reason: 'manual',
      });
      notifications.show({
        title: 'EmotionBook synced',
        message: `Backed up ${report.uploaded.length} month(s) to Google Drive.`,
        color: 'green',
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        notifications.show({
          title: 'Session expired',
          message: SESSION_EXPIRED_MESSAGE,
          color: 'red',
        });
        handleAuthFailure(err);
        return;
      }
      if (isLockedByOtherTabError(err)) {
        notifications.show({
          title: 'EmotionBook is open elsewhere',
          message:
            'EmotionBook is open in another tab. It can only be used in one tab at a time.',
          color: 'yellow',
        });
        return;
      }
      notifications.show({
        title: 'Sync failed',
        message: getSafeSyncErrorMessage(err, 'EmotionBook sync failed.'),
        color: 'red',
      });
    }
  }, [
    storage,
    vaultManager,
    userSub,
    devicePartitionId,
    status.syncing,
    triggerRefresh,
    handleAuthFailure,
  ]);

  if (!devicePartitionId || !status.enrolled) {
    return null;
  }

  let tooltipLabel: string;
  if (status.syncing) {
    tooltipLabel = 'Syncing with Google Drive…';
  } else if (status.lastError) {
    tooltipLabel = 'Last sync failed · Retry';
  } else if (status.unsyncedSince !== null) {
    tooltipLabel = `EmotionBook: changes not backed up since ${formatSinceDate(status.unsyncedSince)}`;
  } else if (status.unsyncedCount !== null && status.unsyncedCount > 0) {
    tooltipLabel = `EmotionBook: ${status.unsyncedCount} changes not backed up yet`;
  } else if (status.lastSyncAt !== null) {
    tooltipLabel = `EmotionBook backed up ${formatRelativeTime(status.lastSyncAt)}`;
  } else {
    tooltipLabel = 'EmotionBook backed up to Drive';
  }

  let color = 'teal';
  let Icon = IconCloudCheck;
  if (status.lastError || status.level === 'critical') {
    color = 'red';
    Icon = IconCloudExclamation;
  } else if (status.level === 'warning') {
    color = 'orange';
    Icon = IconCloudUpload;
  } else if (status.level === 'info') {
    color = 'blue';
    Icon = IconCloudUpload;
  }

  const showDot = !status.syncing && (status.level === 'info' || status.level === 'warning' || status.level === 'critical' || Boolean(status.lastError));

  return (
    <Tooltip label={tooltipLabel} withArrow withinPortal>
      <Indicator
        size={7}
        offset={4}
        color={color}
        disabled={!showDot}
        processing={status.level === 'critical' || Boolean(status.lastError)}
      >
        <ActionIcon
          variant="subtle"
          color={color}
          size="lg"
          radius="md"
          aria-label={tooltipLabel}
          onClick={() => void handleSync()}
        >
          {status.syncing ? <Loader size={16} color={color} /> : <Icon size={20} stroke={1.7} />}
        </ActionIcon>
      </Indicator>
    </Tooltip>
  );
}
