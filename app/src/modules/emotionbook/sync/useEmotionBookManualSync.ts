import { notifications } from '@mantine/notifications';
import { useCallback } from 'react';
import { useSessionManager } from '../../../components/SessionManager';
import { useAppContext } from '../../../contexts/AppContext';
import { ensureFreshGoogleToken } from '../../../lib/sessionToken';
import { UnauthorizedError } from '../../../lib/storage';
import { syncEmotionBookNow } from '../local/syncEntry';
import {
  getSafeSyncErrorMessage,
  isLockedByOtherTabError,
  SESSION_EXPIRED_MESSAGE,
} from './format';

export interface UseEmotionBookManualSyncOptions {
  syncing?: boolean;
  onSuccess?: () => void | Promise<void>;
}

export function useEmotionBookManualSync(options: UseEmotionBookManualSyncOptions = {}) {
  const { storage, vaultManager, userProfile, devicePartitionId, handleAuthFailure } =
    useAppContext();
  const { triggerRefresh } = useSessionManager();
  const userSub = userProfile?.sub ?? null;
  const { syncing = false, onSuccess } = options;

  return useCallback(async () => {
    if (!storage || !vaultManager?.identity || !userSub || !devicePartitionId) {
      return;
    }
    if (syncing) return;

    const ensureFreshToken = () => ensureFreshGoogleToken(storage, triggerRefresh);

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
      await onSuccess?.();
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
  }, [storage, vaultManager, userSub, devicePartitionId, syncing, triggerRefresh, handleAuthFailure, onSuccess]);
}
