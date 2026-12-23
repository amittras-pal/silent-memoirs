import { Alert, Button, Center, Group, Loader, Progress, Stack, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import type { BootstrapProgress } from '../sync/types';

export interface EnrollmentProgressProps {
  progress: BootstrapProgress | null;
  failed: boolean;
  errorMessage?: string | null;
  onRetry: () => void;
  onCancel: () => void;
}

export function EnrollmentProgress({
  progress,
  failed,
  errorMessage,
  onRetry,
  onCancel,
}: EnrollmentProgressProps) {
  if (failed) {
    return (
      <Center style={{ flex: 1 }} p="md">
        <Alert
          color="red"
          icon={<IconAlertTriangle size={18} />}
          title="Setup incomplete"
          maw={480}
        >
          <Stack gap="sm">
            <Text size="sm">
              Couldn&apos;t finish setting up EmotionBook on this device. Your data on Google Drive is unchanged.
            </Text>
            {errorMessage ? (
              <Text size="xs" c="dimmed">
                {errorMessage}
              </Text>
            ) : null}
            <Group gap="xs">
              <Button size="xs" onClick={onRetry}>
                Try again
              </Button>
              <Button size="xs" variant="default" onClick={onCancel}>
                Cancel
              </Button>
            </Group>
          </Stack>
        </Alert>
      </Center>
    );
  }

  const done = progress?.done ?? 0;
  const total = progress?.total ?? 0;
  const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

  return (
    <Center style={{ flex: 1 }} p="md">
      <Stack gap="md" align="center" maw={420} w="100%">
        <Loader size="lg" variant="dots" />
        <Text size="sm" ta="center">
          Preparing EmotionBook on this device… {done}/{total} files
        </Text>
        <Progress value={total > 0 ? percent : 100} animated={total === 0} w="100%" size="sm" radius="xl" />
      </Stack>
    </Center>
  );
}
