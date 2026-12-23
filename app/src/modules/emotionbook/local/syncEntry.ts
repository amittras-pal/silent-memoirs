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

export async function syncEmotionBookNow(
  args: SyncNowArgs,
  onProgress?: (progress: SyncProgress) => void
): Promise<SyncReport> {
  const [{ dbClient }, { openLocalStore }, { createGoogleDriveGateway }, { syncEmotionBook }] =
    await Promise.all([
      import('./dbClient'),
      import('./openLocalStore'),
      import('../data/driveGateway'),
      import('./syncEngine'),
    ]);

  const gateway = createGoogleDriveGateway(args.storage);

  if (!(dbClient.isOpen && dbClient.pid === args.pid)) {
    const accountHash = await resolveAccountHash(args);
    await openLocalStore({
      pid: args.pid,
      accountHash,
      identity: args.identity,
      client: dbClient,
    });
  }

  const summary = await dbClient.call({ kind: 'getSyncSummary' });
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
