import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useAppContext } from '../../../contexts/AppContext';
import type { AgeIdentity } from '../../../lib/crypto';
import { computeAccountHash } from '../../../lib/devicePartition';
import { createGoogleDriveGateway } from '../data/driveGateway';
import { DriveEmotionBookRepository } from '../data/driveRepository';
import { LocalEmotionBookRepository } from '../data/localRepository';
import type { EmotionBookRepository } from '../data/repository';
import { dbClient, DbClientError } from '../local/dbClient';
import { deriveDbKey } from '../local/keys';
import { openLocalStore, type OpenLocalStoreResult } from '../local/openLocalStore';
import { hasLocalStore, isLocalStoreSupported } from '../local/presence';
import {
  EmotionBookStoreContext,
  type EmotionBookStoreValue,
  type StoreError,
  type StoreMode,
} from './useEmotionBookStore';

interface ResolvedStoreState {
  key: string | null;
  mode: StoreMode;
  error: StoreError | null;
  movedAway: boolean;
}

// Guard against overlapping openLocalStore calls (e.g. React 19 StrictMode remounts).
let inFlightOpen: { pid: string; promise: Promise<OpenLocalStoreResult> } | null = null;

function openStoreOnce(
  pid: string,
  accountHash: string,
  identity: AgeIdentity
): Promise<OpenLocalStoreResult> {
  if (inFlightOpen && inFlightOpen.pid === pid) {
    return inFlightOpen.promise;
  }
  const promise = openLocalStore({ pid, accountHash, identity }).finally(() => {
    if (inFlightOpen && inFlightOpen.promise === promise) {
      inFlightOpen = null;
    }
  });
  inFlightOpen = { pid, promise };
  return promise;
}

function toStoreError(err: unknown): StoreError {
  if (err instanceof DbClientError) {
    return { code: err.code, message: err.message };
  }
  return { code: 'INTERNAL', message: 'Failed to open local EmotionBook store.' };
}

