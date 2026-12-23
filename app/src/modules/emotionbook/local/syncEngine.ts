import { decryptData, encryptData, type AgeIdentity } from '../../../lib/crypto';
import { UnauthorizedError } from '../../../lib/storage';
import {
  classifyFileName,
  parseRemoteFile,
  serializeMonthFile,
  TOMBSTONE_RETENTION_DAYS,
} from '../data/codec';
import type { EmotionBookDriveGateway, RemoteFileMeta } from '../data/driveGateway';
import { setLiveSyncState } from '../sync/liveState';
import { writeStatusBeacon } from '../sync/statusBeacon';
import type { SyncProgress, SyncReason, SyncReport } from '../sync/types';
import { DbClientError, type EmotionBookDbClient } from './dbClient';
import type { DriveFileRow } from './dbProtocol';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface SyncContext {
  gateway: EmotionBookDriveGateway;
  identity: AgeIdentity;
  db: EmotionBookDbClient;
  pid?: string;
  ensureFreshToken: () => Promise<void>;
  now?: () => number;
}

export type { SyncProgress, SyncReason, SyncReport };

interface InFlightSync {
  pid: string | undefined;
  listeners: Set<(progress: SyncProgress) => void>;
  promise: Promise<SyncReport>;
}

let inFlightSync: InFlightSync | null = null;

function sanitizeSyncError(err: unknown, fallback: string): string {
  if (err instanceof UnauthorizedError) {
    return 'Google Drive session expired. Please reconnect.';
  }
  if (err instanceof DbClientError) {
    return err.message;
  }
  if (err instanceof Error) {
    const msg = err.message;
    const statusMatch = /\b(403|404|429|5\d\d)\b/.exec(msg);
    if (statusMatch) {
      return `${fallback} (HTTP ${statusMatch[1]})`;
    }
    if (/network|fetch|failed to fetch/i.test(msg)) {
      return 'Network error while syncing with Google Drive.';
    }
  }
  return fallback;
}

function shouldPullRemote(known: DriveFileRow | undefined, remote: RemoteFileMeta): boolean {
  if (!known || known.state === 'trashed') return true;
  if (!known.md5 || !remote.md5Checksum) return true;
  return known.md5 !== remote.md5Checksum || known.fileId !== remote.id;
}

async function downloadAndParse(
  gateway: EmotionBookDriveGateway,
  identity: AgeIdentity,
  file: RemoteFileMeta
) {
  const bytes = await gateway.download(file);
  const json = await decryptData(identity.secretKey, bytes);
  return parseRemoteFile(file.name, json);
}

async function verifyLegacyMigrated(
  ctx: SyncContext,
  legacyMeta: RemoteFileMeta,
  legacyYear: string,
  listingByName: Map<string, RemoteFileMeta>,
  monthIdsCache: Map<string, Set<string>>
): Promise<boolean> {
  const legacyParsed = await downloadAndParse(ctx.gateway, ctx.identity, legacyMeta);
  if (legacyParsed.invalid > 0) {
    console.warn(
      `EmotionBook legacy file ${legacyMeta.name} has ${legacyParsed.invalid} invalid item(s).`
    );
  }

  const legacyIds = new Set(legacyParsed.rows.map((row) => row.id));
  if (legacyIds.size === 0) {
    return true;
  }

  const targetMonthNames = new Set<string>();
  const yearPrefix = `${legacyYear}-`;
  for (const name of listingByName.keys()) {
    const classified = classifyFileName(name);
    if (classified?.kind === 'month' && name.startsWith(yearPrefix)) {
      targetMonthNames.add(name);
    }
  }

  const localMonths = await ctx.db.call({
    kind: 'getRecordMonths',
    ids: Array.from(legacyIds),
  });
  for (const month of localMonths) {
    targetMonthNames.add(`${month}.age`);
  }

  const coveredIds = new Set<string>();
  for (const monthName of targetMonthNames) {
    let idsForMonth = monthIdsCache.get(monthName);
    if (!idsForMonth) {
      const monthMeta = listingByName.get(monthName);
      if (!monthMeta) {
        continue;
      }
      const parsedMonth = await downloadAndParse(ctx.gateway, ctx.identity, monthMeta);
      idsForMonth = new Set<string>();
      for (const row of parsedMonth.rows) {
        idsForMonth.add(row.id);
      }
      for (const tombstone of parsedMonth.tombstones) {
        idsForMonth.add(tombstone.id);
      }
      monthIdsCache.set(monthName, idsForMonth);
    }

    for (const id of idsForMonth) {
      coveredIds.add(id);
    }
  }

  for (const id of legacyIds) {
    if (!coveredIds.has(id)) {
      return false;
    }
  }

  return true;
}

