import { APP_LOGOUT_EVENT, VAULT_LOCKED_EVENT } from '../../../lib/appEvents';
import { clearLiveSyncState } from '../sync/liveState';
import type {
  DbErrorCode,
  DbRequest,
  DbRequestMessage,
  DbResponseMessage,
  DbResultMap,
  OpenResult,
  StartResult,
} from './dbProtocol';

const CLOSE_TIMEOUT_MS = 500;
const WIPE_WAIT_TIMEOUT_MS = 2000;
const TAKEOVER_TIMEOUT_MS = 3000;
const TAKEOVER_RETRY_DELAY_MS = 120;

export type ShutdownReason =
  | 'lock'
  | 'logout'
  | 'pagehide'
  | 'takeover'
  | 'wipe'
  | 'start-failed'
  | 'open-failed'
  | 'manual'
  | 'error';

export class DbClientError extends Error {
  readonly code: DbErrorCode;

  constructor(code: DbErrorCode, message: string) {
    super(message);
    this.name = 'DbClientError';
    this.code = code;
  }
}

export interface EmotionBookDbClient {
  readonly isOpen: boolean;
  readonly isStarted: boolean;
  readonly pid: string | null;
  start(pid: string, accountHash: string, appVersion?: string): Promise<StartResult>;
  open(key: Uint8Array): Promise<OpenResult>;
  call<K extends DbRequest['kind']>(req: Extract<DbRequest, { kind: K }>): Promise<DbResultMap[K]>;
  shutdown(reason: ShutdownReason): Promise<void>;
  requestTakeover(pid?: string, accountHash?: string, appVersion?: string): Promise<StartResult>;
  onMovedAway(cb: () => void): () => void;
  onUnexpectedClose?(cb: () => void): () => void;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

function getDefaultAppVersion(): string {
  return typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '0.0.0';
}

function channelNameFor(pid: string): string {
  return `sm-eb-${pid}`;
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

class LocalDbClient implements EmotionBookDbClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private currentPid: string | null = null;
  private lastStartArgs: { pid: string; accountHash: string; appVersion: string } | null = null;
  private channel: BroadcastChannel | null = null;
  private movedAwayListeners = new Set<() => void>();
  private unexpectedCloseListeners = new Set<() => void>();
  private openState = false;
  private startedState = false;
  private lifecycleAttached = false;
  private shutdownPromise: Promise<void> | null = null;
  private inFlightStart: { pid: string; accountHash: string; promise: Promise<StartResult> } | null = null;
  private wipingPromise: Promise<void> | null = null;
  private generation = 0;

  get isOpen(): boolean {
    return this.openState && this.worker !== null;
  }

  get isStarted(): boolean {
    return this.startedState && this.worker !== null;
  }

  get pid(): string | null {
    return this.currentPid;
  }

  private attachLifecycleListeners(): void {
    if (this.lifecycleAttached || typeof window === 'undefined') return;
    this.lifecycleAttached = true;

    window.addEventListener(VAULT_LOCKED_EVENT, () => {
      this.lastStartArgs = null;
      void this.shutdown('lock');
    });
    window.addEventListener(APP_LOGOUT_EVENT, () => {
      this.lastStartArgs = null;
      void this.shutdown('logout');
    });
    window.addEventListener('pagehide', () => {
      void this.shutdown('pagehide');
    });
    window.addEventListener('pageshow', (event: Event) => {
      const persisted = 'persisted' in event && Boolean((event as PageTransitionEvent).persisted);
      if (persisted && !this.isOpen) {
        this.emitUnexpectedClose();
      }
    });
  }

  private emitUnexpectedClose(): void {
    for (const listener of this.unexpectedCloseListeners) {
      listener();
    }
  }

  private closeChannel(): void {
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
  }

  private openOwnershipChannel(pid: string): void {
    this.closeChannel();
    if (typeof BroadcastChannel === 'undefined') return;

    const channel = new BroadcastChannel(channelNameFor(pid));
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (
        typeof data === 'object' &&
        data !== null &&
        'type' in data &&
        data.type === 'takeover' &&
        this.worker !== null &&
        this.currentPid === pid &&
        this.shutdownPromise === null
      ) {
        void this.shutdown('takeover').finally(() => {
          for (const listener of this.movedAwayListeners) {
            listener();
          }
        });
      }
    };
    this.channel = channel;
  }

