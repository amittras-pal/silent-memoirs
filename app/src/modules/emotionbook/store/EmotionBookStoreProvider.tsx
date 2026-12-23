import { notifications } from '@mantine/notifications';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useSessionManager } from '../../../components/SessionManager';
import { ensureFreshGoogleToken } from '../../../lib/sessionToken';
import { useAppContext } from '../../../contexts/AppContext';
import { computeAccountHash } from '../../../lib/devicePartition';
import { UnauthorizedError } from '../../../lib/storage';
import { createGoogleDriveGateway } from '../data/driveGateway';
import { DriveEmotionBookRepository } from '../data/driveRepository';
import { LocalEmotionBookRepository } from '../data/localRepository';
import type { EmotionBookRepository } from '../data/repository';
import { bootstrapLocalStore } from '../local/bootstrap';
import { dbClient, DbClientError } from '../local/dbClient';
import { cancelEnrollment, enrollLocalStore, removeLocalStoreData } from '../local/enrollment';
import { deriveDbKey } from '../local/keys';
import { openLocalStoreOnce } from '../local/openLocalStore';
import { inspectLocalStore, isLocalStoreSupported } from '../local/presence';
import { getLiveSyncState, setLiveSyncState } from '../sync/liveState';
import { clearStatusBeacon, markUnsynced, readStatusBeacon, writeStatusBeacon } from '../sync/statusBeacon';
import type { BootstrapProgress } from '../sync/types';
import {
  EmotionBookStoreContext,
  type DataClearedInfo,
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

function toStoreError(err: unknown): StoreError {
  if (err instanceof UnauthorizedError) {
    return { code: 'INTERNAL', message: 'Google Drive session expired. Please reconnect.' };
  }
  if (err instanceof DbClientError) {
    return { code: err.code, message: err.message };
  }
  const errName = err instanceof Error ? err.name : 'unknown';
  console.error(`EmotionBook store error (${errName}).`);
  return { code: 'INTERNAL', message: 'Failed to open local EmotionBook store.' };
}

export function EmotionBookStoreProvider({ children }: { children: ReactNode }) {
  const { storage, vaultManager, userProfile, devicePartitionId, handleAuthFailure } =
    useAppContext();
  const { triggerRefresh } = useSessionManager();
  const identity = vaultManager?.identity ?? null;
  const userSub = userProfile?.sub ?? null;
  const isSupported = isLocalStoreSupported();

  const [refreshNonce, setRefreshNonce] = useState(0);
  const [enrollProgress, setEnrollProgress] = useState<BootstrapProgress | null>(null);
  const [persistDenied, setPersistDenied] = useState(false);
  const [dataCleared, setDataCleared] = useState<DataClearedInfo | null>(null);
  const [resolved, setResolved] = useState<ResolvedStoreState>(() => ({
    key: devicePartitionId,
    mode:
      devicePartitionId &&
      dbClient.isOpen &&
      dbClient.pid === devicePartitionId &&
      getLiveSyncState(devicePartitionId).bootstrapComplete === true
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
    const unsubMovedAway = dbClient.onMovedAway(() => {
      if (!mountedRef.current) return;
      runIdRef.current++;
      setResolved({
        key: devicePartitionId,
        mode: 'other-tab',
        error: null,
        movedAway: true,
      });
    });
    const unsubUnexpectedClose = dbClient.onUnexpectedClose?.(() => {
      if (!mountedRef.current) return;
      setRefreshNonce((n) => n + 1);
    });
    return () => {
      unsubMovedAway();
      unsubUnexpectedClose?.();
    };
  }, [devicePartitionId]);

  useEffect(() => {
    if (!persistDenied || typeof window === 'undefined') return;
    const checkPersisted = () => {
      if (typeof navigator === 'undefined' || typeof navigator.storage?.persisted !== 'function') {
        return;
      }
      void navigator.storage
        .persisted()
        .then((granted) => {
          if (granted && mountedRef.current) {
            setPersistDenied(false);
          }
        })
        .catch(() => {
          // Ignore persisted() query errors.
        });
    };
    window.addEventListener('focus', checkPersisted);
    return () => window.removeEventListener('focus', checkPersisted);
  }, [persistDenied]);

  const ensureFreshToken = useCallback(async () => {
    if (!storage) return;
    await ensureFreshGoogleToken(storage, triggerRefresh);
  }, [storage, triggerRefresh]);

  const gateway = useMemo(() => {
    if (!storage) return null;
    return createGoogleDriveGateway(storage);
  }, [storage]);

  const driveRepository = useMemo(() => {
    if (!gateway || !identity) return null;
    return new DriveEmotionBookRepository(gateway, identity);
  }, [gateway, identity]);

  const localRepository = useMemo(() => {
    return new LocalEmotionBookRepository({
      client: dbClient,
      onMutated: (at) => {
        if (!devicePartitionId) return;
        markUnsynced(devicePartitionId, at);
        void dbClient
          .call({ kind: 'getSyncSummary' })
          .then((summary) => {
            setLiveSyncState(devicePartitionId, { unsyncedCount: summary.unsyncedCount });
          })
          .catch(() => {
            // Ignore if worker shut down mid-refresh.
          });
      },
    });
  }, [devicePartitionId]);

  const liveBootstrapComplete = devicePartitionId
    ? getLiveSyncState(devicePartitionId).bootstrapComplete === true
    : false;

  const alreadyOpenForPid =
    Boolean(devicePartitionId) &&
    dbClient.isOpen &&
    dbClient.pid === devicePartitionId &&
    liveBootstrapComplete &&
    !(resolved.key === devicePartitionId && resolved.movedAway) &&
    !(
      resolved.key === devicePartitionId &&
      (resolved.mode === 'enrolling' || resolved.mode === 'enroll-failed')
    );

  const syncSummaryToBeacon = useCallback(async (pid: string) => {
    const summary = await dbClient.call({ kind: 'getSyncSummary' });
    setLiveSyncState(pid, {
      open: true,
      bootstrapComplete: summary.bootstrapState === 'complete',
      unsyncedCount: summary.unsyncedCount,
    });
    if (!readStatusBeacon(pid) && summary.bootstrapState === 'complete') {
      writeStatusBeacon(pid, {
        enrolled: true,
        lastSyncAt: summary.lastSyncAt,
        unsyncedSince: summary.unsyncedSince,
        lastError: summary.lastError,
      });
    }
    return summary;
  }, []);

  const notifyAndRecoverAuth = useCallback(
    (err: UnauthorizedError) => {
      notifications.show({
        title: 'Session expired',
        message: 'Google Drive session expired. Please reconnect.',
        color: 'red',
      });
      handleAuthFailure(err);
    },
    [handleAuthFailure]
  );

  useEffect(() => {
    if (!storage || !gateway || !identity || !isSupported || !devicePartitionId || !userSub) {
      return;
    }

    let cancelled = false;
    const runId = ++runIdRef.current;

    const resumeBootstrapIfNeeded = async () => {
      const summary = await syncSummaryToBeacon(devicePartitionId);
      if (cancelled || runId !== runIdRef.current) return false;

      if (summary.bootstrapState !== 'complete') {
        setEnrollProgress({ done: 0, total: 0 });
        setResolved({
          key: devicePartitionId,
          mode: 'enrolling',
          error: null,
          movedAway: false,
        });
        try {
          await bootstrapLocalStore(
            {
              gateway,
              identity,
              db: dbClient,
              pid: devicePartitionId,
              ensureFreshToken,
            },
            (progress) => {
              if (!cancelled && runId === runIdRef.current) {
                setEnrollProgress(progress);
              }
            }
          );
        } catch (bootstrapErr) {
          if (cancelled || runId !== runIdRef.current) return false;
          if (bootstrapErr instanceof UnauthorizedError) {
            notifyAndRecoverAuth(bootstrapErr);
            return false;
          }
          setResolved({
            key: devicePartitionId,
            mode: 'enroll-failed',
            error: toStoreError(bootstrapErr),
            movedAway: false,
          });
          return false;
        }
        if (cancelled || runId !== runIdRef.current) return false;
        setEnrollProgress(null);
      }

      return true;
    };

    const resolve = async () => {
      try {
        if (dbClient.isOpen && dbClient.pid === devicePartitionId) {
          if (getLiveSyncState(devicePartitionId).bootstrapComplete !== true) {
            setResolved({
              key: devicePartitionId,
              mode: 'opening',
              error: null,
              movedAway: false,
            });
          }
          const ready = await resumeBootstrapIfNeeded();
          if (!ready || cancelled || runId !== runIdRef.current) return;
          setResolved({
            key: devicePartitionId,
            mode: 'ready',
            error: null,
            movedAway: false,
          });
          return;
        }

        const inspection = await inspectLocalStore(devicePartitionId);
        if (cancelled || runId !== runIdRef.current) return;

        if (inspection.status === 'corrupt') {
          setResolved({
            key: devicePartitionId,
            mode: 'error',
            error: {
              code: 'STORE_CORRUPT',
              message:
                'The EmotionBook copy on this device is corrupted or incomplete and cannot be opened.',
            },
            movedAway: false,
          });
          return;
        }

        if (inspection.status === 'missing') {
          const beacon = readStatusBeacon(devicePartitionId);
          if (beacon?.enrolled) {
            setDataCleared({ unsyncedSince: beacon.unsyncedSince });
            clearStatusBeacon(devicePartitionId);
          }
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

        await openLocalStoreOnce({
          pid: devicePartitionId,
          accountHash,
          identity,
          client: dbClient,
        });
        if (cancelled || runId !== runIdRef.current) return;

        const ready = await resumeBootstrapIfNeeded();
        if (!ready || cancelled || runId !== runIdRef.current) return;

        setResolved({
          key: devicePartitionId,
          mode: 'ready',
          error: null,
          movedAway: false,
        });
      } catch (err) {
        if (cancelled || runId !== runIdRef.current) return;

        if (err instanceof UnauthorizedError) {
          notifyAndRecoverAuth(err);
          return;
        }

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
  }, [
    storage,
    gateway,
    identity,
    isSupported,
    devicePartitionId,
    userSub,
    refreshNonce,
    ensureFreshToken,
    syncSummaryToBeacon,
    notifyAndRecoverAuth,
  ]);

  const takeOver = useCallback(async () => {
    if (!devicePartitionId || !userSub || !identity || !gateway) return;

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
      const opened = await dbClient.open(dbKey);
      setLiveSyncState(devicePartitionId, { open: true, schemaVersion: opened.schemaVersion });
      if (!mountedRef.current || runId !== runIdRef.current) return;

      const summary = await syncSummaryToBeacon(devicePartitionId);
      if (!mountedRef.current || runId !== runIdRef.current) return;

      if (summary.bootstrapState !== 'complete') {
        setEnrollProgress({ done: 0, total: 0 });
        setResolved({
          key: devicePartitionId,
          mode: 'enrolling',
          error: null,
          movedAway: false,
        });
        try {
          await bootstrapLocalStore(
            {
              gateway,
              identity,
              db: dbClient,
              pid: devicePartitionId,
              ensureFreshToken,
            },
            (progress) => {
              if (mountedRef.current && runId === runIdRef.current) {
                setEnrollProgress(progress);
              }
            }
          );
        } catch (bootstrapErr) {
          if (!mountedRef.current || runId !== runIdRef.current) return;
          if (bootstrapErr instanceof UnauthorizedError) {
            notifyAndRecoverAuth(bootstrapErr);
            return;
          }
          setResolved({
            key: devicePartitionId,
            mode: 'enroll-failed',
            error: toStoreError(bootstrapErr),
            movedAway: false,
          });
          return;
        }
        if (!mountedRef.current || runId !== runIdRef.current) return;
        setEnrollProgress(null);
      }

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
  }, [
    devicePartitionId,
    userSub,
    identity,
    gateway,
    ensureFreshToken,
    syncSummaryToBeacon,
    notifyAndRecoverAuth,
  ]);

  const refresh = useCallback(async () => {
    setRefreshNonce((n) => n + 1);
  }, []);

  const enroll = useCallback(async () => {
    if (!devicePartitionId || !userSub || !identity || !gateway) return;

    const runId = ++runIdRef.current;
    setEnrollProgress({ done: 0, total: 0 });
    setResolved({
      key: devicePartitionId,
      mode: 'enrolling',
      error: null,
      movedAway: false,
    });

    try {
      const accountHash = await computeAccountHash(userSub);
      if (!mountedRef.current || runId !== runIdRef.current) return;

      const result = await enrollLocalStore({
        pid: devicePartitionId,
        accountHash,
        identity,
        gateway,
        ensureFreshToken,
        client: dbClient,
        onProgress: (progress) => {
          if (mountedRef.current && runId === runIdRef.current) {
            setEnrollProgress(progress);
          }
        },
        onPersistGranted: () => {
          if (mountedRef.current) {
            setPersistDenied(false);
          }
        },
      });
      if (!mountedRef.current || runId !== runIdRef.current) return;

      setPersistDenied(!result.persisted);
      setDataCleared(null);
      setEnrollProgress(null);
      setResolved({
        key: devicePartitionId,
        mode: 'ready',
        error: null,
        movedAway: false,
      });
      notifications.show({
        title: 'EmotionBook ready',
        message: 'EmotionBook is now stored on this device.',
        color: 'green',
      });
    } catch (err) {
      if (!mountedRef.current || runId !== runIdRef.current) return;

      if (err instanceof UnauthorizedError) {
        setEnrollProgress(null);
        notifyAndRecoverAuth(err);
        return;
      }

      if (err instanceof DbClientError && err.code === 'STORE_CORRUPT') {
        setEnrollProgress(null);
        setResolved({
          key: devicePartitionId,
          mode: 'error',
          error: toStoreError(err),
          movedAway: false,
        });
        return;
      }

      if (err instanceof DbClientError && err.code === 'LOCKED_BY_OTHER_TAB') {
        setEnrollProgress(null);
        setResolved({
          key: devicePartitionId,
          mode: 'other-tab',
          error: null,
          movedAway: false,
        });
        return;
      }

      if (err instanceof DbClientError && err.code === 'UNSUPPORTED') {
        setEnrollProgress(null);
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
        mode: 'enroll-failed',
        error: toStoreError(err),
        movedAway: false,
      });
    }
  }, [devicePartitionId, userSub, identity, gateway, ensureFreshToken, notifyAndRecoverAuth]);

  const cancelEnroll = useCallback(async () => {
    if (!devicePartitionId) return;
    runIdRef.current++;
    try {
      await cancelEnrollment(devicePartitionId, dbClient);
    } catch (err) {
      if (err instanceof DbClientError && err.code === 'LOCKED_BY_OTHER_TAB') {
        setEnrollProgress(null);
        setResolved({
          key: devicePartitionId,
          mode: 'other-tab',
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
      return;
    }

    if (!mountedRef.current) return;
    setEnrollProgress(null);
    setPersistDenied(false);
    setResolved({
      key: devicePartitionId,
      mode: 'not-enrolled',
      error: null,
      movedAway: false,
    });
  }, [devicePartitionId]);

  const dismissPersistDenied = useCallback(() => {
    setPersistDenied(false);
  }, []);

  const dismissDataCleared = useCallback(() => {
    setDataCleared(null);
  }, []);

  const removeFromDevice = useCallback(async () => {
    if (!devicePartitionId) return;
    runIdRef.current++;
    await removeLocalStoreData(devicePartitionId, dbClient);
    if (!mountedRef.current) return;
    setEnrollProgress(null);
    setPersistDenied(false);
    setDataCleared(null);
    setResolved({
      key: devicePartitionId,
      mode: 'not-enrolled',
      error: null,
      movedAway: false,
    });
  }, [devicePartitionId]);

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
      enrollProgress,
      persistDenied,
      dataCleared,
      dismissPersistDenied,
      dismissDataCleared,
      enroll,
      cancelEnroll,
      takeOver,
      removeFromDevice,
      refresh,
    }),
    [
      mode,
      repository,
      error,
      movedAway,
      enrollProgress,
      persistDenied,
      dataCleared,
      dismissPersistDenied,
      dismissDataCleared,
      enroll,
      cancelEnroll,
      takeOver,
      removeFromDevice,
      refresh,
    ]
  );

  return (
    <EmotionBookStoreContext.Provider value={value}>
      {children}
    </EmotionBookStoreContext.Provider>
  );
}
