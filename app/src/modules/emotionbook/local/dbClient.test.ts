import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_LOGOUT_EVENT, emitAppEvent, VAULT_LOCKED_EVENT } from '../../../lib/appEvents';
import { installMockBrowserEnv, type MockWindowEnv } from '../../../test/browserEnv';
import type { DbRequestMessage, DbResponseMessage } from './dbProtocol';

interface MockWorkerRecord {
  instance: MockWorker;
  messages: Array<{ data: DbRequestMessage; transfer?: Transferable[] }>;
  terminated: boolean;
}

let workerRecords: MockWorkerRecord[] = [];
let workerHandler: ((worker: MockWorker, msg: DbRequestMessage, transfer?: Transferable[]) => void) | null = null;

class MockWorker {
  onmessage: ((event: MessageEvent<DbResponseMessage>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: ((event: Event) => void) | null = null;
  readonly record: MockWorkerRecord;

  constructor() {
    this.record = { instance: this, messages: [], terminated: false };
    workerRecords.push(this.record);
  }

  postMessage(data: DbRequestMessage, options?: { transfer?: Transferable[] }) {
    this.record.messages.push({ data, transfer: options?.transfer });
    workerHandler?.(this, data, options?.transfer);
  }

  terminate() {
    this.record.terminated = true;
  }

  respond(msg: DbResponseMessage) {
    this.onmessage?.({ data: msg } as MessageEvent<DbResponseMessage>);
  }
}

class MockBroadcastChannel {
  static channels = new Map<string, Set<MockBroadcastChannel>>();
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly name: string;

  constructor(name: string) {
    this.name = name;
    let set = MockBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      MockBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  postMessage(data: unknown) {
    const set = MockBroadcastChannel.channels.get(this.name);
    if (!set) return;
    for (const peer of set) {
      if (peer !== this) {
        peer.onmessage?.({ data } as MessageEvent<unknown>);
      }
    }
  }

  close() {
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

describe('dbClient (WP-5)', () => {
  let env: MockWindowEnv;

  beforeEach(() => {
    workerRecords = [];
    workerHandler = null;
    MockBroadcastChannel.channels.clear();
    env = installMockBrowserEnv();
    vi.stubGlobal('Worker', MockWorker);
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    env.restore();
  });

  it('starts, opens with transferred key buffer, handles calls and worker error responses', async () => {
    const { dbClient, DbClientError } = await import('./dbClient');
    workerHandler = (worker, msg) => {
      if (msg.request.kind === 'start') {
        worker.respond({
          id: msg.id,
          ok: true,
          result: { salt: new Uint8Array(32).fill(5), created: true },
        });
      } else if (msg.request.kind === 'open') {
        worker.respond({ id: msg.id, ok: true, result: { schemaVersion: 1 } });
      } else if (msg.request.kind === 'listYears') {
        worker.respond({ id: msg.id, ok: true, result: [2026, 2025] });
      } else if (msg.request.kind === 'loadYear') {
        worker.respond({
          id: msg.id,
          ok: false,
          error: { code: 'WRONG_KEY', message: 'Bad key' },
        });
      } else if (msg.request.kind === 'close') {
        worker.respond({ id: msg.id, ok: true, result: undefined });
      }
    };

    const started = await dbClient.start('pid-1', 'acct-1', '1.1.0');
    expect(started.created).toBe(true);
    expect(dbClient.isStarted).toBe(true);
    expect(dbClient.isOpen).toBe(false);

    const keyBytes = new Uint8Array(32).fill(9);
    const keyBuffer = keyBytes.buffer;
    const opened = await dbClient.open(keyBytes);
    expect(opened).toEqual({ schemaVersion: 1 });
    expect(dbClient.isOpen).toBe(true);
    expect(workerRecords[0].messages[1].transfer).toEqual([keyBuffer]);

    expect(await dbClient.call({ kind: 'listYears' })).toEqual([2026, 2025]);
    await expect(dbClient.call({ kind: 'loadYear', year: 2026 })).rejects.toMatchObject({
      name: DbClientError.name,
      code: 'WRONG_KEY',
    });

    await dbClient.shutdown('manual');
    expect(workerRecords[0].terminated).toBe(true);
    expect(dbClient.isOpen).toBe(false);
    expect(dbClient.pid).toBeNull();
  });

  it('rejects pending RPC promises immediately on shutdown/lock/logout even when worker hangs', async () => {
    vi.useFakeTimers();
    const { dbClient } = await import('./dbClient');
    workerHandler = (worker, msg) => {
      if (msg.request.kind === 'start') {
        worker.respond({ id: msg.id, ok: true, result: { salt: new Uint8Array(32), created: false } });
      } else if (msg.request.kind === 'open') {
        worker.respond({ id: msg.id, ok: true, result: { schemaVersion: 1 } });
      }
      // Deliberately never respond to listYears or close.
    };

    await dbClient.start('pid-lock', 'acct-1');
    await dbClient.open(new Uint8Array(32));

    const pendingCall = dbClient.call({ kind: 'listYears' });
    const pendingAssertion = expect(pendingCall).rejects.toMatchObject({ code: 'NOT_OPEN' });
    emitAppEvent(VAULT_LOCKED_EVENT);

    await vi.advanceTimersByTimeAsync(500);
    await pendingAssertion;
    expect(workerRecords[0].terminated).toBe(true);

    // Also verifies APP_LOGOUT_EVENT triggers shutdown.
    await dbClient.start('pid-logout', 'acct-1');
    emitAppEvent(APP_LOGOUT_EVENT);
    await vi.advanceTimersByTimeAsync(500);
    expect(workerRecords[1].terminated).toBe(true);
  });

  it('handles BroadcastChannel takeover notification and requestTakeover retry', async () => {
    vi.useFakeTimers();
    const { dbClient } = await import('./dbClient');
    const movedAway = vi.fn();
    const unsub = dbClient.onMovedAway(movedAway);

    workerHandler = (worker, msg) => {
      if (msg.request.kind === 'start' || msg.request.kind === 'close') {
        worker.respond({
          id: msg.id,
          ok: true,
          result: msg.request.kind === 'start' ? { salt: new Uint8Array(32), created: false } : undefined,
        });
      }
    };

    await dbClient.start('pid-tab', 'acct-1');
    const otherTab = new MockBroadcastChannel('sm-eb-pid-tab');
    otherTab.postMessage({ type: 'takeover' });
    otherTab.postMessage({ type: 'takeover' }); // duplicate while shutting down fires listener once

    await vi.runAllTimersAsync();
    expect(movedAway).toHaveBeenCalledTimes(1);
    expect(workerRecords[0].terminated).toBe(true);
    unsub();

    // requestTakeover retries once after LOCKED_BY_OTHER_TAB.
    let startAttempts = 0;
    workerHandler = (worker, msg) => {
      if (msg.request.kind === 'start') {
        startAttempts++;
        if (startAttempts === 1) {
          worker.respond({
            id: msg.id,
            ok: false,
            error: { code: 'LOCKED_BY_OTHER_TAB', message: 'locked' },
          });
        } else {
          worker.respond({
            id: msg.id,
            ok: true,
            result: { salt: new Uint8Array(32).fill(3), created: false },
          });
        }
      } else if (msg.request.kind === 'wipe') {
        worker.respond({ id: msg.id, ok: true, result: undefined });
      }
    };

    const takeoverPromise = dbClient.requestTakeover('pid-tab', 'acct-1');
    await vi.advanceTimersByTimeAsync(150);
    const res = await takeoverPromise;
    expect(startAttempts).toBe(2);
    expect(res.salt[0]).toBe(3);

    await dbClient.call({ kind: 'wipe' });
    expect(workerRecords[workerRecords.length - 1].terminated).toBe(true);
    otherTab.close();
  });

  it('times out requestTakeover with LOCKED_BY_OTHER_TAB if lock never clears', async () => {
    vi.useFakeTimers();
    const { dbClient } = await import('./dbClient');
    workerHandler = (worker, msg) => {
      if (msg.request.kind === 'start') {
        worker.respond({
          id: msg.id,
          ok: false,
          error: { code: 'LOCKED_BY_OTHER_TAB', message: 'busy' },
        });
      }
    };

    const promise = dbClient.requestTakeover('pid-busy', 'acct-1');
    const assertion = expect(promise).rejects.toMatchObject({ code: 'LOCKED_BY_OTHER_TAB' });
    await vi.advanceTimersByTimeAsync(3100);
    await assertion;
  });

  it('deduplicates concurrent start() calls for the same store without killing the active worker (H-01)', async () => {
    const { dbClient } = await import('./dbClient');
    workerHandler = (worker, msg) => {
      if (msg.request.kind === 'start') {
        setTimeout(() => {
          worker.respond({
            id: msg.id,
            ok: true,
            result: { salt: new Uint8Array(32).fill(7), created: false },
          });
        }, 10);
      } else if (msg.request.kind === 'close') {
        worker.respond({ id: msg.id, ok: true, result: undefined });
      }
    };

    const p1 = dbClient.start('pid-same', 'acct-1', '1.1.0');
    const p2 = dbClient.start('pid-same', 'acct-1', '1.1.0');
    expect(p1).toBe(p2);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.salt[0]).toBe(7);
    expect(r2.salt[0]).toBe(7);
    expect(workerRecords).toHaveLength(1);
    expect(workerRecords[0].terminated).toBe(false);

    await dbClient.shutdown('manual');
  });

  it('handles pagehide, worker.onerror, and open() with a Uint8Array subarray (T-03)', async () => {
    const { dbClient } = await import('./dbClient');
    workerHandler = (worker, msg) => {
      if (msg.request.kind === 'start') {
        worker.respond({
          id: msg.id,
          ok: true,
          result: { salt: new Uint8Array(32), created: false },
        });
      } else if (msg.request.kind === 'open') {
        worker.respond({ id: msg.id, ok: true, result: { schemaVersion: 1 } });
      } else if (msg.request.kind === 'close') {
        worker.respond({ id: msg.id, ok: true, result: undefined });
      }
    };

    await dbClient.start('pid-sub', 'acct-1');
    const backing = new Uint8Array(64).fill(0xaa);
    const subarray = backing.subarray(16, 48);
    await dbClient.open(subarray);

    const openMsg = workerRecords[0].messages.find((m) => m.data.request.kind === 'open')!;
    const transferred = openMsg.transfer?.[0] as ArrayBuffer;
    expect(transferred).not.toBe(backing.buffer);
    expect(transferred.byteLength).toBe(32);
    expect(subarray.every((b) => b === 0)).toBe(true);
    expect(backing.slice(0, 16).every((b) => b === 0xaa)).toBe(true);

    // pagehide triggers shutdown.
    env.windowTarget.dispatchEvent(new Event('pagehide'));
    await new Promise((r) => setTimeout(r, 20));
    expect(workerRecords[0].terminated).toBe(true);
    expect(dbClient.isOpen).toBe(false);

    // worker.onerror terminates immediately and rejects pending calls.
    await dbClient.start('pid-err', 'acct-1');
    const pending = dbClient.call({ kind: 'listYears' });
    workerRecords[1].instance.onerror?.(new Event('error'));
    await expect(pending).rejects.toMatchObject({ code: 'NOT_OPEN' });
    expect(workerRecords[1].terminated).toBe(true);
  });

  it('waits for an in-flight wipe in shutdown() instead of terminating immediately (M-11)', async () => {
    vi.useFakeTimers();
    const { dbClient } = await import('./dbClient');
    let finishWipe!: () => void;

    workerHandler = (worker, msg) => {
      if (msg.request.kind === 'start') {
        worker.respond({
          id: msg.id,
          ok: true,
          result: { salt: new Uint8Array(32), created: false },
        });
      } else if (msg.request.kind === 'wipe') {
        finishWipe = () => worker.respond({ id: msg.id, ok: true, result: undefined });
      }
    };

    await dbClient.start('pid-wipe', 'acct-1');
    const wipePromise = dbClient.call({ kind: 'wipe' });
    const shutdownPromise = dbClient.shutdown('lock');

    // After 600ms (> CLOSE_TIMEOUT_MS), worker should still be alive waiting for wipe.
    await vi.advanceTimersByTimeAsync(600);
    expect(workerRecords[0].terminated).toBe(false);

    finishWipe();
    await Promise.all([wipePromise, shutdownPromise]);
    expect(workerRecords[0].terminated).toBe(true);
  });

  it('notifies onUnexpectedClose on pageshow(persisted) and worker.onerror, clears lastStartArgs on lock/logout, and zeroes keyBuffer on postMessage throw (L-02, L-07)', async () => {
    const { dbClient } = await import('./dbClient');
    const onUnexpected = vi.fn();
    const unsub = dbClient.onUnexpectedClose!(onUnexpected);

    workerHandler = (worker, msg) => {
      if (msg.request.kind === 'start') {
        worker.respond({
          id: msg.id,
          ok: true,
          result: { salt: new Uint8Array(32), created: false },
        });
      } else if (msg.request.kind === 'close') {
        worker.respond({ id: msg.id, ok: true, result: undefined });
      }
    };

    await dbClient.start('pid-l02', 'acct-l02');

    // Synchronous postMessage failure in open() zeroes keyBuffer before rethrowing.
    const keyBytes = new Uint8Array(32).fill(0x55);
    const origPostMessage = workerRecords[0].instance.postMessage.bind(workerRecords[0].instance);
    workerRecords[0].instance.postMessage = () => {
      throw new Error('postMessage failed');
    };
    await expect(dbClient.open(keyBytes)).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(keyBytes.every((b) => b === 0)).toBe(true);
    workerRecords[0].instance.postMessage = origPostMessage;

    // worker.onerror notifies unexpected close.
    workerRecords[0].instance.onerror?.(new Event('error'));
    expect(onUnexpected).toHaveBeenCalledTimes(1);

    // pageshow with persisted=true when closed notifies unexpected close.
    const pageshowEvent = Object.assign(new Event('pageshow'), { persisted: true });
    env.windowTarget.dispatchEvent(pageshowEvent);
    expect(onUnexpected).toHaveBeenCalledTimes(2);

    // VAULT_LOCKED_EVENT clears lastStartArgs so requestTakeover() without args fails.
    await dbClient.start('pid-l02-b', 'acct-l02');
    emitAppEvent(VAULT_LOCKED_EVENT);
    await expect(dbClient.requestTakeover()).rejects.toMatchObject({ code: 'INTERNAL' });

    unsub();
  });
});
