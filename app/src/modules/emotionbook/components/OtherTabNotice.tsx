import { Alert, Button, Center, Group, Stack, Text } from '@mantine/core';
import { IconBrowser } from '@tabler/icons-react';

export interface OtherTabNoticeProps {
  movedAway: boolean;
  onTakeOver: () => void;
  loading?: boolean;
}

export function OtherTabNotice({
  movedAway,
  onTakeOver,
  loading = false,
}: OtherTabNoticeProps) {
  return (
    <Center style={{ flex: 1 }} p="md">
      <Alert
        color="yellow"
        icon={<IconBrowser size={18} />}
        title="EmotionBook is open elsewhere"
        maw={460}
      >
        <Stack gap="sm">
          <Text size="sm">
            {movedAway
              ? 'EmotionBook moved to another tab.'
              : 'EmotionBook is open in another tab. It can only be used in one tab at a time.'}
          </Text>
          <Group>
            <Button size="xs" loading={loading} onClick={onTakeOver}>
              Use it here
            </Button>
          </Group>
        </Stack>
      </Alert>
    </Center>
  );
}
