import type { ThoughtRecord } from './types';

export interface EmotionBookState {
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

export type EmotionBookAction =
  | { type: 'INIT_START' }
  | { type: 'SET_LOADING'; loading: boolean }
  | { type: 'SET_YEARS'; years: string[]; activeYear: string }
  | { type: 'SET_RECORDS'; records: ThoughtRecord[]; year: string; resetPage?: boolean }
  | { type: 'UPSERT_RECORD'; record: ThoughtRecord }
  | { type: 'REMOVE_RECORD'; id: string; years?: string[] }
  | {
      type: 'REFRESH_RECORDS';
      records: ThoughtRecord[];
      years: string[];
      requestedYear: string;
      fallbackYear: string;
    }
  | { type: 'SET_VIEW_MODE'; mode: 'summary' | 'list' | 'calendar' }
  | { type: 'SET_PAGE'; page: number }
  | { type: 'SET_PAGE_SIZE'; pageSize: number }
  | { type: 'SET_CALENDAR_MONTH'; month: Date }
  | { type: 'SET_SELECTED_DAY'; day: Date | null };

export function createInitialEmotionBookState(
  initialYear: string = String(new Date().getFullYear())
): EmotionBookState {
  return {
    records: [],
    availableYears: [],
    activeYear: initialYear,
    loading: true,
    viewMode: 'summary',
    page: 1,
    pageSize: 10,
    calendarMonth: new Date(),
    selectedDay: null,
  };
}

function addYearSorted(years: string[], year: string): string[] {
  if (years.includes(year)) return years;
  return [...years, year].sort((a, b) => Number(b) - Number(a));
}

function sortNewestFirst(records: ThoughtRecord[]): ThoughtRecord[] {
  return [...records].sort((a, b) => b.dateTime.getTime() - a.dateTime.getTime());
}

function clampPage(page: number, recordCount: number, pageSize: number): number {
  const totalPages = Math.max(1, Math.ceil(recordCount / pageSize));
  return Math.min(Math.max(1, page), totalPages);
}

export function emotionBookReducer(
  state: EmotionBookState,
  action: EmotionBookAction
): EmotionBookState {
  switch (action.type) {
    case 'INIT_START':
      return { ...state, loading: true };
    case 'SET_LOADING':
      return { ...state, loading: action.loading };
    case 'SET_YEARS':
      return { ...state, availableYears: action.years, activeYear: action.activeYear };
    case 'SET_RECORDS': {
      const nextPage =
        action.resetPage === false
          ? clampPage(state.page, action.records.length, state.pageSize)
          : 1;
      return {
        ...state,
        records: action.records,
        activeYear: action.year,
        loading: false,
        page: nextPage,
      };
    }
    case 'UPSERT_RECORD': {
      const recordYear = String(action.record.dateTime.getFullYear());
      const availableYears = addYearSorted(state.availableYears, recordYear);
      const remaining = state.records.filter((r) => r.id !== action.record.id);
      const nextRecords =
        recordYear === state.activeYear
          ? sortNewestFirst([action.record, ...remaining])
          : remaining;
      return {
        ...state,
        availableYears,
        records: nextRecords,
        page: clampPage(state.page, nextRecords.length, state.pageSize),
      };
    }
    case 'REMOVE_RECORD': {
      const nextRecords = state.records.filter((r) => r.id !== action.id);
      const availableYears = action.years ?? state.availableYears;
      let activeYear = state.activeYear;
      if (action.years && nextRecords.length === 0 && !action.years.includes(activeYear)) {
        activeYear = action.years.length > 0 ? action.years[0] : activeYear;
      }
      return {
        ...state,
        records: nextRecords,
        availableYears,
        activeYear,
        page: clampPage(state.page, nextRecords.length, state.pageSize),
      };
    }
    case 'REFRESH_RECORDS': {
      const shouldAdoptRequested =
        action.years.length > 0 &&
        !action.years.includes(state.activeYear) &&
        action.requestedYear === action.years[0];

      if (shouldAdoptRequested) {
        return {
          ...state,
          availableYears: action.years,
          activeYear: action.requestedYear,
          records: action.records,
          loading: false,
          page: 1,
        };
      }

      if (action.requestedYear === state.activeYear) {
        return {
          ...state,
          availableYears: action.years,
          records: action.records,
          loading: false,
          page: clampPage(state.page, action.records.length, state.pageSize),
        };
      }

      if (action.years.length === 0) {
        return {
          ...state,
          availableYears: [],
          activeYear: action.fallbackYear,
          records: [],
          loading: false,
          page: 1,
        };
      }

      // User switched to another year while the refresh was in flight; only update year list.
      return { ...state, availableYears: action.years };
    }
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