  private spawnWorker(): Worker {
    this.attachLifecycleListeners();
    const worker = new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' });
    const gen = ++this.generation;

    worker.onmessage = (event: MessageEvent<DbResponseMessage>) => {
      if (gen !== this.generation) return;
      const msg = event.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);

      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new DbClientError(msg.error.code, msg.error.message));
      }
    };

    worker.onerror = () => {
      if (gen !== this.generation) return;
      this.terminateWorkerNow('error');
      this.emitUnexpectedClose();
    };

    worker.onmessageerror = () => {
      if (gen !== this.generation) return;
      this.terminateWorkerNow('error');
      this.emitUnexpectedClose();
    };

    this.worker = worker;
    return worker;
  }

  private rejectAllPending(reason: string): void {
    if (this.pending.size === 0) return;
    const err = new DbClientError('NOT_OPEN', `Database worker terminated (${reason}).`);
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      entry.reject(err);
    }
  }

  private terminateWorkerNow(reason: ShutdownReason): void {
    const activeWorker = this.worker;
    const previousPid = this.currentPid;
    this.worker = null;
    this.openState = false;
    this.startedState = false;
    this.currentPid = null;
    if (reason === 'lock' || reason === 'logout') {
      this.lastStartArgs = null;
    }
    this.generation++;
    this.closeChannel();

    if (activeWorker) {
      activeWorker.terminate();
    }
    if (previousPid) {
      clearLiveSyncState(previousPid);
    }
    this.rejectAllPending(reason);
  }

  private sendRaw<T>(req: DbRequest, transfer?: Transferable[]): Promise<T> {
    const activeWorker = this.worker;
    if (!activeWorker) {
      return Promise.reject(new DbClientError('NOT_OPEN', 'Database worker is not running.'));
    }

    const id = this.nextId++;
    const message: DbRequestMessage = { id, request: req };

    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });

      try {
        if (transfer && transfer.length > 0) {
          activeWorker.postMessage(message, { transfer });
        } else {
          activeWorker.postMessage(message);
        }
      } catch (err) {
        this.pending.delete(id);
        reject(
          new DbClientError(
            'INTERNAL',
            err instanceof Error ? 'Failed to post worker message.' : 'Worker message failed.'
          )
        );
      }
    });
  }

  start(
    pid: string,
    accountHash: string,
    appVersion: string = getDefaultAppVersion()
  ): Promise<StartResult> {
    this.lastStartArgs = { pid, accountHash, appVersion };

    if (
      this.inFlightStart &&
      this.inFlightStart.pid === pid &&
      this.inFlightStart.accountHash === accountHash
    ) {
      return this.inFlightStart.promise;
    }

    const prevInFlight = this.inFlightStart;
    const startPromise = (async (): Promise<StartResult> => {
      if (prevInFlight) {
        await prevInFlight.promise.catch(() => {
          // Wait for prior start attempt to settle before starting a different store.
        });
      }

      if (this.worker) {
        await this.shutdown('manual');
      }

      this.spawnWorker();
      try {
        const result = await this.sendRaw<StartResult>({
          kind: 'start',
          pid,
          accountHash,
          appVersion,
        });
        this.currentPid = pid;
        this.startedState = true;
        this.openState = false;
        this.openOwnershipChannel(pid);
        return result;
      } catch (err) {
        this.terminateWorkerNow('start-failed');
        throw err;
      }
    })();

    const entry = { pid, accountHash, promise: startPromise };
    this.inFlightStart = entry;
    startPromise
      .finally(() => {
        if (this.inFlightStart === entry) {
          this.inFlightStart = null;
        }
      })
      .catch(() => {
        // Errors are surfaced to callers awaiting startPromise.
      });

    return startPromise;
  }

  async open(key: Uint8Array): Promise<OpenResult> {
    let keyBuffer: ArrayBuffer;
    if (
      key.byteOffset === 0 &&
      key.byteLength === key.buffer.byteLength &&
      key.buffer instanceof ArrayBuffer
    ) {
      keyBuffer = key.buffer;
    } else {
      const copy = new Uint8Array(key.byteLength);
      copy.set(key);
      key.fill(0);
      keyBuffer = copy.buffer;
    }

    try {
      const result = await this.sendRaw<OpenResult>({ kind: 'open', key: keyBuffer }, [keyBuffer]);
      this.openState = true;
      return result;
    } catch (err) {
      try {
        new Uint8Array(keyBuffer).fill(0);
      } catch {
        // Buffer may already be detached if transfer succeeded before rejection.
      }
      throw err;
    }
  }

  async call<K extends DbRequest['kind']>(
    req: Extract<DbRequest, { kind: K }>
  ): Promise<DbResultMap[K]> {
    const request: DbRequest = req;

    if (request.kind === 'open') {
      const transfer = request.key instanceof ArrayBuffer ? [request.key] : undefined;
      const result = await this.sendRaw<DbResultMap[K]>(request, transfer);
      this.openState = true;
      return result;
    }

    if (request.kind === 'close') {
      try {
        return await this.sendRaw<DbResultMap[K]>(request);
      } finally {
        this.terminateWorkerNow('manual');
      }
    }

    if (request.kind === 'wipe') {
      const wipePromise = this.sendRaw<DbResultMap[K]>(request).finally(() => {
        this.terminateWorkerNow('wipe');
      });
      const tracked = wipePromise.then(
        () => undefined,
        () => undefined
      );
      this.wipingPromise = tracked;
      tracked.finally(() => {
        if (this.wipingPromise === tracked) {
          this.wipingPromise = null;
        }
      });
      return await wipePromise;
    }

    const result = await this.sendRaw<DbResultMap[K]>(request);
    if (request.kind === 'start') {
      this.currentPid = request.pid;
      this.startedState = true;
      this.openState = false;
      this.openOwnershipChannel(request.pid);
    }
    return result;
  }

  shutdown(reason: ShutdownReason): Promise<void> {
    if (!this.worker) {
      this.openState = false;
      this.startedState = false;
      this.currentPid = null;
      this.closeChannel();
      return Promise.resolve();
    }

    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    const activeWipe = reason !== 'wipe' ? this.wipingPromise : null;
    const shutdownTask = (async () => {
      if (activeWipe) {
        let wipeTimer: ReturnType<typeof setTimeout> | null = null;
        const wipeTimeout = new Promise<void>((resolve) => {
          wipeTimer = setTimeout(resolve, WIPE_WAIT_TIMEOUT_MS);
        });
        try {
          await Promise.race([activeWipe, wipeTimeout]);
        } finally {
          if (wipeTimer !== null) {
            clearTimeout(wipeTimer);
          }
        }
        if (!this.worker) {
          return;
        }
      }

      const closeAttempt = this.sendRaw<void>({ kind: 'close' }).catch(() => {
        // Ignore close failures; worker is terminated immediately afterward.
      });

      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
      });

      try {
        await Promise.race([closeAttempt, timeout]);
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
        this.terminateWorkerNow(reason);
      }
    })().finally(() => {
      this.shutdownPromise = null;
    });

    this.shutdownPromise = shutdownTask;
    return shutdownTask;
  }

  async requestTakeover(
    pid?: string,
    accountHash?: string,
    appVersion?: string
  ): Promise<StartResult> {
    const targetPid = pid ?? this.lastStartArgs?.pid;
    const targetAccountHash = accountHash ?? this.lastStartArgs?.accountHash;
    const targetAppVersion = appVersion ?? this.lastStartArgs?.appVersion ?? getDefaultAppVersion();

    if (!targetPid || !targetAccountHash) {
      throw new DbClientError('INTERNAL', 'Cannot request takeover without store identity.');
    }

    const shouldNotifyOthers = !(this.currentPid === targetPid && this.worker !== null);
    const takeoverChannel =
      shouldNotifyOthers && typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel(channelNameFor(targetPid))
        : null;
    takeoverChannel?.postMessage({ type: 'takeover' });

    const controller = new AbortController();
    const deadlineTimer = setTimeout(() => controller.abort(), TAKEOVER_TIMEOUT_MS);

    try {
      while (!controller.signal.aborted) {
        try {
          return await this.start(targetPid, targetAccountHash, targetAppVersion);
        } catch (err) {
          if (err instanceof DbClientError && err.code === 'LOCKED_BY_OTHER_TAB') {
            await waitAbortable(TAKEOVER_RETRY_DELAY_MS, controller.signal);
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new DbClientError(
          'LOCKED_BY_OTHER_TAB',
          'Timed out waiting for the other tab to release EmotionBook.'
        );
      }
      throw err;
    } finally {
      clearTimeout(deadlineTimer);
      takeoverChannel?.close();
    }

    throw new DbClientError(
      'LOCKED_BY_OTHER_TAB',
      'Timed out waiting for the other tab to release EmotionBook.'
    );
  }

  onMovedAway(cb: () => void): () => void {
    this.movedAwayListeners.add(cb);
    return () => {
      this.movedAwayListeners.delete(cb);
    };
  }

  onUnexpectedClose(cb: () => void): () => void {
    this.unexpectedCloseListeners.add(cb);
    return () => {
      this.unexpectedCloseListeners.delete(cb);
    };
  }
}

export const dbClient: EmotionBookDbClient = new LocalDbClient();
