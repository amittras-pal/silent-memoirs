import { decryptData, type AgeIdentity } from '../../../lib/crypto';
import { UnauthorizedError } from '../../../lib/storage';
import { classifyFileName, parseRemoteFile } from '../data/codec';
import type { EmotionBookDriveGateway, RemoteFileMeta } from '../data/driveGateway';
import { setLiveSyncState } from '../sync/liveState';
import { writeStatusBeacon } from '../sync/statusBeacon';
import type { BootstrapProgress, BootstrapResult } from '../sync/types';
import { DbClientError, type EmotionBookDbClient } from './dbClient';
import type { DriveFileRow } from './dbProtocol';

const MONTH_DOWNLOAD_CONCURRENCY = 3;

interface InFlightBootstrap {
  pid?: string;
  listeners: Set<(progress: BootstrapProgress) => void>;
  promise: Promise<BootstrapResult>;
}

const inFlightBootstraps = new WeakMap<EmotionBookDbClient, InFlightBootstrap>();

export interface BootstrapContext {
  gateway: EmotionBookDriveGateway;
  identity: AgeIdentity;
  db: EmotionBookDbClient;
  pid?: string;
  ensureFreshToken?: () => Promise<void>;
  now?: () => number;
}

async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  let firstError: unknown = null;
  let hasError = false;
  const workerCount = Math.min(limit, items.length);

  const runners = Array.from({ length: workerCount }, async () => {
    while (!hasError && nextIndex < items.length) {
      const current = nextIndex++;
      try {
        await worker(items[current]);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }
  });

  await Promise.all(runners);
  if (hasError) {
    throw firstError;
  }
}

function isAlreadyMerged(known: DriveFileRow | undefined, remote: RemoteFileMeta): boolean {
  if (!known || known.state !== 'active') return false;
  if (!known.md5 || !remote.md5Checksum) return false;
  return known.fileId === remote.id && known.md5 === remote.md5Checksum;
}

async function pullAndMergeFile(
  ctx: BootstrapContext,
  file: RemoteFileMeta,
  now: number
): Promise<{ invalid: number }> {
  let bytes: Uint8Array;
  try {
    bytes = await ctx.gateway.download(file);
  } catch (err) {
    if (err instanceof UnauthorizedError || err instanceof DbClientError) {
      throw err;
    }
    throw new Error(`Failed to download ${file.name} from Google Drive.`);
  }

  let parsed;
  try {
    const json = await decryptData(ctx.identity.secretKey, bytes);
    parsed = parseRemoteFile(file.name, json);
  } catch {
    throw new Error(`Failed to decrypt or parse ${file.name}.`);
  }

  await ctx.db.call({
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
    now,
  });

  if (parsed.invalid > 0) {
    console.warn(`EmotionBook bootstrap skipped ${parsed.invalid} invalid item(s) in ${file.name}.`);
  }

  return { invalid: parsed.invalid };
}

async function runBootstrapLocalStore(
  ctx: BootstrapContext,
  emitProgress: (progress: BootstrapProgress) => void
): Promise<BootstrapResult> {
  const clock = ctx.now ?? (() => Date.now());

  if (ctx.ensureFreshToken) {
    await ctx.ensureFreshToken();
  }

  const listing = await ctx.gateway.list();
  const monthFiles: RemoteFileMeta[] = [];
  const legacyFiles: RemoteFileMeta[] = [];

  for (const file of listing) {
    const classified = classifyFileName(file.name);
    if (!classified) continue;
    if (classified.kind === 'month') {
      monthFiles.push(file);
    } else {
      legacyFiles.push(file);
    }
  }

  monthFiles.sort((a, b) => a.name.localeCompare(b.name));
  legacyFiles.sort((a, b) => a.name.localeCompare(b.name));

  const knownRows = await ctx.db.call({ kind: 'getDriveFiles' });
  const knownByName = new Map(knownRows.map((row) => [row.name, row]));

  const totalFiles = monthFiles.length + legacyFiles.length;
  let done = 0;
  let skippedFiles = 0;
  let invalidCount = 0;
  const pulledFiles: string[] = [];

  const pendingMonths: RemoteFileMeta[] = [];
  for (const file of monthFiles) {
    if (isAlreadyMerged(knownByName.get(file.name), file)) {
      skippedFiles++;
      done++;
    } else {
      pendingMonths.push(file);
    }
  }

  const pendingLegacy: RemoteFileMeta[] = [];
  for (const file of legacyFiles) {
    if (isAlreadyMerged(knownByName.get(file.name), file)) {
      skippedFiles++;
      done++;
    } else {
      pendingLegacy.push(file);
    }
  }

  emitProgress({ done, total: totalFiles });

  await mapWithConcurrency(pendingMonths, MONTH_DOWNLOAD_CONCURRENCY, async (file) => {
    const result = await pullAndMergeFile(ctx, file, clock());
    invalidCount += result.invalid;
    pulledFiles.push(file.name);
    done++;
    emitProgress({ done, total: totalFiles });
  });

  for (const file of pendingLegacy) {
    const result = await pullAndMergeFile(ctx, file, clock());
    invalidCount += result.invalid;
    pulledFiles.push(file.name);
    done++;
    emitProgress({ done, total: totalFiles });
  }

  const completedAt = clock();
  await ctx.db.call({ kind: 'setKv', key: 'bootstrap_state', value: 'complete' });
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
      bootstrapComplete: true,
      unsyncedCount: summary.unsyncedCount,
      ...(pulledFiles.length > 0 ? { lastPulledAt: completedAt } : {}),
    });
  }

  return {
    pulledFiles,
    skippedFiles,
    totalFiles,
    invalidCount,
  };
}

export async function bootstrapLocalStore(
  ctx: BootstrapContext,
  onProgress?: (progress: BootstrapProgress) => void
): Promise<BootstrapResult> {
  const existing = inFlightBootstraps.get(ctx.db);
  if (existing && existing.pid === ctx.pid) {
    if (onProgress) {
      existing.listeners.add(onProgress);
    }
    return existing.promise.finally(() => {
      if (onProgress) {
        existing.listeners.delete(onProgress);
      }
    });
  }

  const listeners = new Set<(progress: BootstrapProgress) => void>();
  if (onProgress) {
    listeners.add(onProgress);
  }
  const emitProgress = (progress: BootstrapProgress) => {
    for (const listener of listeners) {
      listener(progress);
    }
  };

  const promise = runBootstrapLocalStore(ctx, emitProgress);
  const entry: InFlightBootstrap = { pid: ctx.pid, listeners, promise };
  inFlightBootstraps.set(ctx.db, entry);

  try {
    return await promise;
  } finally {
    if (onProgress) {
      listeners.delete(onProgress);
    }
    if (inFlightBootstraps.get(ctx.db) === entry) {
      inFlightBootstraps.delete(ctx.db);
    }
  }
}
