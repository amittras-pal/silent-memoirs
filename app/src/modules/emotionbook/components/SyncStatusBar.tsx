import { Button, Group, Text } from '@mantine/core';
import {
  IconCloudCheck,
  IconCloudExclamation,
  IconCloudUpload,
  IconRefresh,
} from '@tabler/icons-react';
import { formatRelativeTime } from '../sync/format';
import type { EmotionBookSyncStatus } from '../sync/useEmotionBookSyncStatus';

export interface SyncStatusBarProps {
  status: EmotionBookSyncStatus;
  onSync: () => void;
}

export function SyncStatusBar({ status, onSync }: SyncStatusBarProps) {
  let text: string;
  let color: string = 'dimmed';
  let Icon = IconCloudCheck;

  if (status.syncing) {
    text = 'Syncing with Google Drive…';
    color = 'blue';
    Icon = IconCloudUpload;
  } else if (status.lastError) {
    text = 'Last sync failed · Retry';
    color = 'red';
    Icon = IconCloudExclamation;
  } else if (status.level === 'none') {
    text =
      status.lastSyncAt !== null
        ? `Backed up to Drive · ${formatRelativeTime(status.lastSyncAt)}`
        : 'Backed up to Drive';
    color = 'teal';
    Icon = IconCloudCheck;
  } else {
    text =
      status.unsyncedCount !== null
        ? status.unsyncedCount === 1
          ? '1 change not backed up yet'
          : `${status.unsyncedCount} changes not backed up yet`
        : 'Changes not backed up yet';
    color = status.level === 'critical' ? 'red' : status.level === 'warning' ? 'orange' : 'blue';
    Icon = status.level === 'critical' ? IconCloudExclamation : IconCloudUpload;
  }

  return (
    <Group gap="xs" wrap="nowrap">
      <Group gap={6} wrap="nowrap">
        <Icon size={16} stroke={1.7} color={`var(--mantine-color-${color}-6)`} />
        <Text size="xs" c={color}>
          {text}
        </Text>
      </Group>
      <Button
        size="xs"
        variant={status.lastError || status.level === 'critical' || status.level === 'warning' ? 'light' : 'subtle'}
        color={status.lastError || status.level === 'critical' ? 'red' : status.level === 'warning' ? 'orange' : undefined}
        leftSection={<IconRefresh size={14} />}
        loading={status.syncing}
        onClick={onSync}
      >
        {status.lastError ? 'Retry' : 'Sync now'}
      </Button>
    </Group>
  );
}
