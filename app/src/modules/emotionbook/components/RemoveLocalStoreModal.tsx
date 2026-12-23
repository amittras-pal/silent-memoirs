import { Alert, Button, Group, Modal, Stack, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import { formatPendingUnsyncedRemoval, formatSinceDate } from '../sync/format';

export interface RemoveLocalStoreModalProps {
  opened: boolean;
  onClose: () => void;
  onConfirm: () => void;
  unsyncedCount: number | null;
  unsyncedSince: number | null;
  removing?: boolean;
  error?: string | null;
  errorColor?: 'yellow' | 'red';
  mode?: 'remove' | 'reset';
}

export function RemoveLocalStoreModal({
  opened,
  onClose,
  onConfirm,
  unsyncedCount,
  unsyncedSince,
  removing = false,
  error = null,
  errorColor = 'red',
  mode = 'remove',
}: RemoveLocalStoreModalProps) {
  const isReset = mode === 'reset';
  const hasUnsynced = unsyncedSince !== null || (unsyncedCount !== null && unsyncedCount > 0);
  const unsyncedText = isReset
    ? unsyncedSince !== null
      ? `Any unsynced local changes on this device (since ${formatSinceDate(unsyncedSince)}) cannot be recovered and will be lost permanently.`
      : 'Any unsynced local changes on this device cannot be recovered and will be lost permanently.'
    : formatPendingUnsyncedRemoval(unsyncedCount);

  return (
    <Modal
      opened={opened}
      onClose={removing ? () => {} : onClose}
      title={
        isReset
          ? 'Remove corrupted copy and set up again?'
          : 'Remove EmotionBook from this device?'
      }
      centered
      closeOnClickOutside={!removing}
      closeOnEscape={!removing}
      withCloseButton={!removing}
    >
      <Stack gap="md">
        <Text size="sm">
          {isReset
            ? 'This deletes the unreadable EmotionBook copy on this device and sets up a fresh copy from Google Drive. Data already on Google Drive is not affected.'
            : 'This deletes the encrypted EmotionBook copy on this device. Data already on Google Drive is not affected.'}
        </Text>

        {isReset || hasUnsynced ? (
          <Alert color="red" icon={<IconAlertTriangle size={16} />}>
            <Text size="sm">{unsyncedText}</Text>
          </Alert>
        ) : null}

        {error ? (
          <Alert color={errorColor}>
            <Text size="sm">{error}</Text>
          </Alert>
        ) : null}

        <Group justify="flex-end" gap="xs">
          <Button variant="default" onClick={onClose} disabled={removing}>
            Cancel
          </Button>
          <Button color="red" loading={removing} onClick={onConfirm}>
            {isReset ? 'Remove and set up again' : 'Remove from this device'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
