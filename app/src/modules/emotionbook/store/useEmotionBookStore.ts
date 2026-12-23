import { createContext, useContext } from 'react';
import type { DbErrorCode } from '../local/dbProtocol';
import type { EmotionBookRepository } from '../data/repository';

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

export interface EmotionBookStoreValue {
  mode: StoreMode;
  repository: EmotionBookRepository | null;
  error: StoreError | null;
  movedAway: boolean;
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