async function persistSyncFailure(
  ctx: SyncContext,
  errorMessage: string
): Promise<void> {
  if (ctx.db.isOpen) {
    try {
      await ctx.db.call({ kind: 'setKv', key: 'last_sync_error', value: errorMessage });
      const summary = await ctx.db.call({ kind: 'getSyncSummary' });
      if (ctx.pid) {
        writeStatusBeacon(ctx.pid, {
          enrolled: true,
          unsyncedSince: summary.unsyncedSince,
          lastError: errorMessage,
        });
        setLiveSyncState(ctx.pid, {
          unsyncedCount: summary.unsyncedCount,
          syncing: false,
          progress: null,
        });
      }
      return;
    } catch {
      // Fall through to beacon-only update if DB is unavailable.
    }
  }

  if (ctx.pid) {
    writeStatusBeacon(ctx.pid, {
      enrolled: true,
      lastError: errorMessage,
    });
    setLiveSyncState(ctx.pid, {
      syncing: false,
      progress: null,
    });
  }
}

async function runSync(
  ctx: SyncContext,
  onProgress?: (progress: SyncProgress) => void
): Promise<SyncReport> {
  const clock = ctx.now ?? (() => Date.now());
  const startedAt = clock();
  const pulled: string[] = [];
  const uploaded: string[] = [];
  const trashed: string[] = [];
  let remoteWins = 0;

  const reportProgress = (progress: SyncProgress) => {
    if (ctx.pid) {
      setLiveSyncState(ctx.pid, { syncing: true, progress });
    }
    onProgress?.(progress);
  };

  if (ctx.pid) {
    setLiveSyncState(ctx.pid, { syncing: true, progress: { phase: 'list', done: 0, total: 1 } });
  }

  try {
    // Step 0: Token freshness
    await ctx.ensureFreshToken();

    // Step 1: List Drive folder
    reportProgress({ phase: 'list', done: 0, total: 1 });
    const listing = await ctx.gateway.list();
    const listingByName = new Map<string, RemoteFileMeta>();
    for (const file of listing) {
      if (classifyFileName(file.name)) {
        listingByName.set(file.name, file);
      }
    }
    reportProgress({ phase: 'list', done: 1, total: 1 });

    // Step 2: PULL changed or unknown remote files (months first, then legacy)
    const knownRows = await ctx.db.call({ kind: 'getDriveFiles' });
    const knownByName = new Map(knownRows.map((row) => [row.name, row]));

    const toPullMonths: RemoteFileMeta[] = [];
    const toPullLegacy: RemoteFileMeta[] = [];
    for (const file of listingByName.values()) {
      const classified = classifyFileName(file.name);
      if (!classified) continue;
      if (!shouldPullRemote(knownByName.get(file.name), file)) continue;
      if (classified.kind === 'month') {
        toPullMonths.push(file);
      } else {
        toPullLegacy.push(file);
      }
    }
    toPullMonths.sort((a, b) => a.name.localeCompare(b.name));
    toPullLegacy.sort((a, b) => a.name.localeCompare(b.name));
    const toPull = [...toPullMonths, ...toPullLegacy];

    const pullErrors: string[] = [];
    const failedPullMonths = new Set<string>();
    reportProgress({ phase: 'pull', done: 0, total: toPull.length });
    for (let i = 0; i < toPull.length; i++) {
      const file = toPull[i];
      try {
        const parsed = await downloadAndParse(ctx.gateway, ctx.identity, file);
        const mergeResult = await ctx.db.call({
          kind: 'mergeRemote',
          file: {
            name: file.name,
            id: file.id,
            md5: file.md5Checksum,
            kind: parsed.kind,
            partitionKey: parsed.partitionKey,
          },
          rows: parsed.rows,
          tombstones: parsed.tombstones,
          now: clock(),
        });
        pulled.push(file.name);
        remoteWins += mergeResult.replaced + mergeResult.tombstonesApplied;
        if (parsed.invalid > 0) {
          console.warn(
            `EmotionBook sync skipped ${parsed.invalid} invalid item(s) in ${file.name}.`
          );
        }
      } catch (err) {
        if (err instanceof UnauthorizedError || err instanceof DbClientError) {
          throw err;
        }
        const classified = classifyFileName(file.name);
        if (classified?.kind === 'month') {
          failedPullMonths.add(classified.partitionKey);
        }
        pullErrors.push(sanitizeSyncError(err, `Failed to pull ${file.name}.`));
      }
      reportProgress({ phase: 'pull', done: i + 1, total: toPull.length });
    }

    // Step 3: PUSH dirty months (priority ASC, month_key ASC from dbOps)
    const dirtyMonths = await ctx.db.call({ kind: 'getDirtyMonths' });
    let pushError: string | null = null;
    reportProgress({ phase: 'push', done: 0, total: dirtyMonths.length });

    for (let i = 0; i < dirtyMonths.length; i++) {
      const dirty = dirtyMonths[i];
      if (failedPullMonths.has(dirty.monthKey)) {
        reportProgress({ phase: 'push', done: i + 1, total: dirtyMonths.length });
        continue;
      }
      const fileName = `${dirty.monthKey}.age`;
      try {
        const currentNow = clock();
        const cutoff = currentNow - TOMBSTONE_RETENTION_DAYS * MS_PER_DAY;
        const snap = await ctx.db.call({
          kind: 'exportMonth',
          month: dirty.monthKey,
          tombstoneCutoff: cutoff,
        });

        if (snap.records.length === 0 && snap.tombstones.length === 0) {
          const trashTarget =
            listingByName.get(fileName) ??
            (snap.fileId
              ? {
                  name: fileName,
                  id: snap.fileId,
                  md5Checksum: null,
                  modifiedTime: '',
                  size: null,
                }
              : null);
          if (trashTarget) {
            await ctx.gateway.trash(trashTarget);
            listingByName.delete(fileName);
            trashed.push(fileName);
          }
          await ctx.db.call({ kind: 'forgetDriveFile', name: fileName });
          await ctx.db.call({
            kind: 'clearDirty',
            month: dirty.monthKey,
            snapshotSeq: snap.snapshotSeq,
          });
        } else {
          const json = serializeMonthFile(
            dirty.monthKey,
            snap.records,
            snap.tombstones,
            currentNow
          );
          const bytes = await encryptData(ctx.identity.publicKey, json);
          const meta = await ctx.gateway.upload(fileName, bytes);
          listingByName.set(fileName, meta);
          await ctx.db.call({
            kind: 'markMonthSynced',
            month: dirty.monthKey,
            fileId: meta.id,
            md5: meta.md5Checksum,
            snapshotSeq: snap.snapshotSeq,
          });
          uploaded.push(fileName);
        }
      } catch (err) {
        if (err instanceof UnauthorizedError || err instanceof DbClientError) {
          throw err;
        }
        pushError = sanitizeSyncError(err, `Failed to upload ${fileName}.`);
        break;
      }
      reportProgress({ phase: 'push', done: i + 1, total: dirtyMonths.length });
    }

    if (pushError !== null) {
      throw new Error(pushError);
    }

    if (pullErrors.length > 0) {
      const msg =
        pullErrors.length === 1
          ? pullErrors[0]
          : `Failed to pull ${pullErrors.length} file(s) from Google Drive.`;
      throw new Error(msg);
    }

    // Step 4: MIGRATE verified legacy year files
    const allDriveFiles = await ctx.db.call({ kind: 'getDriveFiles' });
    const remainingDirty = await ctx.db.call({ kind: 'getDirtyMonths' });
    const migrationCandidates = allDriveFiles.filter((file) => {
      if (file.kind !== 'legacy-year' || file.state !== 'active') return false;
      const yearPrefix = `${file.partitionKey}-`;
      return !remainingDirty.some(
        (dirty) => dirty.reason === 'migration' && dirty.monthKey.startsWith(yearPrefix)
      );
    });

    const monthIdsCache = new Map<string, Set<string>>();
    reportProgress({ phase: 'migrate', done: 0, total: migrationCandidates.length });

    for (let i = 0; i < migrationCandidates.length; i++) {
      const legacy = migrationCandidates[i];
      const legacyMeta = listingByName.get(legacy.name);
      if (!legacyMeta) {
        await ctx.db.call({ kind: 'markLegacyTrashed', name: legacy.name });
        reportProgress({ phase: 'migrate', done: i + 1, total: migrationCandidates.length });
        continue;
      }

      try {
        const verified = await verifyLegacyMigrated(
          ctx,
          legacyMeta,
          legacy.partitionKey,
          listingByName,
          monthIdsCache
        );
        if (verified) {
          await ctx.gateway.trash(legacyMeta);
          listingByName.delete(legacy.name);
          await ctx.db.call({ kind: 'markLegacyTrashed', name: legacy.name });
          trashed.push(legacy.name);
        } else {
          console.warn(
            `EmotionBook legacy migration verification failed for ${legacy.name}; keeping on Drive.`
          );
        }
      } catch (err) {
        if (err instanceof UnauthorizedError) {
          throw err;
        }
        console.warn(
          `EmotionBook legacy migration check deferred for ${legacy.name}.`
        );
      }
      reportProgress({ phase: 'migrate', done: i + 1, total: migrationCandidates.length });
    }

    // Step 5 & 6: Record completion and update beacon/live state
    const completedAt = clock();
    await ctx.db.call({ kind: 'setKv', key: 'last_sync_at', value: String(completedAt) });
    await ctx.db.call({ kind: 'setKv', key: 'last_sync_error', value: '' });
    const summary = await ctx.db.call({ kind: 'getSyncSummary' });

    if (ctx.pid) {
      writeStatusBeacon(ctx.pid, {
        enrolled: true,
        lastSyncAt: completedAt,
        unsyncedSince: summary.unsyncedSince,
        lastError: null,
      });
      setLiveSyncState(ctx.pid, {
        open: true,
        unsyncedCount: summary.unsyncedCount,
        syncing: false,
        progress: null,
        ...(pulled.length > 0 ? { lastPulledAt: completedAt } : {}),
      });
    }

    return {
      pulled,
      uploaded,
      trashed,
      remoteWins,
      durationMs: Math.max(0, clock() - startedAt),
    };
  } catch (err) {
    const safeMessage =
      err instanceof Error &&
      (err.message.startsWith('Failed to pull ') ||
        err.message.startsWith('Failed to upload ') ||
        err.message.startsWith('Google Drive session expired'))
        ? err.message
        : sanitizeSyncError(err, 'EmotionBook sync failed.');
    await persistSyncFailure(ctx, safeMessage);
    if (err instanceof DbClientError || err instanceof UnauthorizedError) {
      throw err;
    }
    throw new Error(safeMessage);
  }
}

