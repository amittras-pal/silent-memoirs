export type Sqlite3BindValue =
  | null
  | number
  | string
  | boolean
  | bigint
  | Uint8Array
  | Int8Array
  | ArrayBuffer;

export type Sqlite3Bind = readonly Sqlite3BindValue[] | Record<string, Sqlite3BindValue>;

export interface Sqlite3ExecOptions {
  bind?: Sqlite3Bind;
  rowMode?: 'array' | 'object' | 'stmt';
  resultRows?: unknown[];
  callback?: (row: unknown) => void;
}

export interface Sqlite3Db {
  isOpen(): boolean;
  affirmOpen(): Sqlite3Db;
  close(): void;
  changes(total?: boolean, sixtyFour?: boolean): number;
  dbFilename(dbName?: string): string;
  dbVfsName(dbName?: string): string;
  exec(sql: string, opts?: Sqlite3ExecOptions): Sqlite3Db;
  selectValue<T = unknown>(sql: string, bind?: Sqlite3Bind): T | undefined;
  selectValues<T = unknown>(sql: string, bind?: Sqlite3Bind): T[];
  selectArray(sql: string, bind?: Sqlite3Bind): unknown[] | undefined;
  selectObject<T = Record<string, unknown>>(sql: string, bind?: Sqlite3Bind): T | undefined;
  selectArrays(sql: string, bind?: Sqlite3Bind): unknown[][];
  selectObjects<T = Record<string, unknown>>(sql: string, bind?: Sqlite3Bind): T[];
  transaction<T>(callback: (db: Sqlite3Db) => T): T;
  transaction<T>(
    qualifier: 'DEFERRED' | 'IMMEDIATE' | 'EXCLUSIVE',
    callback: (db: Sqlite3Db) => T
  ): T;
  savepoint<T>(callback: (db: Sqlite3Db) => T): T;
}

export type Sqlite3DbConstructor = new (
  filename?: string | { filename?: string; flags?: string; vfs?: string }
) => Sqlite3Db;

export interface OpfsSAHPoolOptions {
  name?: string;
  directory?: string;
  initialCapacity?: number;
  clearOnInit?: boolean;
  verbosity?: number;
  forceReinitIfPreviouslyFailed?: boolean;
  preserveOnInitFailure?: boolean;
}

export interface OpfsSAHPoolUtil {
  readonly vfsName: string;
  readonly OpfsSAHPoolDb: Sqlite3DbConstructor;
  exportFile(name: string): Uint8Array;
  importDb(name: string, bytes: Uint8Array | ArrayBuffer): number;
  getFileCount(): number;
  getFileNames(): string[];
  getCapacity(): number;
  addCapacity(n: number): Promise<number>;
  reduceCapacity(n: number): Promise<number>;
  removeVfs(): Promise<boolean>;
  wipeFiles(): Promise<void>;
  pauseVfs(): OpfsSAHPoolUtil;
  unpauseVfs(): Promise<OpfsSAHPoolUtil>;
  unlink(name: string): boolean;
}

export interface Sqlite3Capi {
  readonly SQLITE_OK: number;
  readonly SQLITE_ERROR: number;
  readonly SQLITE_IOERR: number;
  readonly SQLITE_FULL: number;
  readonly SQLITE_NOTADB: number;
  readonly SQLITE_CONSTRAINT: number;
  sqlite3mc_vfs_create(name: string, makeDefault: number): number;
  sqlite3mc_vfs_shutdown(): void;
  sqlite3_js_rc_str?(rc: number): string;
}

export interface Sqlite3ErrorLike extends Error {
  readonly resultCode: number;
}

export interface Sqlite3Module {
  readonly capi: Sqlite3Capi;
  readonly oo1: {
    readonly DB: Sqlite3DbConstructor;
  };
  readonly SQLite3Error: new (...args: unknown[]) => Sqlite3ErrorLike;
  installOpfsSAHPoolVfs(options?: OpfsSAHPoolOptions): Promise<OpfsSAHPoolUtil>;
}

export interface Sqlite3InitModuleOptions {
  print?: (msg: string) => void;
  printErr?: (msg: string) => void;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    receiveInstance: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void
  ) => WebAssembly.Exports;
}

export interface Sqlite3ModuleExports {
  default: (options?: Sqlite3InitModuleOptions) => Promise<Sqlite3Module>;
}
