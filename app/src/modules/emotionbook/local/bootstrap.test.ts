import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptData, generateAgeIdentity, type AgeIdentity } from '../../../lib/crypto';
import { UnauthorizedError } from '../../../lib/storage';
import { installMockBrowserEnv, type MockWindowEnv } from '../../../test/browserEnv';
import { FakeDriveGateway } from '../../../test/fakeDriveGateway';
import { createInMemoryDbClient, openMemoryDb } from '../../../test/sqlite3mcNode';
import { serializeMonthFile } from '../data/codec';
import { getLiveSyncState } from '../sync/liveState';
import { readStatusBeacon } from '../sync/statusBeacon';
import { bootstrapLocalStore } from './bootstrap';
import { DbClientError } from './dbClient';

describe('bootstrapLocalStore (WP-7)', () => {
  let identity: AgeIdentity;
  let env: MockWindowEnv;

  beforeAll(async () => {
    identity = await generateAgeIdentity();
  });

  beforeEach(() => {
    env = installMockBrowserEnv();
  });

  afterEach(() => {
    env.restore();
  });

  async function seedMonth(
    gateway: FakeDriveGateway,
    month: string,
    id: string,
    dateIso: string,
    updatedAt: number,
    situation: string
  ) {
    const json = serializeMonthFile(
      month,
      [
        {
          payload: JSON.stringify({
            id,
            dateTime: dateIso,
            situation,
            automaticThoughts: '',
            emotionIntensity: 50,
          }),
          updatedAt,
        },
      ],
      [],
      updatedAt
    );
    return gateway.seedFile(`${month}.age`, await encryptData(identity.publicKey, json));
  }

  async function seedLegacy(
    gateway: FakeDriveGateway,
    year: string,
    records: Array<{ id: string; dateTime: string; situation: string }>
  ) {
    const json = JSON.stringify({
      version: 1,
      year,
      records: records.map((r) => ({ ...r, automaticThoughts: '', emotionIntensity: 50 })),
    });
    return gateway.seedFile(`${year}.age`, await encryptData(identity.publicKey, json));
  }

  it('downloads monthly and legacy files, keeps unsynced count 0, marks legacy months migration-dirty, and skips already merged files on resume', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const pid = 'pid-boot';
      const now = Date.parse('2026-12-22T12:00:00.000Z');

      const m1 = await seedMonth(gateway, '2026-11', 'm-nov', '2026-11-10T09:00:00.000Z', now - 1000, 'Nov v2');
      await seedMonth(gateway, '2026-12', 'm-dec', '2026-12-10T09:00:00.000Z', now - 500, 'Dec v2');
      await seedLegacy(gateway, '2024', [
        { id: 'l-24', dateTime: new Date(2024, 5, 1, 9, 0).toISOString(), situation: 'Legacy 2024' },
      ]);
      await seedLegacy(gateway, '2025', [
        { id: 'l-25', dateTime: new Date(2025, 2, 1, 9, 0).toISOString(), situation: 'Legacy 2025' },
      ]);

      // Simulate interrupted bootstrap: 2026-11.age was already committed.
      await client.call({
        kind: 'mergeRemote',
        file: { name: '2026-11.age', id: m1.id, md5: m1.md5Checksum, kind: 'month', partitionKey: '2026-11' },
        rows: [],
        tombstones: [],
        now,
      });

      const progressEvents: Array<{ done: number; total: number }> = [];
      const ensureFreshToken = vi.fn(async () => {});

      const result = await bootstrapLocalStore(
        { gateway, identity, db: client, pid, ensureFreshToken, now: () => now },
        (p) => progressEvents.push(p)
      );

      expect(ensureFreshToken).toHaveBeenCalledTimes(1);
      expect(result.totalFiles).toBe(4);
      expect(result.skippedFiles).toBe(1);
      expect(result.pulledFiles.sort()).toEqual(['2024.age', '2025.age', '2026-12.age']);
      expect(gateway.getStats().downloadedNames).not.toContain('2026-11.age');
      expect(progressEvents[0]).toEqual({ done: 1, total: 4 });
      expect(progressEvents[progressEvents.length - 1]).toEqual({ done: 4, total: 4 });

      const summary = await client.call({ kind: 'getSyncSummary' });
      expect(summary.bootstrapState).toBe('complete');
      expect(summary.unsyncedCount).toBe(0);
      expect(summary.unsyncedSince).toBeNull();
      expect(summary.lastSyncAt).toBe(now);

      const dirty = await client.call({ kind: 'getDirtyMonths' });
      expect(dirty.map((d) => [d.monthKey, d.reason])).toEqual([
        ['2024-06', 'migration'],
        ['2025-03', 'migration'],
      ]);

      expect(readStatusBeacon(pid)).toEqual({
        v: 1,
        enrolled: true,
        lastSyncAt: now,
        unsyncedSince: null,
        lastError: null,
      });
      expect(getLiveSyncState(pid).unsyncedCount).toBe(0);
      expect(getLiveSyncState(pid).bootstrapComplete).toBe(true);
    } finally {
      db.close();
    }
  });

  it('sanitizes decrypt/parse errors without leaking record content', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      gateway.seedFile('2026-12.age', new TextEncoder().encode('SECRET_CORRUPT_CONTENT_XYZ'));

      await expect(
        bootstrapLocalStore({ gateway, identity, db: client })
      ).rejects.toThrow('Failed to decrypt or parse 2026-12.age.');
    } finally {
      db.close();
    }
  });

  it('propagates UnauthorizedError and DbClientError unmodified on download failure (M-04)', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      await seedMonth(gateway, '2026-12', 'm1', '2026-12-01T00:00:00.000Z', 1000, 'test');

      gateway.download = async () => {
        throw new UnauthorizedError();
      };
      await expect(
        bootstrapLocalStore({ gateway, identity, db: client })
      ).rejects.toBeInstanceOf(UnauthorizedError);

      gateway.download = async () => {
        throw new DbClientError('QUOTA', 'Full');
      };
      await expect(
        bootstrapLocalStore({ gateway, identity, db: client })
      ).rejects.toMatchObject({ code: 'QUOTA' });
    } finally {
      db.close();
    }
  });

  it('deduplicates concurrent bootstrapLocalStore calls and shares progress (H-01)', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      await seedMonth(gateway, '2026-12', 'm1', '2026-12-01T00:00:00.000Z', 1000, 'test');

      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      const origList = gateway.list.bind(gateway);
      gateway.list = async () => {
        await listGate;
        return origList();
      };

      const p1Progress: Array<{ done: number; total: number }> = [];
      const p2Progress: Array<{ done: number; total: number }> = [];
      const p1 = bootstrapLocalStore({ gateway, identity, db: client, pid: 'pid-b' }, (p) =>
        p1Progress.push(p)
      );
      const p2 = bootstrapLocalStore({ gateway, identity, db: client, pid: 'pid-b' }, (p) =>
        p2Progress.push(p)
      );

      releaseList();
      await Promise.all([p1, p2]);
      expect(gateway.getStats().listCalls).toBe(1);
      expect(gateway.getStats().downloadCalls).toBe(1);
      expect(p1Progress.length).toBeGreaterThan(0);
      expect(p2Progress).toEqual(p1Progress);
    } finally {
      db.close();
    }
  });
});
