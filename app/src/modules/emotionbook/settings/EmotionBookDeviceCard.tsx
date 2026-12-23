import {
  Alert,
  Badge,
  Button,
  Card,
  Collapse,
  Group,
  Modal,
  Progress,
  SegmentedControl,
  Stack,
  Switch,
  Text,
  Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertTriangle,
  IconChevronDown,
  IconChevronUp,
  IconRefresh,
  IconTrash,
} from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { SESSION_REFRESH_TARGET_MS, useSessionManager } from '../../../components/SessionManager';
import { useAppContext } from '../../../contexts/AppContext';
import { computeAccountHash } from '../../../lib/devicePartition';
import { UnauthorizedError } from '../../../lib/storage';
import { RemoveLocalStoreModal } from '../components/RemoveLocalStoreModal';
import { DbClientError } from '../local/dbClient';
import { EB_LOCAL_STORE_ENABLED, SQLITE3MC_VERSION } from '../local/engine-pin';
import {
  inspectLocalStore,
  isLocalStoreSupported,
  listStores,
  removeLocalStore,
} from '../local/presence';
import {
  cancelEnrollmentNow,
  enrollLocalStoreNow,
  removeLocalStoreNow,
  syncEmotionBookNow,
} from '../local/syncEntry';
import {
  formatBytes,
  formatRelativeTime,
  getSafeSyncErrorMessage,
  isLockedByOtherTabError,
  SESSION_EXPIRED_MESSAGE,
} from '../sync/format';
import { clearLiveSyncState } from '../sync/liveState';
import { clearPrefs, writePrefs, type ReminderDays } from '../sync/prefs';
import { clearStatusBeacon } from '../sync/statusBeacon';
import type { BootstrapProgress } from '../sync/types';
import { useEmotionBookSyncStatus } from '../sync/useEmotionBookSyncStatus';

interface StorageInfo {
  persisted: boolean | null;
  usage?: number;
  quota?: number;
}

