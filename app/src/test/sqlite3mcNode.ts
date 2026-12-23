import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SQLITE3MC_VERSION } from '../modules/emotionbook/local/engine-pin';
import * as dbOps from '../modules/emotionbook/local/dbOps';
import type { EmotionBookDbClient } from '../modules/emotionbook/local/dbClient';
import type { DbRequest, DbResultMap } from '../modules/emotionbook/local/dbProtocol';
import { migrate } from '../modules/emotionbook/local/schema';
import type { Sqlite3Db, Sqlite3Module, Sqlite3ModuleExports } from '../modules/emotionbook/local/sqlite3mc';

const __filename = fileURLToPath(import.meta.url);
const APP_ROOT = path.resolve(path.dirname(__filename), '..', '..');
const VENDOR_DIR = path.join(APP_ROOT, 'public', 'vendor', 'sqlite3mc', SQLITE3MC_VERSION);

let modulePromise: Promise<Sqlite3Module> | null = null;

export async function loadSqlite3mcNode(): Promise<Sqlite3Module> {
  if (modulePromise) return modulePromise;

  modulePromise = (async () => {
    const mjsPath = path.join(VENDOR_DIR, 'sqlite3.mjs');
    const wasmPath = path.join(VENDOR_DIR, 'sqlite3.wasm');
    const wasmBytes = readFileSync(wasmPath);
    const mod = (await import(pathToFileURL(mjsPath).href)) as Sqlite3ModuleExports;

    return mod.default({
      print: () => {},
      printErr: () => {},
      instantiateWasm: (imports, receiveInstance) => {
        const compiled = new WebAssembly.Module(wasmBytes);
        const instance = new WebAssembly.Instance(compiled, imports);
        receiveInstance(instance, compiled);
        return instance.exports;
      },
    });
  })();

  return modulePromise;
}

export async function openMemoryDb(): Promise<Sqlite3Db> {
  const sqlite3 = await loadSqlite3mcNode();
  const db = new sqlite3.oo1.DB(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

export function createInMemoryDbClient(db: Sqlite3Db): EmotionBookDbClient {
  let openState = true;

  return {
    get isOpen() {
      return openState && db.isOpen();
    },
    get isStarted() {
      return openState;
    },
    get pid() {
      return 'test-pid';
    },
    async start() {
      return { salt: new Uint8Array(32), created: false };
    },
    async open() {
      openState = true;
      return { schemaVersion: 1 };
    },
    async call<K extends DbRequest['kind']>(
      req: Extract<DbRequest, { kind: K }>
    ): Promise<DbResultMap[K]> {
      const result = dispatchSync(db, req);
      return result as DbResultMap[K];
    },
    async shutdown() {
      openState = false;
    },
    async requestTakeover() {
      return { salt: new Uint8Array(32), created: false };
    },
    onMovedAway() {
      return () => {};
    },
  };
}

function dispatchSync(db: Sqlite3Db, req: DbRequest): unknown {
  switch (req.kind) {
    case 'listYears':
      return db.transaction(() => dbOps.listYears(db));
    case 'loadYear':
      return db.transaction(() => dbOps.loadYear(db, req.year));
    case 'loadAll':
      return db.transaction(() => dbOps.loadAll(db));
    case 'putRecord':
      return db.transaction('IMMEDIATE', () => dbOps.putRecord(db, req.row, req.now));
    case 'deleteRecord':
      return db.transaction('IMMEDIATE', () =>
        dbOps.deleteRecord(db, req.id, req.deletedAt, req.now)
      );
    case 'importRows':
      return db.transaction('IMMEDIATE', () => dbOps.importRows(db, req.rows, req.now));
    case 'mergeRemote':
      return db.transaction('IMMEDIATE', () =>
        dbOps.mergeRemote(db, req.file, req.rows, req.tombstones, req.now)
      );
    case 'getDriveFiles':
      return db.transaction(() => dbOps.getDriveFiles(db));
    case 'getDirtyMonths':
      return db.transaction(() => dbOps.getDirtyMonths(db));
    case 'exportMonth':
      return db.transaction(() => dbOps.exportMonth(db, req.month, req.tombstoneCutoff));
    case 'markMonthSynced':
      db.transaction('IMMEDIATE', () =>
        dbOps.markMonthSynced(db, req.month, req.fileId, req.md5, req.snapshotSeq)
      );
      return undefined;
    case 'clearDirty':
      db.transaction('IMMEDIATE', () => dbOps.clearDirty(db, req.month, req.snapshotSeq));
      return undefined;
    case 'forgetDriveFile':
      db.transaction('IMMEDIATE', () => dbOps.forgetDriveFile(db, req.name));
      return undefined;
    case 'markLegacyTrashed':
      db.transaction('IMMEDIATE', () => dbOps.markLegacyTrashed(db, req.name));
      return undefined;
    case 'getRecordMonths':
      return db.transaction(() => dbOps.getRecordMonths(db, req.ids));
    case 'getSyncSummary':
      return db.transaction(() => dbOps.getSyncSummary(db));
    case 'setKv':
      db.transaction('IMMEDIATE', () => dbOps.setKv(db, req.key, req.value));
      return undefined;
    case 'close':
      db.close();
      return undefined;
    default:
      throw new Error(`Unsupported test db request: ${req.kind}`);
  }
}
