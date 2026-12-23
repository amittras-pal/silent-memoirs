import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActionIcon,
  Alert,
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
import {
  IconCalendar,
  IconChartBar,
  IconDownload,
  IconList,
  IconPlus,
  IconUpload,
} from '@tabler/icons-react';
import { useAppContext } from '../../contexts/AppContext';
import { EB_LOCAL_STORE_ENABLED } from './local/engine-pin';
import { readPrefs, subscribePrefs, writePrefs } from './sync/prefs';
import { EmotionBookStoreProvider } from './store/EmotionBookStoreProvider';
import { useEmotionBookStore } from './store/useEmotionBookStore';
import { useEmotionBook } from './useEmotionBook';
import { SummaryView } from './components/SummaryView';
import { ListView } from './components/ListView';
import { ThoughtRecordForm } from './components/ThoughtRecordForm';
import { CalendarView } from './components/CalendarView';
import { EnableOnDeviceCard } from './components/EnableOnDeviceCard';
import { EnrollmentProgress } from './components/EnrollmentProgress';
import type { ThoughtRecord } from './types';

function EmotionBookContent() {
  const { devicePartitionId } = useAppContext();
  const store = useEmotionBookStore();
  const eb = useEmotionBook();
  const [formOpened, setFormOpened] = useState(false);
  const [editRecord, setEditRecord] = useState<ThoughtRecord | undefined>(undefined);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [prefsVersion, setPrefsVersion] = useState(0);

  useEffect(() => {
    if (!devicePartitionId) return;
    return subscribePrefs(devicePartitionId, () => setPrefsVersion((v) => v + 1));
  }, [devicePartitionId]);

  void prefsVersion;
  const prefs = devicePartitionId ? readPrefs(devicePartitionId) : null;
  const handleDismissEnrollPrompt = useCallback(() => {
    if (!devicePartitionId) return;
    writePrefs(devicePartitionId, { enrollPromptDismissed: true });
  }, [devicePartitionId]);

  const handleNewRecord = useCallback(() => {
    setEditRecord(undefined);
    setFormOpened(true);
  }, []);

  const handleEdit = useCallback((record: ThoughtRecord) => {
    setEditRecord(record);
    setFormOpened(true);
  }, []);

  const handleDelete = useCallback(
    (record: ThoughtRecord) => {
      if (window.confirm('Are you sure you want to delete this thought record?')) {
        eb.deleteRecord(record);
      }
    },
    [eb]
  );

  const handleFormSubmit = useCallback(
    (data: Omit<ThoughtRecord, 'id'> | ThoughtRecord) => {
      if ('id' in data && data.id) {
        const { id, ...rest } = data;
        eb.updateRecord(id, rest);
      } else {
        eb.createRecord(data as Omit<ThoughtRecord, 'id'>);
      }
    },
    [eb]
  );

  const handleImportClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileSelected = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) {
        eb.importRecords(file);
        e.target.value = '';
      }
    },
    [eb]
  );

  if (store.mode === 'other-tab') {
    return (
      <Center style={{ flex: 1 }} p="md">
        <Alert color="yellow" title="EmotionBook is open elsewhere" maw={460}>
          <Stack gap="sm">
            <Text size="sm">
              {store.movedAway
                ? 'EmotionBook moved to another tab.'
                : 'EmotionBook is open in another tab. It can only be used in one tab at a time.'}
            </Text>
            <Group>
              <Button size="xs" onClick={() => void store.takeOver()}>
                Use it here
              </Button>
            </Group>
          </Stack>
        </Alert>
      </Center>
    );
  }

  if (store.mode === 'error') {
    return (
      <Center style={{ flex: 1 }} p="md">
        <Alert color="red" title="Couldn't open local EmotionBook store" maw={460}>
          <Stack gap="sm">
            <Text size="sm">
              {store.error?.message ?? 'An unexpected storage error occurred.'}
              {store.error?.code ? ` (${store.error.code})` : ''}
            </Text>
            <Group>
              <Button size="xs" variant="light" onClick={() => void store.refresh()}>
                Retry
              </Button>
            </Group>
          </Stack>
        </Alert>
      </Center>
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

  const yearOptions = eb.availableYears.length > 0
    ? eb.availableYears.map((y) => ({ value: y, label: y }))
    : [{ value: String(new Date().getFullYear()), label: String(new Date().getFullYear()) }];

  return (
    <Stack gap="md" p="md" style={{ flex: 1, overflow: 'auto', position: 'relative' }}>
      {store.mode === 'not-enrolled' &&
      EB_LOCAL_STORE_ENABLED &&
      !prefs?.enrollPromptDismissed ? (
        <EnableOnDeviceCard
          onEnable={() => void store.enroll()}
          onDismiss={handleDismissEnrollPrompt}
        />
      ) : null}

      {/* Toolbar */}
      <Group gap="sm">
        <SegmentedControl
          size="xs"
          data={[
            { value: 'summary', label: <Center style={{ width: 14, height: 14 }}><IconChartBar size={14} /></Center> },
            { value: 'list', label: <Center style={{ width: 14, height: 14 }}><IconList size={14} /></Center> },
            { value: 'calendar', label: <Center style={{ width: 14, height: 14 }}><IconCalendar size={14} /></Center> },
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
        />
      )}

      {/* Form modal */}
      <ThoughtRecordForm
        opened={formOpened}
        onClose={() => setFormOpened(false)}
        onSubmit={handleFormSubmit}
        editRecord={editRecord}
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
          <Menu.Item leftSection={<IconPlus size={16} />} onClick={handleNewRecord}>
            New Record
          </Menu.Item>
          <Menu.Divider />
          <Menu.Item leftSection={<IconDownload size={16} />} onClick={eb.exportRecords}>
            Export All
          </Menu.Item>
          <Menu.Item leftSection={<IconUpload size={16} />} onClick={handleImportClick}>
            Import from EmotionBook
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
    </Stack>
  );
}

export default function EmotionBookModule() {
  return (
    <EmotionBookStoreProvider>
      <EmotionBookContent />
    </EmotionBookStoreProvider>
  );
}
