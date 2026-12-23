import type { AgeIdentity } from '../../../lib/crypto';
import type { GoogleDriveStorage } from '../../../lib/storage';
import type { BootstrapProgress, BootstrapResult, SyncProgress, SyncReason, SyncReport } from '../sync/types';

export interface SyncNowArgs {
  storage: GoogleDriveStorage;
  identity: AgeIdentity;
  pid: string;
  accountHash?: string;
  userSub?: string;
  ensureFreshToken: () => Promise<void>;
  reason: SyncReason;
}

export interface EnrollNowArgs {
  storage: GoogleDriveStorage;
  identity: AgeIdentity;
  pid: string;
  userSub: string;
  ensureFreshToken: () => Promise<void>;
}

async function resolveAccountHash(args: { accountHash?: string; userSub?: string }): Promise<string> {
  if (args.accountHash) return args.accountHash;
  if (!args.userSub) {
    throw new Error('Missing Google account identifier for EmotionBook store.');
  }
  const { computeAccountHash } = await import('../../../lib/devicePartition');
  return computeAccountHash(args.userSub);
}

let inFlightSyncNow: { pid: string; promise: Promise<SyncReport> } | null = null;

async function runSyncEmotionBookNow(
  args: SyncNowArgs,
  onProgress?: (progress: SyncProgress) => void
): Promise<SyncReport> {
  const [
    { dbClient, DbClientError },
    { openLocalStoreOnce },
    { inspectLocalStore },
    { readStatusBeacon },
    { setLiveSyncState },
    { createGoogleDriveGateway },
    { syncEmotionBook },
  ] = await Promise.all([
    import('./dbClient'),
    import('./openLocalStore'),
    import('./presence'),
    import('../sync/statusBeacon'),
    import('../sync/liveState'),
    import('../data/driveGateway'),
    import('./syncEngine'),
  ]);

  const gateway = createGoogleDriveGateway(args.storage);

  if (!(dbClient.isOpen && dbClient.pid === args.pid)) {
    const inspection = await inspectLocalStore(args.pid);
    if (inspection.status === 'corrupt') {
      throw new DbClientError(
        'STORE_CORRUPT',
        'The local EmotionBook copy is corrupted and cannot be opened. Open EmotionBook or Settings to remove and set it up again.'
      );
    }
    if (inspection.status === 'missing' && readStatusBeacon(args.pid)?.enrolled === true) {
      throw new DbClientError(
        'DATA_CLEARED',
        'The local EmotionBook copy is no longer available on this device. Open EmotionBook to review and set it up again.'
      );
    }

    const accountHash = await resolveAccountHash(args);
    if (!(dbClient.isOpen && dbClient.pid === args.pid)) {
      const opened = await openLocalStoreOnce({
        pid: args.pid,
        accountHash,
        identity: args.identity,
        client: dbClient,
      });
      if (opened.created && readStatusBeacon(args.pid)?.enrolled === true) {
        try {
          await dbClient.call({ kind: 'wipe' });
        } catch {
          await dbClient.shutdown('open-failed');
        }
        throw new DbClientError(
          'DATA_CLEARED',
          'The local EmotionBook copy is no longer available on this device. Open EmotionBook to review and set it up again.'
        );
      }
    }
  }

  const summary = await dbClient.call({ kind: 'getSyncSummary' });
  setLiveSyncState(args.pid, {
    open: true,
    bootstrapComplete: summary.bootstrapState === 'complete',
    unsyncedCount: summary.unsyncedCount,
  });
  if (summary.bootstrapState !== 'complete') {
    const { bootstrapLocalStore } = await import('./bootstrap');
    await bootstrapLocalStore({
      gateway,
      identity: args.identity,
      db: dbClient,
      pid: args.pid,
      ensureFreshToken: args.ensureFreshToken,
    });
  }

  return syncEmotionBook(
    {
      gateway,
      identity: args.identity,
      db: dbClient,
      pid: args.pid,
      ensureFreshToken: args.ensureFreshToken,
    },
    { reason: args.reason },
    onProgress
  );
}

export function syncEmotionBookNow(
  args: SyncNowArgs,
  onProgress?: (progress: SyncProgress) => void
): Promise<SyncReport> {
  if (inFlightSyncNow && inFlightSyncNow.pid === args.pid) {
    return inFlightSyncNow.promise;
  }

  const prevInFlight = inFlightSyncNow;
  const promise = (async (): Promise<SyncReport> => {
    if (prevInFlight) {
      await prevInFlight.promise.catch(() => {
        // Wait for prior partition sync to settle before starting another.
      });
    }
    return runSyncEmotionBookNow(args, onProgress);
  })();

  const entry = { pid: args.pid, promise };
  inFlightSyncNow = entry;
  promise
    .finally(() => {
      if (inFlightSyncNow === entry) {
        inFlightSyncNow = null;
      }
    })
    .catch(() => {
      // Errors are surfaced to callers awaiting promise.
    });

  return promise;
}

export async function enrollLocalStoreNow(
  args: EnrollNowArgs,
  onProgress?: (progress: BootstrapProgress) => void
): Promise<{ persisted: boolean; bootstrap: BootstrapResult }> {
  const [{ computeAccountHash }, { createGoogleDriveGateway }, { enrollLocalStore }] =
    await Promise.all([
      import('../../../lib/devicePartition'),
      import('../data/driveGateway'),
      import('./enrollment'),
    ]);

  const accountHash = await computeAccountHash(args.userSub);
  const gateway = createGoogleDriveGateway(args.storage);

  return enrollLocalStore({
    pid: args.pid,
    accountHash,
    identity: args.identity,
    gateway,
    ensureFreshToken: args.ensureFreshToken,
    onProgress,
  });
}

export async function cancelEnrollmentNow(pid: string): Promise<void> {
  const { cancelEnrollment } = await import('./enrollment');
  await cancelEnrollment(pid);
}

export async function removeLocalStoreNow(pid: string): Promise<void> {
  const { removeLocalStoreData } = await import('./enrollment');
  await removeLocalStoreData(pid);
}
