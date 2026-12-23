import {
  ActionIcon,
  Alert,
  Box,
  Button,
  Center,
  Group,
  Loader,
  Menu,
  SegmentedControl,
  Select,
  Stack,
  Text,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertTriangle,
  IconCalendar,
  IconChartBar,
  IconDownload,
  IconInfoCircle,
  IconList,
  IconPlus,
  IconUpload,
} from '@tabler/icons-react';
import { useCallback, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { SESSION_REFRESH_TARGET_MS, useSessionManager } from '../../components/SessionManager';
import { useAppContext } from '../../contexts/AppContext';
import { ROUTES } from '../../lib/routes';
import { UnauthorizedError } from '../../lib/storage';
import { CalendarView } from './components/CalendarView';
import { EnableOnDeviceCard } from './components/EnableOnDeviceCard';
import { EnrollmentProgress } from './components/EnrollmentProgress';
import { ListView } from './components/ListView';
import { OtherTabNotice } from './components/OtherTabNotice';
import { RemoveLocalStoreModal } from './components/RemoveLocalStoreModal';
import { StoreErrorNotice } from './components/StoreErrorNotice';
import { SummaryView } from './components/SummaryView';
import { SyncReminderBanner } from './components/SyncReminderBanner';
import { SyncStatusBar } from './components/SyncStatusBar';
import { ThoughtRecordForm } from './components/ThoughtRecordForm';
import { EB_LOCAL_STORE_ENABLED } from './local/engine-pin';
import { syncEmotionBookNow } from './local/syncEntry';
import { EmotionBookStoreProvider } from './store/EmotionBookStoreProvider';
import { useEmotionBookStore } from './store/useEmotionBookStore';
import {
  formatSinceDate,
  getSafeSyncErrorMessage,
  isLockedByOtherTabError,
  SESSION_EXPIRED_MESSAGE,
} from './sync/format';
import { writePrefs } from './sync/prefs';
import { useEmotionBookSyncStatus } from './sync/useEmotionBookSyncStatus';
import type { ThoughtRecord } from './types';
import { useEmotionBook } from './useEmotionBook';

const UNSUPPORTED_DISMISSED_KEY = 'sm:eb:unsupported-dismissed';

function readUnsupportedDismissed(): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(UNSUPPORTED_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function EmotionBookContent() {
  const { storage, vaultManager, userProfile, devicePartitionId, handleAuthFailure } =
    useAppContext();
  const { triggerRefresh } = useSessionManager();
  const navigate = useNavigate();
  const store = useEmotionBookStore();
  const eb = useEmotionBook();
  const syncStatus = useEmotionBookSyncStatus(devicePartitionId);

  const [formOpened, setFormOpened] = useState(false);
  const [editRecord, setEditRecord] = useState<ThoughtRecord | undefined>(undefined);
  const [unsupportedDismissed, setUnsupportedDismissed] = useState(readUnsupportedDismissed);
  const [removeModalOpen, setRemoveModalOpen] = useState(false);
  const [removeModalMode, setRemoveModalMode] = useState<'remove' | 'reset'>('remove');
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const writesBlocked = store.mode === 'ready' && syncStatus.syncing;

  const handleDismissEnrollPrompt = useCallback(() => {
    if (!devicePartitionId) return;
    writePrefs(devicePartitionId, { enrollPromptDismissed: true });
  }, [devicePartitionId]);

  const handleDismissUnsupported = useCallback(() => {
    setUnsupportedDismissed(true);
    try {
      localStorage.setItem(UNSUPPORTED_DISMISSED_KEY, '1');
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const handleSync = useCallback(async () => {
    if (!storage || !vaultManager?.identity || !userProfile?.sub || !devicePartitionId) {
      return;
    }
    if (syncStatus.syncing) return;

    const ensureFreshToken = async () => {
      const raw =
        typeof localStorage !== 'undefined' ? localStorage.getItem('token_issued_at') : null;
      const issuedAt = raw ? Number.parseInt(raw, 10) : Number.NaN;
      if (!Number.isFinite(issuedAt) || Date.now() - issuedAt >= SESSION_REFRESH_TARGET_MS) {
        const token = await triggerRefresh(true);
        storage.updateToken(token);
      }
    };

    try {
      const report = await syncEmotionBookNow({
        storage,
        identity: vaultManager.identity,
        pid: devicePartitionId,
        userSub: userProfile.sub,
        ensureFreshToken,
        reason: 'manual',
      });
      notifications.show({
        title: 'EmotionBook synced',
        message: `Backed up ${report.uploaded.length} month(s) to Google Drive.`,
        color: 'green',
      });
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
  }, [
    storage,
    vaultManager,
    userProfile?.sub,
    devicePartitionId,
    syncStatus.syncing,
    triggerRefresh,
    handleAuthFailure,
  ]);

  const handleConfirmRemove = useCallback(async () => {
    setRemoving(true);
    setRemoveError(null);
    const shouldReEnroll = removeModalMode === 'reset';
    try {
      await store.removeFromDevice();
      setRemoveModalOpen(false);
      if (shouldReEnroll) {
        void store.enroll();
      } else {
        notifications.show({
          title: 'Removed',
          message: 'EmotionBook local copy removed from this device.',
          color: 'gray',
        });
      }
    } catch (err) {
      setRemoveError(
        isLockedByOtherTabError(err)
          ? 'EmotionBook is open in another tab or busy. Close other tabs or wait a moment before removing local data.'
          : getSafeSyncErrorMessage(err, 'Failed to remove local EmotionBook data.')
      );
    } finally {
      setRemoving(false);
    }
  }, [store, removeModalMode]);

  const handleNewRecord = useCallback(() => {
    if (writesBlocked) return;
    setEditRecord(undefined);
    setFormOpened(true);
  }, [writesBlocked]);

  const handleEdit = useCallback(
    (record: ThoughtRecord) => {
      if (writesBlocked) return;
      setEditRecord(record);
      setFormOpened(true);
    },
    [writesBlocked]
  );

  const handleDelete = useCallback(
    (record: ThoughtRecord) => {
      if (writesBlocked) return;
      if (window.confirm('Are you sure you want to delete this thought record?')) {
        eb.deleteRecord(record);
      }
    },
    [eb, writesBlocked]
  );

  const handleFormSubmit = useCallback(
    (data: Omit<ThoughtRecord, 'id'> | ThoughtRecord) => {
      if (writesBlocked) return;
      if ('id' in data && data.id) {
        const { id, ...rest } = data;
        eb.updateRecord(id, rest);
      } else {
        eb.createRecord(data as Omit<ThoughtRecord, 'id'>);
      }
    },
    [eb, writesBlocked]
  );

  const handleImportClick = useCallback(() => {
    if (writesBlocked) return;
    fileInputRef.current?.click();
  }, [writesBlocked]);

  const handleFileSelected = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (writesBlocked) {
        e.target.value = '';
        return;
      }
      const file = e.target.files?.[0];
      if (file) {
        eb.importRecords(file);
        e.target.value = '';
      }
    },
    [eb, writesBlocked]
  );

  if (store.mode === 'other-tab') {
    return (
      <OtherTabNotice
        movedAway={store.movedAway}
        onTakeOver={() => void store.takeOver()}
      />
    );
  }

  if (store.mode === 'error') {
    const isCorrupt = store.error?.code === 'STORE_CORRUPT';
    return (
      <>
        <StoreErrorNotice
          error={store.error}
          onRetry={() => void store.refresh()}
          onRequestRemove={() => {
            setRemoveError(null);
            setRemoveModalMode(isCorrupt ? 'reset' : 'remove');
            setRemoveModalOpen(true);
          }}
          onCancel={() => navigate(ROUTES.editor)}
        />
        <RemoveLocalStoreModal
          opened={removeModalOpen}
          onClose={() => setRemoveModalOpen(false)}
          onConfirm={() => void handleConfirmRemove()}
          unsyncedCount={syncStatus.unsyncedCount}
          unsyncedSince={syncStatus.unsyncedSince}
          removing={removing}
          error={removeError}
          mode={removeModalMode}
        />
      </>
    );
  }

  if (store.mode === 'enrolling' || store.mode === 'enroll-failed') {
    return (
      <EnrollmentProgress
        progress={store.enrollProgress}
        failed={store.mode === 'enroll-failed'}
        errorMessage={store.error?.message}
        onRetry={() => void store.enroll()}
        onCancel={() => void store.cancelEnroll()}
      />
    );
  }

  if (store.mode === 'checking' || store.mode === 'opening' || eb.loading) {
    return (
      <Center style={{ flex: 1 }}>
        <Loader size="xl" variant="dots" />
      </Center>
    );
  }

  const yearOptions =
    eb.availableYears.length > 0
      ? eb.availableYears.map((y) => ({ value: y, label: y }))
      : [{ value: String(new Date().getFullYear()), label: String(new Date().getFullYear()) }];

  return (
    <Box style={{ flex: 1, overflow: 'auto', position: 'relative' }}>
      <Stack gap="md" p="md">
      {store.mode === 'unsupported' && !unsupportedDismissed ? (
        <Alert
          color="blue"
          icon={<IconInfoCircle size={18} />}
          withCloseButton
          onClose={handleDismissUnsupported}
        >
          <Text size="sm">
            This browser can&apos;t keep EmotionBook on the device (for example in a private window). EmotionBook saves directly to Google Drive here.
          </Text>
        </Alert>
      ) : null}

      {store.dataCleared ? (
        <Alert color="orange" icon={<IconAlertTriangle size={18} />}>
          <Stack gap="xs">
            <Text size="sm">
              {store.dataCleared.unsyncedSince !== null
                ? `The EmotionBook copy on this device is no longer available — the browser removed it. Changes not synced since ${formatSinceDate(store.dataCleared.unsyncedSince)} couldn't be recovered.`
                : 'The EmotionBook copy on this device is no longer available — the browser removed it.'}
            </Text>
            <Group gap="xs">
              {EB_LOCAL_STORE_ENABLED ? (
                <Button
                  size="xs"
                  onClick={() => {
                    store.dismissDataCleared();
                    void store.enroll();
                  }}
                >
                  Set up again
                </Button>
              ) : null}
              <Button size="xs" variant="default" onClick={store.dismissDataCleared}>
                Dismiss
              </Button>
            </Group>
          </Stack>
        </Alert>
      ) : null}

      {store.persistDenied ? (
        <Alert
          color="yellow"
          icon={<IconAlertTriangle size={18} />}
          withCloseButton
          onClose={store.dismissPersistDenied}
        >
          <Text size="sm">
            Your browser may clear stored data without asking (for example in private windows). Sync often, or install the app to your home screen.
          </Text>
        </Alert>
      ) : null}

      {store.mode === 'not-enrolled' &&
      EB_LOCAL_STORE_ENABLED &&
      !syncStatus.prefs.enrollPromptDismissed &&
      !store.dataCleared ? (
        <EnableOnDeviceCard
          onEnable={() => void store.enroll()}
          onDismiss={handleDismissEnrollPrompt}
        />
      ) : null}

      {store.mode === 'ready' ? (
        <SyncReminderBanner status={syncStatus} onSync={() => void handleSync()} />
      ) : null}

      {/* Toolbar */}
      <Group gap="sm" justify="space-between" wrap="wrap">
        <Group gap="sm">
          <SegmentedControl
            size="xs"
            data={[
              {
                value: 'summary',
                label: (
                  <Center style={{ width: 14, height: 14 }}>
                    <IconChartBar size={14} />
                  </Center>
                ),
              },
              {
                value: 'list',
                label: (
                  <Center style={{ width: 14, height: 14 }}>
                    <IconList size={14} />
                  </Center>
                ),
              },
              {
                value: 'calendar',
                label: (
                  <Center style={{ width: 14, height: 14 }}>
                    <IconCalendar size={14} />
                  </Center>
                ),
              },
            ]}
            value={eb.viewMode}
            onChange={(v) => eb.setViewMode(v as 'summary' | 'list' | 'calendar')}
          />
          <Select
            size="xs"
            data={yearOptions}
            value={eb.activeYear}
            onChange={(v) => v && eb.loadYear(v)}
            w={90}
          />
        </Group>

        {store.mode === 'ready' ? (
          <SyncStatusBar status={syncStatus} onSync={() => void handleSync()} />
        ) : null}
      </Group>

      {/* Content */}
      {eb.viewMode === 'summary' ? (
        <SummaryView records={eb.records} activeYear={eb.activeYear} />
      ) : eb.viewMode === 'list' ? (
        <ListView
          records={eb.paginatedRecords}
          activeYear={eb.activeYear}
          page={eb.page}
          pageSize={eb.pageSize}
          totalPages={eb.totalPages}
          onPageChange={eb.setPage}
          onPageSizeChange={eb.setPageSize}
          onEdit={handleEdit}
          onDelete={handleDelete}
          actionsDisabled={writesBlocked}
        />
      ) : (
        <CalendarView
          records={eb.records}
          currentMonth={eb.calendarMonth}
          selectedDay={eb.selectedDay}
          onNavigateMonth={eb.navigateMonth}
          onSelectDay={eb.selectDay}
          dayRecords={eb.dayRecords}
          onEditRecord={handleEdit}
          onDeleteRecord={handleDelete}
          actionsDisabled={writesBlocked}
        />
      )}

      {/* Form modal */}
      <ThoughtRecordForm
        opened={formOpened}
        onClose={() => setFormOpened(false)}
        onSubmit={handleFormSubmit}
        editRecord={editRecord}
        submitDisabled={writesBlocked}
      />

      {/* Hidden file input for import */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".json"
        style={{ display: 'none' }}
        onChange={handleFileSelected}
      />

      {/* FAB menu */}
      <Menu shadow="md" width={200} position="top-end">
        <Menu.Target>
          <ActionIcon
            size="xl"
            radius="xl"
            variant="filled"
            style={{ position: 'fixed', bottom: 24, right: 24, zIndex: 100 }}
          >
            <IconPlus size={22} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Item
            leftSection={<IconPlus size={16} />}
            disabled={writesBlocked}
            onClick={handleNewRecord}
          >
            New Record
          </Menu.Item>
          <Menu.Divider />
          <Menu.Item leftSection={<IconDownload size={16} />} onClick={eb.exportRecords}>
            Export All
          </Menu.Item>
          <Menu.Item
            leftSection={<IconUpload size={16} />}
            disabled={writesBlocked}
            onClick={handleImportClick}
          >
            Import from EmotionBook
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
      </Stack>
    </Box>
  );
}

export default function EmotionBookModule() {
  return (
    <EmotionBookStoreProvider>
      <EmotionBookContent />
    </EmotionBookStoreProvider>
  );
}