export function EmotionBookDeviceCard() {
  const { storage, vaultManager, userProfile, devicePartitionId, handleAuthFailure } =
    useAppContext();
  const { triggerRefresh } = useSessionManager();
  const status = useEmotionBookSyncStatus(devicePartitionId);
  const supported = isLocalStoreSupported();

  const [storageInfo, setStorageInfo] = useState<StorageInfo>({ persisted: null });
  const [oldStorePids, setOldStorePids] = useState<string[]>([]);
  const [enrolling, setEnrolling] = useState(false);
  const [enrollProgress, setEnrollProgress] = useState<BootstrapProgress | null>(null);
  const [enrollError, setEnrollError] = useState<string | null>(null);
  const [corruptStore, setCorruptStore] = useState(false);
  const [persistDenied, setPersistDenied] = useState(false);
  const [removeModalOpen, setRemoveModalOpen] = useState(false);
  const [removeModalMode, setRemoveModalMode] = useState<'remove' | 'reset'>('remove');
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [oldStoresModalOpen, setOldStoresModalOpen] = useState(false);
  const [removingOldStores, setRemovingOldStores] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const userSub = userProfile?.sub ?? null;

  const refreshDeviceInfo = useCallback(async () => {
    if (typeof navigator !== 'undefined') {
      let persisted: boolean | null = null;
      let usage: number | undefined;
      let quota: number | undefined;

      if (typeof navigator.storage?.persisted === 'function') {
        try {
          persisted = await navigator.storage.persisted();
        } catch {
          persisted = null;
        }
      }
      if (typeof navigator.storage?.estimate === 'function') {
        try {
          const estimate = await navigator.storage.estimate();
          usage = estimate.usage;
          quota = estimate.quota;
        } catch {
          // Ignore estimate failures.
        }
      }
      if (mountedRef.current) {
        setStorageInfo({ persisted, usage, quota });
      }
    }

    if (supported && userSub && devicePartitionId) {
      try {
        const [accountHash, stores, inspection] = await Promise.all([
          computeAccountHash(userSub),
          listStores(),
          inspectLocalStore(devicePartitionId),
        ]);
        if (!mountedRef.current) return;
        const others = stores
          .filter((store) => store.accountHash === accountHash && store.pid !== devicePartitionId)
          .map((store) => store.pid);
        setOldStorePids(others);
        setCorruptStore(inspection.status === 'corrupt');
      } catch {
        if (mountedRef.current) {
          setOldStorePids([]);
        }
      }
    } else if (mountedRef.current) {
      setOldStorePids([]);
      setCorruptStore(false);
    }
  }, [supported, userSub, devicePartitionId]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      await Promise.resolve();
      if (!active) return;
      await refreshDeviceInfo();
    };
    void load();
    return () => {
      active = false;
    };
  }, [refreshDeviceInfo, status.enrolled, status.lastSyncAt]);

  const ensureFreshToken = useCallback(async () => {
    if (!storage) return;
    const raw =
      typeof localStorage !== 'undefined' ? localStorage.getItem('token_issued_at') : null;
    const issuedAt = raw ? Number.parseInt(raw, 10) : Number.NaN;
    if (!Number.isFinite(issuedAt) || Date.now() - issuedAt >= SESSION_REFRESH_TARGET_MS) {
      const token = await triggerRefresh(true);
      storage.updateToken(token);
    }
  }, [storage, triggerRefresh]);

  const handleEnable = async () => {
    if (!storage || !vaultManager?.identity || !userSub || !devicePartitionId) return;
    setEnrolling(true);
    setEnrollError(null);
    setEnrollProgress({ done: 0, total: 0 });
    try {
      const result = await enrollLocalStoreNow(
        {
          storage,
          identity: vaultManager.identity,
          pid: devicePartitionId,
          userSub,
          ensureFreshToken,
        },
        (progress) => {
          if (mountedRef.current) {
            setEnrollProgress(progress);
          }
        }
      );
      if (!mountedRef.current) return;
      setCorruptStore(false);
      setPersistDenied(!result.persisted);
      setEnrolling(false);
      setEnrollProgress(null);
      notifications.show({
        title: 'EmotionBook ready',
        message: 'EmotionBook is now stored on this device.',
        color: 'green',
      });
      await refreshDeviceInfo();
    } catch (err) {
      if (!mountedRef.current) return;
      setEnrolling(false);
      if (err instanceof UnauthorizedError) {
        setEnrollProgress(null);
        notifications.show({
          title: 'Session expired',
          message: SESSION_EXPIRED_MESSAGE,
          color: 'red',
        });
        handleAuthFailure(err);
        return;
      }
      if (err instanceof DbClientError && err.code === 'STORE_CORRUPT') {
        setEnrollProgress(null);
        setEnrollError(null);
        setCorruptStore(true);
        return;
      }
      if (isLockedByOtherTabError(err)) {
        setEnrollError(
          'EmotionBook is open in another tab. It can only be used in one tab at a time.'
        );
      } else {
        setEnrollError(
          getSafeSyncErrorMessage(
            err,
            "Couldn't finish setting up EmotionBook on this device. Your data on Google Drive is unchanged."
          )
        );
      }
    }
  };

  const handleCancelEnroll = async () => {
    if (!devicePartitionId) return;
    try {
      await cancelEnrollmentNow(devicePartitionId);
      setEnrollError(null);
      setEnrollProgress(null);
      setPersistDenied(false);
      await refreshDeviceInfo();
    } catch (err) {
      setEnrollError(
        isLockedByOtherTabError(err)
          ? 'EmotionBook is open in another tab. Close it before cancelling setup.'
          : getSafeSyncErrorMessage(err, 'Failed to clean up incomplete setup.')
      );
    }
  };

  const handleSync = async () => {
    if (!storage || !vaultManager?.identity || !userSub || !devicePartitionId) return;
    try {
      const report = await syncEmotionBookNow({
        storage,
        identity: vaultManager.identity,
        pid: devicePartitionId,
        userSub,
        ensureFreshToken,
        reason: 'manual',
      });
      notifications.show({
        title: 'EmotionBook synced',
        message: `Backed up ${report.uploaded.length} month(s) to Google Drive.`,
        color: 'green',
      });
      await refreshDeviceInfo();
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        notifications.show({
          title: 'Session expired',
          message: SESSION_EXPIRED_MESSAGE,
          color: 'red',
        });
        handleAuthFailure(err);
        return;
      }
      if (isLockedByOtherTabError(err)) {
        notifications.show({
          title: 'EmotionBook is open elsewhere',
          message:
            'EmotionBook is open in another tab. It can only be used in one tab at a time.',
          color: 'yellow',
        });
        return;
      }
      notifications.show({
        title: 'Sync failed',
        message: getSafeSyncErrorMessage(err, 'EmotionBook sync failed.'),
        color: 'red',
      });
    }
  };

  const handleConfirmRemove = async () => {
    if (!devicePartitionId) return;
    setRemoving(true);
    setRemoveError(null);
    const shouldReEnroll = removeModalMode === 'reset';
    try {
      await removeLocalStoreNow(devicePartitionId);
      if (!mountedRef.current) return;
      setCorruptStore(false);
      setEnrollError(null);
      setRemoveModalOpen(false);
      setPersistDenied(false);
      if (shouldReEnroll) {
        await handleEnable();
        return;
      }
      notifications.show({
        title: 'Removed',
        message: 'EmotionBook local copy removed from this device.',
        color: 'gray',
      });
      await refreshDeviceInfo();
    } catch (err) {
      if (!mountedRef.current) return;
      setRemoveError(
        isLockedByOtherTabError(err)
          ? 'EmotionBook is open in another tab or busy. Close other tabs or wait a moment before removing local data.'
          : getSafeSyncErrorMessage(err, 'Failed to remove local EmotionBook data.')
      );
    } finally {
      if (mountedRef.current) {
        setRemoving(false);
      }
    }
  };

  const handleRemoveOldStores = async () => {
    setRemovingOldStores(true);
    try {
      const remaining: string[] = [];
      let inUseCount = 0;
      let failedCount = 0;

      for (const oldPid of oldStorePids) {
        try {
          let removed = false;
          if (typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function') {
            await navigator.locks.request(`sm-eb-db-${oldPid}`, { ifAvailable: true }, async (lock) => {
              if (!lock) return;
              await removeLocalStore(oldPid);
              clearStatusBeacon(oldPid);
              clearPrefs(oldPid);
              clearLiveSyncState(oldPid);
              removed = true;
            });
          } else {
            await removeLocalStore(oldPid);
            clearStatusBeacon(oldPid);
            clearPrefs(oldPid);
            clearLiveSyncState(oldPid);
            removed = true;
          }
          if (!removed) {
            inUseCount++;
            remaining.push(oldPid);
          }
        } catch {
          failedCount++;
          remaining.push(oldPid);
        }
      }

      if (!mountedRef.current) return;
      setOldStorePids(remaining);
      setOldStoresModalOpen(false);
      if (failedCount > 0) {
        notifications.show({
          title: 'Failed to remove some old stores',
          message: `Could not remove ${failedCount} old store(s)${inUseCount > 0 ? ` (${inUseCount} also in use)` : ''}. Try again later.`,
          color: 'red',
        });
      } else if (inUseCount > 0) {
        notifications.show({
          title: 'Some stores in use',
          message: 'Close other tabs using old stores and try again.',
          color: 'yellow',
        });
      } else {
        notifications.show({
          title: 'Old stores removed',
          message: 'Removed old EmotionBook stores for this account.',
          color: 'green',
        });
      }
      await refreshDeviceInfo();
    } finally {
      if (mountedRef.current) {
        setRemovingOldStores(false);
      }
    }
  };

  let statusBadge: { label: string; color: string };
  if (!supported) {
    statusBadge = { label: 'Unsupported', color: 'gray' };
  } else if (!status.enrolled) {
    statusBadge = { label: 'Drive mode', color: 'gray' };
  } else if (status.syncing) {
    statusBadge = { label: 'Syncing', color: 'blue' };
  } else if (status.lastError || status.level === 'critical') {
    statusBadge = { label: status.lastError ? 'Sync error' : 'Backup overdue', color: 'red' };
  } else if (status.level === 'warning') {
    statusBadge = { label: 'Changes pending', color: 'orange' };
  } else if (status.level === 'info') {
    statusBadge = { label: 'Changes pending', color: 'blue' };
  } else {
    statusBadge = { label: 'Backed up', color: 'teal' };
  }

  const enrollPercent =
    enrollProgress && enrollProgress.total > 0
      ? Math.min(100, Math.round((enrollProgress.done / enrollProgress.total) * 100))
      : 0;

  return (
    <Card withBorder>
      <Stack gap="sm">
        <Group justify="space-between" align="center" wrap="wrap">
          <Title order={4}>EmotionBook on this device</Title>
          <Badge color={statusBadge.color} variant="light">
            {statusBadge.label}
          </Badge>
        </Group>

        {!supported ? (
          <Text size="sm" c="dimmed">
            This browser can&apos;t keep EmotionBook on the device (for example in a private window). EmotionBook saves directly to Google Drive here.
          </Text>
        ) : !status.enrolled ? (
          <Text size="sm" c="dimmed">
            Save and browse instantly from an encrypted copy on this device. Changes go to Google Drive when you sync.
          </Text>
        ) : null}

        {enrolling ? (
          <Stack gap="xs">
            <Text size="sm">
              Preparing EmotionBook on this device… {enrollProgress?.done ?? 0}/
              {enrollProgress?.total ?? 0} files
            </Text>
            <Progress
              value={enrollProgress && enrollProgress.total > 0 ? enrollPercent : 100}
              animated={!enrollProgress || enrollProgress.total === 0}
              size="sm"
              radius="xl"
            />
          </Stack>
        ) : null}

        {corruptStore ? (
          <Alert color="red" icon={<IconAlertTriangle size={16} />}>
            <Stack gap="xs">
              <Text size="sm">
                The EmotionBook copy on this device is corrupted or incomplete and can&apos;t be opened. Without its encryption metadata, local data on this device can&apos;t be recovered. Your data on Google Drive is unchanged.
              </Text>
              <Group gap="xs">
                <Button
                  size="xs"
                  color="red"
                  onClick={() => {
                    setRemoveError(null);
                    setRemoveModalMode('reset');
                    setRemoveModalOpen(true);
                  }}
                >
                  Remove and set up again
                </Button>
              </Group>
            </Stack>
          </Alert>
        ) : null}

        {enrollError ? (
          <Alert color="red" icon={<IconAlertTriangle size={16} />}>
            <Stack gap="xs">
              <Text size="sm">
                Couldn&apos;t finish setting up EmotionBook on this device. Your data on Google Drive is unchanged.
              </Text>
              <Text size="xs" c="dimmed">
                {enrollError}
              </Text>
              <Group gap="xs">
                <Button size="xs" onClick={() => void handleEnable()}>
                  Try again
                </Button>
                <Button size="xs" variant="default" onClick={() => void handleCancelEnroll()}>
                  Cancel
                </Button>
              </Group>
            </Stack>
          </Alert>
        ) : null}

        {(persistDenied || (status.enrolled && storageInfo.persisted === false)) ? (
          <Alert color="yellow" icon={<IconAlertTriangle size={16} />}>
            <Text size="xs">
              Your browser may clear stored data without asking (for example in private windows). Sync often, or install the app to your home screen.
            </Text>
          </Alert>
        ) : null}

        {status.enrolled ? (
          <Stack gap={4}>
            <Text size="sm">
              <Text span fw={500}>Last sync:</Text>{' '}
              {status.lastSyncAt !== null ? formatRelativeTime(status.lastSyncAt) : 'Never'}
            </Text>
            {status.open && status.unsyncedCount !== null ? (
              <Text size="sm">
                <Text span fw={500}>Unsynced changes:</Text> {status.unsyncedCount}
              </Text>
            ) : null}
            <Text size="sm">
              <Text span fw={500}>Persistent storage:</Text>{' '}
              {storageInfo.persisted === null
                ? 'Unknown'
                : storageInfo.persisted
                  ? 'Granted'
                  : 'Not granted'}
            </Text>
            <Text size="sm">
              <Text span fw={500}>Storage used:</Text>{' '}
              {storageInfo.usage !== undefined
                ? `${formatBytes(storageInfo.usage)}${storageInfo.quota !== undefined ? ` of ${formatBytes(storageInfo.quota)}` : ''}`
                : 'Unknown'}
            </Text>
            {status.lastError ? (
              <Text size="sm" c="red">
                <Text span fw={500}>Last error:</Text> {status.lastError}
              </Text>
            ) : null}
          </Stack>
        ) : storageInfo.usage !== undefined ? (
          <Text size="xs" c="dimmed">
            Origin storage used: {formatBytes(storageInfo.usage)}
            {storageInfo.quota !== undefined ? ` of ${formatBytes(storageInfo.quota)}` : ''}
          </Text>
        ) : null}

        {status.enrolled && devicePartitionId ? (
          <Stack gap="xs" pt={4}>
            <Group justify="space-between" align="center" wrap="wrap">
              <Stack gap={0}>
                <Text size="sm" fw={500}>Backup reminder</Text>
                <Text size="xs" c="dimmed">
                  Warn when unsynced changes are older than
                </Text>
              </Stack>
              <SegmentedControl
                size="xs"
                value={String(status.prefs.reminderDays)}
                onChange={(value) => {
                  const days = Number(value) as ReminderDays;
                  if (days === 1 || days === 3 || days === 7) {
                    writePrefs(devicePartitionId, { reminderDays: days });
                  }
                }}
                data={[
                  { value: '1', label: '1 day' },
                  { value: '3', label: '3 days' },
                  { value: '7', label: '7 days' },
                ]}
              />
            </Group>
            <Switch
              label="Sync when the app opens if last sync was over 24 hours ago"
              checked={status.prefs.syncOnOpen}
              onChange={(event) => {
                writePrefs(devicePartitionId, { syncOnOpen: event.currentTarget.checked });
              }}
            />
          </Stack>
        ) : null}

        <Group gap="xs" wrap="wrap" pt={4}>
          {!status.enrolled && !enrollError && !corruptStore && supported && EB_LOCAL_STORE_ENABLED ? (
            <Button
              size="xs"
              loading={enrolling}
              disabled={!devicePartitionId || !storage || !vaultManager?.identity || !userSub}
              onClick={() => void handleEnable()}
            >
              Enable on this device
            </Button>
          ) : null}

          {status.enrolled && !corruptStore ? (
            <>
              <Button
                size="xs"
                leftSection={<IconRefresh size={14} />}
                loading={status.syncing}
                disabled={!devicePartitionId || !storage || !vaultManager?.identity || !userSub}
                onClick={() => void handleSync()}
              >
                Sync now
              </Button>
              <Button
                size="xs"
                color="red"
                variant="light"
                leftSection={<IconTrash size={14} />}
                onClick={() => {
                  setRemoveError(null);
                  setRemoveModalMode('remove');
                  setRemoveModalOpen(true);
                }}
              >
                Remove from this device
              </Button>
            </>
          ) : null}

          {oldStorePids.length > 0 ? (
            <Button
              size="xs"
              color="orange"
              variant="subtle"
              onClick={() => setOldStoresModalOpen(true)}
            >
              Remove old stores ({oldStorePids.length})
            </Button>
          ) : null}
        </Group>

        <Stack gap={4}>
          <Button
            variant="subtle"
            size="compact-xs"
            color="gray"
            w="fit-content"
            rightSection={diagnosticsOpen ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />}
            onClick={() => setDiagnosticsOpen((open) => !open)}
          >
            Diagnostics
          </Button>
          <Collapse expanded={diagnosticsOpen}>
            <Stack gap={2} pl="xs">
              <Text size="xs" c="dimmed">SQLite3MC version: {SQLITE3MC_VERSION}</Text>
              <Text size="xs" c="dimmed">
                Pool name: {devicePartitionId ? `sm-eb-${devicePartitionId}` : 'Unavailable'}
              </Text>
              <Text size="xs" c="dimmed">
                Schema version: {status.schemaVersion !== null ? status.schemaVersion : 'Not open yet'}
              </Text>
              <Text size="xs" c="dimmed">
                Store ID prefix: {devicePartitionId ? devicePartitionId.slice(0, 8) : 'Unavailable'}
              </Text>
            </Stack>
          </Collapse>
        </Stack>
      </Stack>

      <RemoveLocalStoreModal
        opened={removeModalOpen}
        onClose={() => setRemoveModalOpen(false)}
        onConfirm={() => void handleConfirmRemove()}
        unsyncedCount={status.unsyncedCount}
        unsyncedSince={status.unsyncedSince}
        removing={removing}
        error={removeError}
        mode={removeModalMode}
      />

      <Modal
        opened={oldStoresModalOpen}
        onClose={removingOldStores ? () => {} : () => setOldStoresModalOpen(false)}
        title="Remove old EmotionBook stores?"
        centered
        closeOnClickOutside={!removingOldStores}
        closeOnEscape={!removingOldStores}
        withCloseButton={!removingOldStores}
      >
        <Stack gap="md">
          <Text size="sm">
            Found {oldStorePids.length} older local EmotionBook store(s) belonging to your Google account (for example from a previous vault). Removing them frees device storage and does not affect Google Drive.
          </Text>
          <Group justify="flex-end" gap="xs">
            <Button
              variant="default"
              disabled={removingOldStores}
              onClick={() => setOldStoresModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              color="red"
              loading={removingOldStores}
              onClick={() => void handleRemoveOldStores()}
            >
              Remove old stores
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Card>
  );
}
