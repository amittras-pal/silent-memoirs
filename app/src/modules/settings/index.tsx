import {
  Button,
  Card,
  Group,
  Select,
  Stack,
  Text,
  Title,
} from '@mantine/core';
import { useState } from 'react';

import { useAppContext } from '../../contexts/AppContext';
import {
  DEFAULT_UNLOCK_ROUTE_OPTIONS,
  resolveDefaultUnlockRoute,
} from '../../lib/defaultUnlockRoute';
import { EmotionBookDeviceCard } from '../emotionbook/settings/EmotionBookDeviceCard';

export default function SettingsModule() {
  const {
    syncEngine,
    triggerManifestRepair,
    defaultUnlockRoute,
    setDefaultUnlockRoute,
  } = useAppContext();

  const [rebuilding, setRebuilding] = useState(false);

  const handleRebuildManifest = async () => {
    if (!syncEngine || rebuilding) return;
    setRebuilding(true);
    try {
      await triggerManifestRepair();
    } finally {
      setRebuilding(false);
    }
  };

  return (
    <Stack p="lg" gap="md">
      <Title order={2}>Vault Settings</Title>

      <Card withBorder>
        <Stack gap="xs">
          <Title order={4}>Default View on Unlock</Title>
          <Text size="sm" c="dimmed">
            Choose which view opens automatically when you unlock your vault on this device. This setting is stored per device and does not sync to your account.
          </Text>
          <Group>
            <Select
              aria-label="Default view on unlock"
              data={DEFAULT_UNLOCK_ROUTE_OPTIONS}
              value={defaultUnlockRoute}
              onChange={(value) => {
                if (value) {
                  setDefaultUnlockRoute(resolveDefaultUnlockRoute(value));
                }
              }}
              allowDeselect={false}
              w={{ base: '100%', xs: 240 }}
            />
          </Group>
        </Stack>
      </Card>

      <Card withBorder>
        <Stack gap="xs">
          <Title order={4}>Rebuild Manifest</Title>
          <Text size="sm" c="dimmed">
            If your entries list appears incomplete or out of sync, you can rebuild the manifest by scanning all entries in your vault. This will discard the current manifest and re-read every entry from Drive.
          </Text>
          <Text size="sm" c="dimmed">
            This operation may take a while depending on the number of entries in your vault.
          </Text>
          <Group>
            <Button
              onClick={handleRebuildManifest}
              loading={rebuilding}
              disabled={!syncEngine}
            >
              Rebuild Manifest
            </Button>
          </Group>
        </Stack>
      </Card>

      <EmotionBookDeviceCard />
    </Stack>
  );
}
