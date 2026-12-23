import { Alert, Button, Center, Group, Stack, Text } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import type { StoreError } from '../store/useEmotionBookStore';
import { formatBytes } from '../sync/format';

export interface StoreErrorNoticeProps {
  error: StoreError | null;
  onRetry: () => void;
  onRequestRemove: () => void;
  onCancel?: () => void;
}

export function StoreErrorNotice({
  error,
  onRetry,
  onRequestRemove,
  onCancel,
}: StoreErrorNoticeProps) {
  const [estimate, setEstimate] = useState<{ usage?: number; quota?: number } | null>(null);
  const code = error?.code ?? 'INTERNAL';

  useEffect(() => {
    if (code !== 'QUOTA') return;
    if (typeof navigator === 'undefined' || typeof navigator.storage?.estimate !== 'function') {
      return;
    }
    let cancelled = false;
    navigator.storage
      .estimate()
      .then((res) => {
        if (!cancelled) {
          setEstimate({ usage: res.usage, quota: res.quota });
        }
      })
      .catch(() => {
        // Ignore estimate errors.
      });
    return () => {
      cancelled = true;
    };
  }, [code]);

  if (code === 'STORE_CORRUPT') {
    return (
      <Center style={{ flex: 1 }} p="md">
        <Alert
          color="red"
          icon={<IconAlertCircle size={18} />}
          title="Local EmotionBook store is corrupted"
          maw={480}
        >
          <Stack gap="sm">
            <Text size="sm">
              The EmotionBook copy on this device is corrupted or incomplete and can&apos;t be opened. Without its encryption metadata, local data on this device can&apos;t be recovered. Your data on Google Drive is unchanged.
            </Text>
            <Group gap="xs">
              <Button size="xs" color="red" onClick={onRequestRemove}>
                Remove and set up again
              </Button>
              {onCancel ? (
                <Button size="xs" variant="default" onClick={onCancel}>
                  Cancel
                </Button>
              ) : null}
            </Group>
          </Stack>
        </Alert>
      </Center>
    );
  }

  if (code === 'WRONG_KEY') {
    return (
      <Center style={{ flex: 1 }} p="md">
        <Alert
          color="red"
          icon={<IconAlertCircle size={18} />}
          title="Couldn't open local EmotionBook store"
          maw={480}
        >
          <Stack gap="sm">
            <Text size="sm">
              The EmotionBook copy on this device can&apos;t be opened with this vault.
            </Text>
            <Group gap="xs">
              <Button size="xs" color="red" onClick={onRequestRemove}>
                Remove from this device
              </Button>
              {onCancel ? (
                <Button size="xs" variant="default" onClick={onCancel}>
                  Cancel
                </Button>
              ) : null}
            </Group>
          </Stack>
        </Alert>
      </Center>
    );
  }

  return (
    <Center style={{ flex: 1 }} p="md">
      <Alert
        color="red"
        icon={<IconAlertCircle size={18} />}
        title="Couldn't open local EmotionBook store"
        maw={480}
      >
        <Stack gap="sm">
          <Text size="sm">
            {error?.message ?? 'An unexpected storage error occurred.'}
            {code ? ` (${code})` : ''}
          </Text>
          {code === 'QUOTA' && estimate ? (
            <Text size="xs" c="dimmed">
              Storage used: {formatBytes(estimate.usage)} of {formatBytes(estimate.quota)}. Free space on your device, then retry.
            </Text>
          ) : null}
          {code === 'CIPHER_MISSING' ? (
            <Text size="xs" c="dimmed">
              This looks like a build issue with the encrypted SQLite assets. Try reloading after checking the app version.
            </Text>
          ) : null}
          <Group gap="xs">
            <Button size="xs" variant="light" onClick={onRetry}>
              Retry
            </Button>
            {code === 'QUOTA' ? (
              <Button size="xs" color="red" variant="subtle" onClick={onRequestRemove}>
                Remove from this device
              </Button>
            ) : null}
          </Group>
        </Stack>
      </Alert>
    </Center>
  );
}
