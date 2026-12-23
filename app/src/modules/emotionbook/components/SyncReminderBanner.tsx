import { Alert, Button, Group, Text } from '@mantine/core';
import { IconAlertTriangle, IconCloudExclamation } from '@tabler/icons-react';
import { useState } from 'react';
import { daysSince, formatPendingUnsyncedBanner, formatSinceDate } from '../sync/format';
import type { EmotionBookSyncStatus } from '../sync/useEmotionBookSyncStatus';

export interface SyncReminderBannerProps {
  status: EmotionBookSyncStatus;
  onSync: () => void;
}

export function SyncReminderBanner({ status, onSync }: SyncReminderBannerProps) {
  const [dismissedForSince, setDismissedForSince] = useState<number | null>(null);

  if (status.level === 'none' || status.level === 'info') {
    return null;
  }

  if (status.level === 'critical') {
    const days = status.unsyncedSince !== null ? daysSince(status.unsyncedSince, status.now) : 7;
    return (
      <Alert
        color="red"
        icon={<IconCloudExclamation size={18} />}
        withCloseButton={false}
      >
        <Group justify="space-between" align="center" gap="sm" wrap="wrap">
          <Text size="sm">
            EmotionBook hasn&apos;t been backed up for {days} days. If this device or its browser data is lost, these changes are lost too.
          </Text>
          <Button size="xs" color="red" loading={status.syncing} onClick={onSync}>
            Sync now
          </Button>
        </Group>
      </Alert>
    );
  }

  const warningKey = status.unsyncedSince ?? -1;
  if (dismissedForSince === warningKey) {
    return null;
  }

  const sinceLabel =
    status.unsyncedSince !== null ? ` (since ${formatSinceDate(status.unsyncedSince)})` : '';
  const message = formatPendingUnsyncedBanner(status.unsyncedCount, sinceLabel);

  return (
    <Alert
      color="orange"
      icon={<IconAlertTriangle size={18} />}
      withCloseButton
      onClose={() => setDismissedForSince(warningKey)}
    >
      <Group justify="space-between" align="center" gap="sm" wrap="wrap">
        <Text size="sm">{message}</Text>
        <Button size="xs" color="orange" variant="light" loading={status.syncing} onClick={onSync}>
          Sync now
        </Button>
      </Group>
    </Alert>
  );
}
