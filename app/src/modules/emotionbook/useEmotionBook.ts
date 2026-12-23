import { useCallback, useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import { notifications } from '@mantine/notifications';
import { useAppContext } from '../../contexts/AppContext';
import { createInitialEmotionBookState, emotionBookReducer } from './emotionBookState';
import { DbClientError } from './local/dbClient';
import { useEmotionBookStore } from './store/useEmotionBookStore';
import {
  EMPTY_LIVE_SYNC_STATE,
  getLiveSyncState,
  subscribeLiveSyncState,
} from './sync/liveState';
import type { ThoughtRecord } from './types';

function getCurrentYear(): string {
  return String(new Date().getFullYear());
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

  const [state, dispatch] = useReducer(
    emotionBookReducer,
    undefined,
    () => createInitialEmotionBookState(getCurrentYear())
  );
  const activeYearRef = useRef(state.activeYear);
  const loadRequestIdRef = useRef(0);

  useEffect(() => {
    activeYearRef.current = state.activeYear;
  }, [state.activeYear]);

  const handleError = useCallback(
    (err: unknown) => {
      if (err instanceof DbClientError) {
        console.error(`EmotionBook local storage error (${err.code})`);
        notifications.show({ title: 'Storage error', message: err.message, color: 'red' });
        return;
      }
      if (err instanceof RangeError) {
        notifications.show({ title: 'Invalid record', message: err.message, color: 'red' });
        return;
      }
      handleAuthFailure(err);
    },
    [handleAuthFailure]
  );

  const loadYear = useCallback(
    async (year: string) => {
      if (!repository) return;
      const reqId = ++loadRequestIdRef.current;
      dispatch({ type: 'SET_LOADING', loading: true });
      try {
        const records = await repository.loadYear(year);
        if (reqId !== loadRequestIdRef.current) return;
        dispatch({ type: 'SET_RECORDS', records, year });
      } catch (err) {
        if (reqId !== loadRequestIdRef.current) return;
        dispatch({ type: 'SET_LOADING', loading: false });
        handleError(err);
      }
    },
    [repository, handleError]
  );

  // Initial load (and reload when switching repositories between Drive and Local mode)
  useEffect(() => {
    if (!repository) return;
    let cancelled = false;
    const reqId = ++loadRequestIdRef.current;
    dispatch({ type: 'INIT_START' });

    const init = async () => {
      try {
        const years = await repository.listYears();
        const activeYear = years.length > 0 ? years[0] : getCurrentYear();
        if (cancelled || reqId !== loadRequestIdRef.current) return;
        dispatch({ type: 'SET_YEARS', years, activeYear });

        const records = await repository.loadYear(activeYear);
        if (cancelled || reqId !== loadRequestIdRef.current) return;
        dispatch({ type: 'SET_RECORDS', records, year: activeYear });
      } catch (err) {
        if (!cancelled && reqId === loadRequestIdRef.current) {
          dispatch({ type: 'SET_LOADING', loading: false });
          handleError(err);
        }
      }
    };

    void init();
    return () => {
      cancelled = true;
    };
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
    const reqId = ++loadRequestIdRef.current;
    const refreshAfterPull = async () => {
      try {
        const years = await repository.listYears();
        if (cancelled || reqId !== loadRequestIdRef.current) return;
        const fallbackYear = getCurrentYear();
        const targetYear =
          years.length > 0 && !years.includes(activeYearRef.current)
            ? years[0]
            : activeYearRef.current;
        const records = await repository.loadYear(targetYear);
        if (cancelled || reqId !== loadRequestIdRef.current) return;
        dispatch({
          type: 'REFRESH_RECORDS',
          records,
          years,
          requestedYear: targetYear,
          fallbackYear,
        });
      } catch (err) {
        if (!cancelled && reqId === loadRequestIdRef.current) {
          handleError(err);
        }
      }
    };

    void refreshAfterPull();
    return () => {
      cancelled = true;
    };
  }, [repository, liveState.lastPulledAt, handleError]);

  const createRecord = useCallback(
    async (data: Omit<ThoughtRecord, 'id'>) => {
      if (!repository) return;
      try {
        const record = await repository.create(data);
        dispatch({ type: 'UPSERT_RECORD', record });
        notifications.show({ title: 'Saved', message: 'Thought record created.', color: 'green' });
      } catch (err) {
        handleError(err);
      }
    },
    [repository, handleError]
  );

  const updateRecord = useCallback(
    async (id: string, data: Omit<ThoughtRecord, 'id'>) => {
      if (!repository) return;
      try {
        const previousYear = activeYearRef.current;
        const updated = await repository.update(id, data);
        const newYear = String(updated.dateTime.getFullYear());
        dispatch({ type: 'UPSERT_RECORD', record: updated });

        if (newYear !== previousYear) {
          const reqId = ++loadRequestIdRef.current;
          const years = await repository.listYears();
          if (reqId === loadRequestIdRef.current) {
            const fallbackYear = getCurrentYear();
            const targetYear =
              years.length > 0 && !years.includes(activeYearRef.current)
                ? years[0]
                : activeYearRef.current;
            const records = await repository.loadYear(targetYear);
            if (reqId === loadRequestIdRef.current) {
              dispatch({
                type: 'REFRESH_RECORDS',
                records,
                years,
                requestedYear: targetYear,
                fallbackYear,
              });
            }
          }
        }

        notifications.show({ title: 'Updated', message: 'Thought record updated.', color: 'green' });
      } catch (err) {
        handleError(err);
      }
    },
    [repository, handleError]
  );

  const deleteRecord = useCallback(
    async (record: ThoughtRecord) => {
      if (!repository) return;
      try {
        await repository.remove(record);
        dispatch({ type: 'REMOVE_RECORD', id: record.id });

        const reqId = ++loadRequestIdRef.current;
        const years = await repository.listYears();
        if (reqId === loadRequestIdRef.current) {
          const fallbackYear = getCurrentYear();
          if (years.length > 0 && !years.includes(activeYearRef.current)) {
            const nextYear = years[0];
            const records = await repository.loadYear(nextYear);
            if (reqId === loadRequestIdRef.current) {
              dispatch({
                type: 'REFRESH_RECORDS',
                records,
                years,
                requestedYear: nextYear,
                fallbackYear,
              });
            }
          } else {
            dispatch({
              type: 'SET_YEARS',
              years,
              activeYear: years.length === 0 ? fallbackYear : activeYearRef.current,
            });
          }
        }
        notifications.show({ title: 'Deleted', message: 'Thought record deleted.', color: 'orange' });
      } catch (err) {
        handleError(err);
      }
    },
    [repository, handleError]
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

        const reqId = ++loadRequestIdRef.current;
        const years = await repository.listYears();
        if (reqId !== loadRequestIdRef.current) return;
        const fallbackYear = getCurrentYear();
        const targetYear =
          years.length > 0 && !years.includes(activeYearRef.current)
            ? years[0]
            : activeYearRef.current;
        const records = await repository.loadYear(targetYear);
        if (reqId !== loadRequestIdRef.current) return;
        dispatch({
          type: 'REFRESH_RECORDS',
          records,
          years,
          requestedYear: targetYear,
          fallbackYear,
        });
      } catch (err) {
        handleError(err);
      }
    },
    [repository, handleError]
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
