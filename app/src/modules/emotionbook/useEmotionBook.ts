import { useCallback, useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import { notifications } from '@mantine/notifications';
import { useAppContext } from '../../contexts/AppContext';
import { DbClientError } from './local/dbClient';
import { useEmotionBookStore } from './store/useEmotionBookStore';
import {
  EMPTY_LIVE_SYNC_STATE,
  getLiveSyncState,
  subscribeLiveSyncState,
} from './sync/liveState';
import type { ThoughtRecord } from './types';

interface State {
  records: ThoughtRecord[];
  availableYears: string[];
  activeYear: string;
  loading: boolean;
  viewMode: 'summary' | 'list' | 'calendar';
  page: number;
  pageSize: number;
  calendarMonth: Date;
  selectedDay: Date | null;
}

type Action =
  | { type: 'SET_LOADING'; loading: boolean }
  | { type: 'SET_YEARS'; years: string[]; activeYear: string }
  | { type: 'SET_RECORDS'; records: ThoughtRecord[]; year: string }
  | { type: 'SET_VIEW_MODE'; mode: 'summary' | 'list' | 'calendar' }
  | { type: 'SET_PAGE'; page: number }
  | { type: 'SET_PAGE_SIZE'; pageSize: number }
  | { type: 'SET_CALENDAR_MONTH'; month: Date }
  | { type: 'SET_SELECTED_DAY'; day: Date | null };

const currentYear = String(new Date().getFullYear());

function addYearSorted(years: string[], year: string): string[] {
  if (years.includes(year)) return years;
  return [...years, year].sort((a, b) => Number(b) - Number(a));
}

function sortNewestFirst(records: ThoughtRecord[]): ThoughtRecord[] {
  return [...records].sort((a, b) => b.dateTime.getTime() - a.dateTime.getTime());
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'SET_LOADING':
      return { ...state, loading: action.loading };
    case 'SET_YEARS':
      return { ...state, availableYears: action.years, activeYear: action.activeYear };
    case 'SET_RECORDS':
      return { ...state, records: action.records, activeYear: action.year, loading: false, page: 1 };
    case 'SET_VIEW_MODE':
      return { ...state, viewMode: action.mode };
    case 'SET_PAGE':
      return { ...state, page: action.page };
    case 'SET_PAGE_SIZE':
      return { ...state, pageSize: action.pageSize, page: 1 };
    case 'SET_CALENDAR_MONTH':
      return { ...state, calendarMonth: action.month, selectedDay: null };
    case 'SET_SELECTED_DAY':
      return { ...state, selectedDay: action.day };
    default:
      return state;
  }
}

