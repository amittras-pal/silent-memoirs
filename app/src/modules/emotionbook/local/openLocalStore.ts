import type { AgeIdentity } from '../../../lib/crypto';
import { getLiveSyncState, setLiveSyncState } from '../sync/liveState';
import { dbClient, type EmotionBookDbClient } from './dbClient';
import { deriveDbKey } from './keys';

export interface OpenLocalStoreArgs {
  pid: string;
  accountHash: string;
  identity: AgeIdentity;
  appVersion?: string;
  client?: EmotionBookDbClient;
}

export interface OpenLocalStoreResult {
  created: boolean;
  schemaVersion: number;
}

interface InFlightOpen {
  pid: string;
  promise: Promise<OpenLocalStoreResult>;
}

const inFlightOpens = new WeakMap<EmotionBookDbClient, InFlightOpen>();

export async function openLocalStore(args: OpenLocalStoreArgs): Promise<OpenLocalStoreResult> {
  const client = args.client ?? dbClient;
  const started = await client.start(args.pid, args.accountHash, args.appVersion);
  let dbKey: Uint8Array | null = null;

  try {
    dbKey = await deriveDbKey(args.identity.secretKey, started.salt, args.pid);
    const opened = await client.open(dbKey);
    setLiveSyncState(args.pid, { open: true, schemaVersion: opened.schemaVersion });
    return { created: started.created, schemaVersion: opened.schemaVersion };
  } catch (err) {
    if (dbKey) {
      try {
        dbKey.fill(0);
      } catch {
        // Buffer may already be detached after transfer
      }
    }
    await client.shutdown('open-failed');
    throw err;
  }
}

/**
 * Single-flight wrapper around openLocalStore shared across provider, enrollment,
 * and background sync entry points so concurrent callers never kill an active worker.
 */
export async function openLocalStoreOnce(args: OpenLocalStoreArgs): Promise<OpenLocalStoreResult> {
  const client = args.client ?? dbClient;

  while (true) {
    const existing = inFlightOpens.get(client);
    if (!existing) break;
    if (existing.pid === args.pid) {
      return existing.promise;
    }
    await existing.promise.catch(() => {
      // Wait for prior open attempt to settle before opening a different partition.
    });
  }

  if (client.isOpen && client.pid === args.pid) {
    return {
      created: false,
      schemaVersion: getLiveSyncState(args.pid).schemaVersion ?? 1,
    };
  }

  const promise = openLocalStore(args);
  const entry: InFlightOpen = { pid: args.pid, promise };
  inFlightOpens.set(client, entry);
  try {
    return await promise;
  } finally {
    if (inFlightOpens.get(client) === entry) {
      inFlightOpens.delete(client);
    }
  }
}
