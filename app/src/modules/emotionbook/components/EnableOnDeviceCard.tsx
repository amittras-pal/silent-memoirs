import { Button, Card, Group, Stack, Text, Title } from '@mantine/core';
import { IconDeviceDesktop } from '@tabler/icons-react';

export interface EnableOnDeviceCardProps {
  onEnable: () => void;
  onDismiss: () => void;
  loading?: boolean;
}

export function EnableOnDeviceCard({
  onEnable,
  onDismiss,
  loading = false,
}: EnableOnDeviceCardProps) {
  return (
    <Card withBorder radius="md" p="md">
      <Stack gap="xs">
        <Group gap="xs" wrap="nowrap">
          <IconDeviceDesktop size={18} stroke={1.7} />
          <Title order={5}>Keep EmotionBook on this device</Title>
        </Group>
        <Text size="sm">
          Save and browse instantly from an encrypted copy on this device. Changes go to Google Drive when you sync.
        </Text>
        <Text size="xs" c="dimmed">
          Only enable this on a device you trust. You can remove it any time.
        </Text>
        <Group gap="xs" mt={4}>
          <Button size="xs" onClick={onEnable} loading={loading}>
            Enable on this device
          </Button>
          <Button size="xs" variant="subtle" color="gray" onClick={onDismiss} disabled={loading}>
            Not now
          </Button>
        </Group>
      </Stack>
    </Card>
  );
}