export function useEmotionBook() {
  const { handleAuthFailure, devicePartitionId } = useAppContext();
  const { repository } = useEmotionBookStore();

  const subscribeLive = useCallback(
    (cb: () => void) => subscribeLiveSyncState(devicePartitionId, cb),
    [devicePartitionId]
  );
  const getLiveSnapshot = useCallback(
    () => (devicePartitionId ? getLiveSyncState(devicePartitionId) : EMPTY_LIVE_SYNC_STATE),
    [devicePartitionId]
  );
  const liveState = useSyncExternalStore(subscribeLive, getLiveSnapshot, getLiveSnapshot);
  const lastSeenPulledAtRef = useRef(liveState.lastPulledAt);

  const [state, dispatch] = useReducer(reducer, {
    records: [],
    availableYears: [],
    activeYear: currentYear,
    loading: true,
    viewMode: 'summary',
    page: 1,
    pageSize: 10,
    calendarMonth: new Date(),
    selectedDay: null,
  });

  const handleError = useCallback(
    (err: unknown) => {
      if (err instanceof DbClientError) {
        console.error(`EmotionBook local storage error (${err.code})`);
        notifications.show({ title: 'Storage error', message: err.message, color: 'red' });
        return;
      }
      handleAuthFailure(err);
    },
    [handleAuthFailure]
  );

  const loadYear = useCallback(
    async (year: string) => {
      if (!repository) return;
      dispatch({ type: 'SET_LOADING', loading: true });
      try {
        const records = await repository.loadYear(year);
        dispatch({ type: 'SET_RECORDS', records, year });
      } catch (err) {
        dispatch({ type: 'SET_LOADING', loading: false });
        handleError(err);
      }
    },
    [repository, handleError]
  );

  // Initial load
  useEffect(() => {
    if (!repository) return;
    let cancelled = false;

    const init = async () => {
      try {
        const years = await repository.listYears();
        const activeYear = years.length > 0 ? years[0] : currentYear;
        if (cancelled) return;
        dispatch({ type: 'SET_YEARS', years, activeYear });

        const records = await repository.loadYear(activeYear);
        if (cancelled) return;
        dispatch({ type: 'SET_RECORDS', records, year: activeYear });
      } catch (err) {
        if (!cancelled) {
          dispatch({ type: 'SET_LOADING', loading: false });
          handleError(err);
        }
      }
    };

    init();
    return () => { cancelled = true; };
  }, [repository, handleError]);

  // Silently refresh visible year when a sync pulls remote changes in local mode.
  useEffect(() => {
    if (repository?.mode !== 'local') {
      lastSeenPulledAtRef.current = liveState.lastPulledAt;
      return;
    }
    if (liveState.lastPulledAt <= lastSeenPulledAtRef.current) {
      return;
    }
    lastSeenPulledAtRef.current = liveState.lastPulledAt;

    let cancelled = false;
    const refreshAfterPull = async () => {
      try {
        const years = await repository.listYears();
        if (cancelled) return;
        dispatch({ type: 'SET_YEARS', years, activeYear: state.activeYear });
        const records = await repository.loadYear(state.activeYear);
        if (cancelled) return;
        dispatch({ type: 'SET_RECORDS', records, year: state.activeYear });
      } catch (err) {
        if (!cancelled) {
          handleError(err);
        }
      }
    };

    void refreshAfterPull();
    return () => {
      cancelled = true;
    };
  }, [repository, liveState.lastPulledAt, state.activeYear, handleError]);

  const createRecord = useCallback(
    async (data: Omit<ThoughtRecord, 'id'>) => {
      if (!repository) return;
      try {
        const record = await repository.create(data);
        const year = String(record.dateTime.getFullYear());
        const years = addYearSorted(state.availableYears, year);
        dispatch({ type: 'SET_YEARS', years, activeYear: state.activeYear });

        if (year === state.activeYear) {
          dispatch({
            type: 'SET_RECORDS',
            records: sortNewestFirst([record, ...state.records]),
            year,
          });
        }

        notifications.show({ title: 'Saved', message: 'Thought record created.', color: 'green' });
      } catch (err) {
        handleError(err);
      }
    },
    [repository, state.availableYears, state.activeYear, state.records, handleError]
  );

  const updateRecord = useCallback(
    async (id: string, data: Omit<ThoughtRecord, 'id'>) => {
      if (!repository) return;
      try {
        const updated = await repository.update(id, data);
        const newYear = String(updated.dateTime.getFullYear());
        const years = addYearSorted(state.availableYears, newYear);
        dispatch({ type: 'SET_YEARS', years, activeYear: state.activeYear });

        const remaining = state.records.filter((r) => r.id !== id);
        if (newYear === state.activeYear) {
          dispatch({
            type: 'SET_RECORDS',
            records: sortNewestFirst([updated, ...remaining]),
            year: newYear,
          });
        } else {
          dispatch({ type: 'SET_RECORDS', records: remaining, year: state.activeYear });
        }

        notifications.show({ title: 'Updated', message: 'Thought record updated.', color: 'green' });
      } catch (err) {
        handleError(err);
      }
    },
    [repository, state.availableYears, state.activeYear, state.records, handleError]
  );

  const deleteRecord = useCallback(
    async (record: ThoughtRecord) => {
      if (!repository) return;
      try {
        await repository.remove(record);
        const records = state.records.filter((r) => r.id !== record.id);
        dispatch({ type: 'SET_RECORDS', records, year: state.activeYear });

        const years = await repository.listYears();
        dispatch({ type: 'SET_YEARS', years, activeYear: state.activeYear });
        notifications.show({ title: 'Deleted', message: 'Thought record deleted.', color: 'orange' });
      } catch (err) {
        handleError(err);
      }
    },
    [repository, state.activeYear, state.records, handleError]
  );

  const exportRecords = useCallback(async () => {
    if (!repository) return;
    try {
      const all = await repository.exportAll();
      const blob = new Blob([JSON.stringify(all, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `emotionbook-export-${new Date().toISOString().split('T')[0]}.json`;
      a.click();
      URL.revokeObjectURL(url);
      notifications.show({ title: 'Exported', message: 'All records exported.', color: 'green' });
    } catch (err) {
      handleError(err);
    }
  }, [repository, handleError]);

  const importRecords = useCallback(
    async (file: File) => {
      if (!repository) return;
      try {
        const text = await file.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          notifications.show({ title: 'Error', message: 'Invalid JSON file.', color: 'red' });
          return;
        }

        if (!Array.isArray(parsed)) {
          notifications.show({ title: 'Error', message: 'Expected an array of records.', color: 'red' });
          return;
        }

        const { imported, skipped } = await repository.importAll(parsed as ThoughtRecord[]);
        notifications.show({
          title: 'Import Complete',
          message: `Imported ${imported} records. ${skipped} skipped.`,
          color: 'green',
        });

        const years = await repository.listYears();
        dispatch({ type: 'SET_YEARS', years, activeYear: state.activeYear });
        const records = await repository.loadYear(state.activeYear);
        dispatch({ type: 'SET_RECORDS', records, year: state.activeYear });
      } catch (err) {
        handleError(err);
      }
    },
    [repository, state.activeYear, handleError]
  );

  // Computed values
  const paginatedRecords = useMemo(() => {
    const start = (state.page - 1) * state.pageSize;
    return state.records.slice(start, start + state.pageSize);
  }, [state.records, state.page, state.pageSize]);

  const totalPages = useMemo(
    () => Math.ceil(state.records.length / state.pageSize) || 1,
    [state.records.length, state.pageSize]
  );

  const dayRecords = useMemo(() => {
    if (!state.selectedDay) return [];
    return state.records.filter((r) => {
      const d = new Date(r.dateTime);
      return (
        d.getFullYear() === state.selectedDay!.getFullYear() &&
        d.getMonth() === state.selectedDay!.getMonth() &&
        d.getDate() === state.selectedDay!.getDate()
      );
    });
  }, [state.records, state.selectedDay]);

  const setViewMode = useCallback((mode: 'summary' | 'list' | 'calendar') => {
    dispatch({ type: 'SET_VIEW_MODE', mode });
  }, []);

  const setPage = useCallback((page: number) => {
    dispatch({ type: 'SET_PAGE', page });
  }, []);

  const setPageSize = useCallback((size: number) => {
    dispatch({ type: 'SET_PAGE_SIZE', pageSize: size });
  }, []);

  const navigateMonth = useCallback(
    (direction: -1 | 1) => {
      const d = new Date(state.calendarMonth);
      d.setMonth(d.getMonth() + direction);
      dispatch({ type: 'SET_CALENDAR_MONTH', month: d });
    },
    [state.calendarMonth]
  );

  const selectDay = useCallback((date: Date | null) => {
    dispatch({ type: 'SET_SELECTED_DAY', day: date });
  }, []);

  return {
    ...state,
    paginatedRecords,
    totalPages,
    dayRecords,
    loadYear,
    createRecord,
    updateRecord,
    deleteRecord,
    exportRecords,
    importRecords,
    setViewMode,
    setPage,
    setPageSize,
    navigateMonth,
    selectDay,
  };
}
