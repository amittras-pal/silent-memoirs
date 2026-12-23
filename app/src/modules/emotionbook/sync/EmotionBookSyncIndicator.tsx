import { ActionIcon, Indicator, Loader, Tooltip } from '@mantine/core';
import {
  IconCloudCheck,
  IconCloudExclamation,
  IconCloudUpload,
} from '@tabler/icons-react';
import { useAppContext } from '../../../contexts/AppContext';
import { formatRelativeTime, formatSinceDate } from './format';
import { useEmotionBookManualSync } from './useEmotionBookManualSync';
import { useEmotionBookSyncStatus } from './useEmotionBookSyncStatus';

export function EmotionBookSyncIndicator() {
  const { devicePartitionId } = useAppContext();
  const status = useEmotionBookSyncStatus(devicePartitionId);
  const handleSync = useEmotionBookManualSync({ syncing: status.syncing });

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
    tooltipLabel = `EmotionBook backed up ${formatRelativeTime(status.lastSyncAt, status.now)}`;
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
          aria-busy={status.syncing}
          onClick={() => void handleSync()}
        >
          {status.syncing ? <Loader size={16} color={color} /> : <Icon size={20} stroke={1.7} />}
        </ActionIcon>
      </Indicator>
    </Tooltip>
  );
}