export function syncEmotionBook(
  ctx: SyncContext,
  opts: { reason: SyncReason },
  onProgress?: (progress: SyncProgress) => void
): Promise<SyncReport> {
  void opts.reason;

  if (inFlightSync && inFlightSync.pid === ctx.pid) {
    if (onProgress) {
      inFlightSync.listeners.add(onProgress);
    }
    return inFlightSync.promise;
  }

  const listeners = new Set<(progress: SyncProgress) => void>();
  if (onProgress) {
    listeners.add(onProgress);
  }
  const emitProgress = (progress: SyncProgress) => {
    for (const listener of listeners) {
      listener(progress);
    }
  };

  const prevInFlight = inFlightSync;
  const promise = (async (): Promise<SyncReport> => {
    if (prevInFlight) {
      await prevInFlight.promise.catch(() => {
        // Wait for prior partition sync to settle before starting another.
      });
    }
    return runSync(ctx, emitProgress);
  })();

  const entry: InFlightSync = { pid: ctx.pid, listeners, promise };
  inFlightSync = entry;
  promise
    .finally(() => {
      listeners.clear();
      if (inFlightSync === entry) {
        inFlightSync = null;
      }
    })
    .catch(() => {
      // Errors are surfaced to callers awaiting promise.
    });
  return promise;
}
