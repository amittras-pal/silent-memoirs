import type { AgeIdentity } from '../../../lib/crypto';
import type { EmotionBookDriveGateway } from '../data/driveGateway';
import { clearLiveSyncState, getLiveSyncState, setLiveSyncState } from '../sync/liveState';
import { clearPrefs } from '../sync/prefs';
import { clearStatusBeacon } from '../sync/statusBeacon';
import type { BootstrapProgress, BootstrapResult } from '../sync/types';
import { bootstrapLocalStore } from './bootstrap';
import { dbClient, DbClientError, type EmotionBookDbClient } from './dbClient';
import { openLocalStoreOnce } from './openLocalStore';
import { isLocalStoreSupported, removeLocalStore } from './presence';

export interface EnrollLocalStoreArgs {
  pid: string;
  accountHash: string;
  identity: AgeIdentity;
  gateway: EmotionBookDriveGateway;
  ensureFreshToken?: () => Promise<void>;
  client?: EmotionBookDbClient;
  now?: () => number;
  onProgress?: (progress: BootstrapProgress) => void;
  onPersistGranted?: () => void;
}

export interface EnrollLocalStoreResult {
  persisted: boolean;
  bootstrap: BootstrapResult;
}

const PERSIST_REQUEST_TIMEOUT_MS = 2000;

async function requestPersistentStorage(onPersistGranted?: () => void): Promise<boolean> {
  if (typeof navigator === 'undefined') {
    return false;
  }
  try {
    if (typeof navigator.storage?.persisted === 'function' && (await navigator.storage.persisted())) {
      return true;
    }
  } catch {
    // Proceed to persist() attempt.
  }
  if (typeof navigator.storage?.persist !== 'function') {
    return false;
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  try {
    // Firefox shows a non-modal permission prompt whose promise stays pending if unanswered.
    const persistPromise = navigator.storage.persist().catch(() => false);
    void persistPromise.then((granted) => {
      if (timedOut && granted) {
        onPersistGranted?.();
      }
    });
    const timeoutPromise = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(false);
      }, PERSIST_REQUEST_TIMEOUT_MS);
    });
    return await Promise.race([persistPromise, timeoutPromise]);
  } catch {
    return false;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export async function removeLocalStoreData(
  pid: string,
  client: EmotionBookDbClient = dbClient
): Promise<void> {
  if ((client.isOpen || client.isStarted) && client.pid === pid) {
    await client.call({ kind: 'wipe' });
  } else if (typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function') {
    await navigator.locks.request(`sm-eb-db-${pid}`, { ifAvailable: true }, async (lock) => {
      if (!lock) {
        if (getLiveSyncState(pid).syncing) {
          throw new DbClientError(
            'LOCKED_BY_OTHER_TAB',
            'EmotionBook is currently syncing. Wait for sync to finish before removing local data.'
          );
        }
        throw new DbClientError(
          'LOCKED_BY_OTHER_TAB',
          'EmotionBook is open in another tab or busy. Close other tabs or wait a moment before removing local data.'
        );
      }
      await removeLocalStore(pid);
    });
  } else {
    await removeLocalStore(pid);
  }

  clearStatusBeacon(pid);
  clearPrefs(pid);
  clearLiveSyncState(pid);
}

export async function enrollLocalStore(
  args: EnrollLocalStoreArgs
): Promise<EnrollLocalStoreResult> {
  if (!isLocalStoreSupported()) {
    throw new DbClientError(
      'UNSUPPORTED',
      'This browser does not support encrypted local storage.'
    );
  }

  const client = args.client ?? dbClient;
  const persisted = await requestPersistentStorage(args.onPersistGranted);

  if (!(client.isOpen && client.pid === args.pid)) {
    const opened = await openLocalStoreOnce({
      pid: args.pid,
      accountHash: args.accountHash,
      identity: args.identity,
      client,
    });
    if (opened.created) {
      await client.call({ kind: 'setKv', key: 'bootstrap_state', value: 'pending' });
      setLiveSyncState(args.pid, {
        open: true,
        bootstrapComplete: false,
        schemaVersion: opened.schemaVersion,
      });
    } else {
      setLiveSyncState(args.pid, { open: true, schemaVersion: opened.schemaVersion });
    }
  }

  const bootstrap = await bootstrapLocalStore(
    {
      gateway: args.gateway,
      identity: args.identity,
      db: client,
      pid: args.pid,
      ensureFreshToken: args.ensureFreshToken,
      now: args.now,
    },
    args.onProgress
  );

  return { persisted, bootstrap };
}

export async function cancelEnrollment(
  pid: string,
  client: EmotionBookDbClient = dbClient
): Promise<void> {
  await removeLocalStoreData(pid, client);
}