export function EmotionBookStoreProvider({ children }: { children: ReactNode }) {
  const { storage, vaultManager, userProfile, devicePartitionId } = useAppContext();
  const identity = vaultManager?.identity ?? null;
  const userSub = userProfile?.sub ?? null;
  const isSupported = isLocalStoreSupported();

  const [refreshNonce, setRefreshNonce] = useState(0);
  const [resolved, setResolved] = useState<ResolvedStoreState>(() => ({
    key: devicePartitionId,
    mode:
      devicePartitionId && dbClient.isOpen && dbClient.pid === devicePartitionId
        ? 'ready'
        : 'checking',
    error: null,
    movedAway: false,
  }));

  const mountedRef = useRef(true);
  const runIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    return dbClient.onMovedAway(() => {
      if (!mountedRef.current) return;
      runIdRef.current++;
      setResolved({
        key: devicePartitionId,
        mode: 'other-tab',
        error: null,
        movedAway: true,
      });
    });
  }, [devicePartitionId]);

  const driveRepository = useMemo(() => {
    if (!storage || !identity) return null;
    return new DriveEmotionBookRepository(createGoogleDriveGateway(storage), identity);
  }, [storage, identity]);

  // WP9 will pass statusBeacon.markUnsynced(pid, at) via onMutated here.
  const localRepository = useMemo(() => {
    return new LocalEmotionBookRepository({ client: dbClient });
  }, []);

  const alreadyOpenForPid =
    Boolean(devicePartitionId) &&
    dbClient.isOpen &&
    dbClient.pid === devicePartitionId &&
    !(resolved.key === devicePartitionId && resolved.movedAway);

  useEffect(() => {
    if (!storage || !identity || !isSupported || !devicePartitionId || !userSub) {
      return;
    }

    if (dbClient.isOpen && dbClient.pid === devicePartitionId) {
      return;
    }

    let cancelled = false;
    const runId = ++runIdRef.current;

    const resolve = async () => {
      try {
        const exists = await hasLocalStore(devicePartitionId);
        if (cancelled || runId !== runIdRef.current) return;

        if (!exists) {
          setResolved({
            key: devicePartitionId,
            mode: 'not-enrolled',
            error: null,
            movedAway: false,
          });
          return;
        }

        setResolved({
          key: devicePartitionId,
          mode: 'opening',
          error: null,
          movedAway: false,
        });

        const accountHash = await computeAccountHash(userSub);
        if (cancelled || runId !== runIdRef.current) return;

        await openStoreOnce(devicePartitionId, accountHash, identity);
        if (cancelled || runId !== runIdRef.current) return;

        // WP7 will check bootstrap_state here and resume incomplete downloads before marking ready.
        setResolved({
          key: devicePartitionId,
          mode: 'ready',
          error: null,
          movedAway: false,
        });
      } catch (err) {
        if (cancelled || runId !== runIdRef.current) return;

        if (err instanceof DbClientError && err.code === 'LOCKED_BY_OTHER_TAB') {
          setResolved({
            key: devicePartitionId,
            mode: 'other-tab',
            error: null,
            movedAway: false,
          });
          return;
        }

        if (err instanceof DbClientError && err.code === 'UNSUPPORTED') {
          setResolved({
            key: devicePartitionId,
            mode: 'unsupported',
            error: null,
            movedAway: false,
          });
          return;
        }

        setResolved({
          key: devicePartitionId,
          mode: 'error',
          error: toStoreError(err),
          movedAway: false,
        });
      }
    };

    void resolve();

    return () => {
      cancelled = true;
    };
  }, [storage, identity, isSupported, devicePartitionId, userSub, refreshNonce]);

  const takeOver = useCallback(async () => {
    if (!devicePartitionId || !userSub || !identity) return;

    const runId = ++runIdRef.current;
    setResolved({
      key: devicePartitionId,
      mode: 'opening',
      error: null,
      movedAway: false,
    });

    let dbKey: Uint8Array | null = null;
    try {
      const accountHash = await computeAccountHash(userSub);
      if (!mountedRef.current || runId !== runIdRef.current) return;

      const started = await dbClient.requestTakeover(devicePartitionId, accountHash);
      if (!mountedRef.current || runId !== runIdRef.current) {
        await dbClient.shutdown('takeover');
        return;
      }

      dbKey = await deriveDbKey(identity.secretKey, started.salt, devicePartitionId);
      await dbClient.open(dbKey);
      if (!mountedRef.current || runId !== runIdRef.current) return;

      setResolved({
        key: devicePartitionId,
        mode: 'ready',
        error: null,
        movedAway: false,
      });
    } catch (err) {
      if (dbKey) {
        try {
          dbKey.fill(0);
        } catch {
          // Buffer may already be detached after transfer
        }
      }
      if (!mountedRef.current || runId !== runIdRef.current) return;

      if (err instanceof DbClientError && err.code === 'LOCKED_BY_OTHER_TAB') {
        setResolved({
          key: devicePartitionId,
          mode: 'other-tab',
          error: null,
          movedAway: false,
        });
        return;
      }

      await dbClient.shutdown('open-failed');
      if (!mountedRef.current || runId !== runIdRef.current) return;

      setResolved({
        key: devicePartitionId,
        mode: 'error',
        error: toStoreError(err),
        movedAway: false,
      });
    }
  }, [devicePartitionId, userSub, identity]);

  const refresh = useCallback(async () => {
    setRefreshNonce((n) => n + 1);
  }, []);

  const enroll = useCallback(async () => {
    throw new Error('Device enrollment is implemented in WP7.');
  }, []);

  const cancelEnroll = useCallback(async () => {
    if (!devicePartitionId) return;
    setResolved({
      key: devicePartitionId,
      mode: 'not-enrolled',
      error: null,
      movedAway: false,
    });
  }, [devicePartitionId]);

  const removeFromDevice = useCallback(async () => {
    throw new Error('Local store removal is implemented in WP9.');
  }, []);

  let mode: StoreMode;
  let error: StoreError | null = null;
  let movedAway = false;

  if (!storage || !identity) {
    mode = 'checking';
  } else if (!isSupported) {
    mode = 'unsupported';
  } else if (alreadyOpenForPid) {
    mode = 'ready';
  } else if (resolved.key !== devicePartitionId) {
    mode = 'checking';
  } else {
    mode = resolved.mode;
    error = resolved.error;
    movedAway = resolved.movedAway;
  }

  const repository: EmotionBookRepository | null = useMemo(() => {
    if (mode === 'ready') return localRepository;
    if (mode === 'unsupported' || mode === 'not-enrolled') return driveRepository;
    return null;
  }, [mode, localRepository, driveRepository]);

  const value = useMemo<EmotionBookStoreValue>(
    () => ({
      mode,
      repository,
      error,
      movedAway,
      enroll,
      cancelEnroll,
      takeOver,
      removeFromDevice,
      refresh,
    }),
    [mode, repository, error, movedAway, enroll, cancelEnroll, takeOver, removeFromDevice, refresh]
  );

  return (
    <EmotionBookStoreContext.Provider value={value}>
      {children}
    </EmotionBookStoreContext.Provider>
  );
}
