import { Alert, Button, Group, Modal, Stack, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';

export interface RemoveLocalStoreModalProps {
  opened: boolean;
  onClose: () => void;
  onConfirm: () => void;
  unsyncedCount: number | null;
  unsyncedSince: number | null;
  removing?: boolean;
  error?: string | null;
}

export function RemoveLocalStoreModal({
  opened,
  onClose,
  onConfirm,
  unsyncedCount,
  unsyncedSince,
  removing = false,
  error = null,
}: RemoveLocalStoreModalProps) {
  const hasUnsynced = unsyncedSince !== null || (unsyncedCount !== null && unsyncedCount > 0);
  const unsyncedText =
    unsyncedCount !== null
      ? `${unsyncedCount} changes that aren't on Google Drive will be lost permanently.`
      : `Changes that aren't on Google Drive will be lost permanently.`;

  return (
    <Modal
      opened={opened}
      onClose={removing ? () => {} : onClose}
      title="Remove EmotionBook from this device?"
      centered
      closeOnClickOutside={!removing}
      closeOnEscape={!removing}
      withCloseButton={!removing}
    >
      <Stack gap="md">
        <Text size="sm">
          This deletes the encrypted EmotionBook copy on this device. Data already on Google Drive is not affected.
        </Text>

        {hasUnsynced ? (
          <Alert color="red" icon={<IconAlertTriangle size={16} />}>
            <Text size="sm">{unsyncedText}</Text>
          </Alert>
        ) : null}

        {error ? (
          <Alert color="yellow">
            <Text size="sm">{error}</Text>
          </Alert>
        ) : null}

        <Group justify="flex-end" gap="xs">
          <Button variant="default" onClick={onClose} disabled={removing}>
            Cancel
          </Button>
          <Button color="red" loading={removing} onClick={onConfirm}>
            Remove from this device
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
