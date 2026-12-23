import type { AgeIdentity } from '../../../lib/crypto';
import { setLiveSyncState } from '../sync/liveState';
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
