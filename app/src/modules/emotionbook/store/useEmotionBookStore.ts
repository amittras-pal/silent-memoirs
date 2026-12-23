import { createContext, useContext } from 'react';
import type { EmotionBookRepository } from '../data/repository';
import type { DbErrorCode } from '../local/dbProtocol';
import type { BootstrapProgress } from '../sync/types';

export type StoreMode =
  | 'checking'
  | 'unsupported'
  | 'not-enrolled'
  | 'opening'
  | 'enrolling'
  | 'enroll-failed'
  | 'ready'
  | 'other-tab'
  | 'error';

export interface StoreError {
  code: DbErrorCode;
  message: string;
}

export interface DataClearedInfo {
  unsyncedSince: number | null;
}

export interface EmotionBookStoreValue {
  mode: StoreMode;
  repository: EmotionBookRepository | null;
  error: StoreError | null;
  movedAway: boolean;
  enrollProgress: BootstrapProgress | null;
  persistDenied: boolean;
  dataCleared: DataClearedInfo | null;
  dismissPersistDenied: () => void;
  dismissDataCleared: () => void;
  enroll: () => Promise<void>;
  cancelEnroll: () => Promise<void>;
  takeOver: () => Promise<void>;
  removeFromDevice: () => Promise<void>;
  refresh: () => Promise<void>;
}

export const EmotionBookStoreContext = createContext<EmotionBookStoreValue | null>(null);

export function useEmotionBookStore(): EmotionBookStoreValue {
  const ctx = useContext(EmotionBookStoreContext);
  if (!ctx) {
    throw new Error('useEmotionBookStore must be used within EmotionBookStoreProvider');
  }
  return ctx;
}
