import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptData, encryptData, generateAgeIdentity, type AgeIdentity } from '../../../lib/crypto';
import { UnauthorizedError } from '../../../lib/storage';
import { installMockBrowserEnv, type MockWindowEnv } from '../../../test/browserEnv';
import { FakeDriveGateway } from '../../../test/fakeDriveGateway';
import { createInMemoryDbClient, openMemoryDb } from '../../../test/sqlite3mcNode';
import { parseRemoteFile, serializeMonthFile } from '../data/codec';
import { prepareRecord, toRecordRow } from '../data/prepareRecord';
import { readStatusBeacon } from '../sync/statusBeacon';
import * as dbOps from './dbOps';
import { syncEmotionBook } from './syncEngine';

function makeRow(id: string, date: Date, situation: string, updatedAt: number, monthKey?: string) {
  return toRecordRow(
    prepareRecord(
      {
        dateTime: date,
        situation,
        automaticThoughts: '',
        emotionIntensity: 50,
      },
      { id }
    ),
    updatedAt,
    monthKey
  );
}

describe('syncEmotionBook (WP-8)', () => {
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

  async function encryptMonth(
    month: string,
    records: Array<{ id: string; dateTime: string; situation: string; updatedAt: number }>,
    tombstones: Array<{ id: string; deletedAt: number }> = [],
    now: number = Date.now()
  ) {
    const json = serializeMonthFile(
      month,
      records.map((r) => ({
        payload: JSON.stringify({
          id: r.id,
          dateTime: r.dateTime,
          situation: r.situation,
          automaticThoughts: '',
          emotionIntensity: 50,
        }),
        updatedAt: r.updatedAt,
      })),
      tombstones,
      now
    );
    return encryptData(identity.publicKey, json);
  }

  it('performs exactly 1 list and 1 upload for a typical single-dirty-month sync, then 0 uploads on re-sync', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const pid = 'pid-typical';
      let clock = Date.parse('2026-12-22T12:00:00.000Z');
      const ensureFreshToken = vi.fn(async () => {});

      dbOps.putRecord(db, makeRow('r1', new Date(2026, 11, 20, 9, 0), 'One local record', clock), clock);

      const report = await syncEmotionBook(
        { gateway, identity, db: client, pid, ensureFreshToken, now: () => clock },
        { reason: 'manual' }
      );

      expect(ensureFreshToken).toHaveBeenCalledTimes(1);
      expect(gateway.getStats().listCalls).toBe(1);
      expect(gateway.getStats().downloadCalls).toBe(0);
      expect(gateway.getStats().uploadCalls).toBe(1);
      expect(gateway.getStats().uploadedNames).toEqual(['2026-12.age']);
      expect(report.uploaded).toEqual(['2026-12.age']);
      expect(report.pulled).toEqual([]);
      expect(readStatusBeacon(pid)?.unsyncedSince).toBeNull();
      expect(readStatusBeacon(pid)?.lastSyncAt).toBe(clock);

      // Second sync with no changes: 1 list, 0 downloads, 0 uploads.
      gateway.resetStats();
      clock += 60_000;
      const report2 = await syncEmotionBook(
        { gateway, identity, db: client, pid, ensureFreshToken, now: () => clock },
        { reason: 'manual' }
      );
      expect(gateway.getStats().listCalls).toBe(1);
      expect(gateway.getStats().downloadCalls).toBe(0);
      expect(gateway.getStats().uploadCalls).toBe(0);
      expect(report2.uploaded).toEqual([]);
      expect(report2.pulled).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('pulls changed remote files with LWW merge and only re-uploads when local was newer', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');

      // Local r1 (newer than remote) and local r2 (older than remote) in 2026-12.
      dbOps.putRecord(db, makeRow('r1', new Date(2026, 11, 10, 9, 0), 'Local newer', t0 + 5000, '2026-12'), t0);
      dbOps.putRecord(db, makeRow('r2', new Date(2026, 11, 11, 9, 0), 'Local older', t0 + 1000, '2026-12'), t0);

      gateway.seedFile(
        '2026-12.age',
        await encryptMonth(
          '2026-12',
          [
            { id: 'r1', dateTime: new Date(2026, 11, 10, 9, 0).toISOString(), situation: 'Remote older', updatedAt: t0 + 2000 },
            { id: 'r2', dateTime: new Date(2026, 11, 11, 9, 0).toISOString(), situation: 'Remote newer', updatedAt: t0 + 9000 },
          ],
          [],
          t0 + 9000
        )
      );

      const report = await syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 + 10_000 },
        { reason: 'manual' }
      );
      expect(report.pulled).toEqual(['2026-12.age']);
      expect(report.remoteWins).toBe(1);
      expect(report.uploaded).toEqual(['2026-12.age']);

      const decrypted = parseRemoteFile(
        '2026-12.age',
        await decryptData(identity.secretKey, gateway.getBytes('2026-12.age')!)
      );
      const byId = new Map(decrypted.rows.map((r) => [r.id, r.situation]));
      expect(byId.get('r1')).toBe('Local newer');
      expect(byId.get('r2')).toBe('Remote newer');
    } finally {
      db.close();
    }
  });

  it('uploads destination month before source on moves so an interrupted sync never loses a record from Drive', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');

      // Initial record synced in 2026-01.
      dbOps.putRecord(db, makeRow('move-me', new Date(2026, 0, 10, 9, 0), 'In Jan', t0, '2026-01'), t0);
      await syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 },
        { reason: 'manual' }
      );

      // Move to 2026-02. Fail the source-month trash/cleanup call.
      dbOps.putRecord(db, makeRow('move-me', new Date(2026, 1, 10, 9, 0), 'In Feb', t0 + 1000, '2026-02'), t0 + 1000);
      gateway.onBeforeTrash = (file) => {
        if (file.name === '2026-01.age') {
          throw new Error('Network error during trash');
        }
      };

      await expect(
        syncEmotionBook(
          { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 + 1000 },
          { reason: 'manual' }
        )
      ).rejects.toThrow();

      // Destination 2026-02.age already exists on Drive with the record; 2026-01.age is still intact and dirty.
      const febParsed = parseRemoteFile(
        '2026-02.age',
        await decryptData(identity.secretKey, gateway.getBytes('2026-02.age')!)
      );
      expect(febParsed.rows.map((r) => r.id)).toEqual(['move-me']);
      expect(gateway.hasFile('2026-01.age')).toBe(true);
      expect(dbOps.getDirtyMonths(db).map((d) => d.monthKey)).toEqual(['2026-01']);

      // Retry after clearing fault completes cleanly and trashes the emptied source month.
      gateway.onBeforeTrash = undefined;
      const retryReport = await syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 + 2000 },
        { reason: 'manual' }
      );
      expect(retryReport.trashed).toEqual(['2026-01.age']);
      expect(gateway.isTrashed('2026-01.age')).toBe(true);
      expect(dbOps.getDirtyMonths(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('keeps writes made during an in-flight sync dirty for the next sync', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');
      dbOps.putRecord(db, makeRow('r1', new Date(2026, 11, 1, 9, 0), 'Before sync', t0, '2026-12'), t0);

      gateway.onBeforeUpload = () => {
        // Concurrent local write arrives after exportMonth snapshot.
        dbOps.putRecord(db, makeRow('r2', new Date(2026, 11, 2, 9, 0), 'During sync', t0 + 500, '2026-12'), t0 + 500);
        gateway.onBeforeUpload = undefined;
      };

      await syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 + 100 },
        { reason: 'manual' }
      );

      expect(dbOps.getDirtyMonths(db).map((d) => d.monthKey)).toEqual(['2026-12']);
      expect(dbOps.getSyncSummary(db).unsyncedCount).toBe(1);

      // Next sync uploads r2 and clears dirty state.
      await syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 + 1000 },
        { reason: 'manual' }
      );
      expect(dbOps.getDirtyMonths(db)).toEqual([]);
      const parsed = parseRemoteFile(
        '2026-12.age',
        await decryptData(identity.secretKey, gateway.getBytes('2026-12.age')!)
      );
      expect(parsed.rows.map((r) => r.id).sort()).toEqual(['r1', 'r2']);
    } finally {
      db.close();
    }
  });

  it('trashes legacy year files only after verifying all IDs (including moved records) exist in monthly files', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');

      const legacyJson = JSON.stringify({
        version: 1,
        year: '2025',
        records: [
          { id: 'leg-a', dateTime: new Date(2025, 0, 5, 9, 0).toISOString(), situation: 'Stay in 2025-01', automaticThoughts: '', emotionIntensity: 50 },
          { id: 'leg-b', dateTime: new Date(2025, 1, 5, 9, 0).toISOString(), situation: 'Moved to 2026-03', automaticThoughts: '', emotionIntensity: 50 },
        ],
      });
      gateway.seedFile('2025.age', await encryptData(identity.publicKey, legacyJson));

      // Seed 2026-03 with leg-b already moved, simulating a record migrated across year boundaries.
      gateway.seedFile(
        '2026-03.age',
        await encryptMonth(
          '2026-03',
          [{ id: 'leg-b', dateTime: new Date(2026, 2, 5, 9, 0).toISOString(), situation: 'Moved to 2026-03', updatedAt: t0 + 100 }],
          [],
          t0 + 100
        )
      );

      const report = await syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 + 200 },
        { reason: 'manual' }
      );

      expect(report.uploaded).toEqual(['2025-01.age']);
      expect(report.trashed).toEqual(['2025.age']);
      expect(gateway.isTrashed('2025.age')).toBe(true);
      expect(dbOps.getDriveFiles(db).find((f) => f.name === '2025.age')?.state).toBe('trashed');

      // Re-running sync changes nothing.
      gateway.resetStats();
      const report2 = await syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 + 300 },
        { reason: 'manual' }
      );
      expect(gateway.getStats().listCalls).toBe(1);
      expect(gateway.getStats().downloadCalls).toBe(0);
      expect(gateway.getStats().uploadCalls).toBe(0);
      expect(gateway.getStats().trashCalls).toBe(0);
      expect(report2.trashed).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('continues pulling remaining files on per-file pull failure and records sanitized error on UnauthorizedError', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const pid = 'pid-err';
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');

      gateway.seedFile('2026-10.age', new TextEncoder().encode('CORRUPT_DATA'));
      gateway.seedFile(
        '2026-11.age',
        await encryptMonth(
          '2026-11',
          [{ id: 'ok-nov', dateTime: new Date(2026, 10, 5, 9, 0).toISOString(), situation: 'Good file', updatedAt: t0 }],
          [],
          t0
        )
      );

      await expect(
        syncEmotionBook(
          { gateway, identity, db: client, pid, ensureFreshToken: async () => {}, now: () => t0 },
          { reason: 'manual' }
        )
      ).rejects.toThrow('Failed to pull 2026-10.age.');

      // Healthy file 2026-11.age was still pulled and merged.
      expect(dbOps.loadYear(db, 2026)).toHaveLength(1);
      expect(readStatusBeacon(pid)?.lastError).toBe('Failed to pull 2026-10.age.');

      await expect(
        syncEmotionBook(
          {
            gateway,
            identity,
            db: client,
            pid,
            ensureFreshToken: async () => {
              throw new UnauthorizedError();
            },
            now: () => t0,
          },
          { reason: 'manual' }
        )
      ).rejects.toBeInstanceOf(UnauthorizedError);
      expect(readStatusBeacon(pid)?.lastError).toBe('Google Drive session expired. Please reconnect.');
    } finally {
      db.close();
    }
  });

  it('deduplicates concurrent syncEmotionBook calls in the same tab (single-flight)', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      const origList = gateway.list.bind(gateway);
      gateway.list = async () => {
        await listGate;
        return origList();
      };

      const p1 = syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {} },
        { reason: 'manual' }
      );
      const p2 = syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {} },
        { reason: 'app-open' }
      );
      expect(p1).toBe(p2);
      releaseList();
      await Promise.all([p1, p2]);
      expect(gateway.getStats().listCalls).toBe(1);
    } finally {
      db.close();
    }
  });

  it('skips pushing or trashing a dirty month whose remote pull failed (C-01)', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const pid = 'pid-c01';
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');

      // 2026-01 has remote changes, AND local moved/deleted its record so local 2026-01 is empty (dirty).
      const janBytes = await encryptMonth(
        '2026-01',
        [{ id: 'r-remote', dateTime: new Date(2026, 0, 5, 9, 0).toISOString(), situation: 'Remote only', updatedAt: t0 + 100 }],
        [],
        t0 + 100
      );
      gateway.seedFile('2026-01.age', janBytes);
      // Mark local 2026-01 dirty with an empty snapshot (move out).
      dbOps.putRecord(db, makeRow('r-moved', new Date(2026, 0, 2, 9, 0), 'Old', t0, '2026-01'), t0);
      dbOps.putRecord(db, makeRow('r-moved', new Date(2026, 1, 2, 9, 0), 'Moved', t0 + 500, '2026-02'), t0 + 500);

      // Fail downloading 2026-01.age.
      const origDownload = gateway.download.bind(gateway);
      gateway.download = async (file) => {
        if (file.name === '2026-01.age') {
          throw new Error('HTTP 500 transient failure');
        }
        return origDownload(file);
      };

      await expect(
        syncEmotionBook(
          { gateway, identity, db: client, pid, ensureFreshToken: async () => {}, now: () => t0 + 1000 },
          { reason: 'manual' }
        )
      ).rejects.toThrow('Failed to pull 2026-01.age');

      // 2026-01.age must NOT be overwritten or trashed, and remains dirty.
      expect(gateway.isTrashed('2026-01.age')).toBe(false);
      expect(gateway.getBytes('2026-01.age')).toEqual(janBytes);
      expect(dbOps.getDirtyMonths(db).map((d) => d.monthKey)).toContain('2026-01');
      // Healthy dirty month 2026-02 still pushed cleanly.
      expect(gateway.hasFile('2026-02.age')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('keeps legacy file on Drive when verifyLegacyMigrated returns false (T-03)', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');

      const legacyJson = JSON.stringify({
        version: 1,
        year: '2025',
        records: [
          { id: 'leg-1', dateTime: new Date(2025, 0, 5, 9, 0).toISOString(), situation: 'One', automaticThoughts: '', emotionIntensity: 50 },
          { id: 'leg-2', dateTime: new Date(2025, 1, 5, 9, 0).toISOString(), situation: 'Two', automaticThoughts: '', emotionIntensity: 50 },
        ],
      });
      gateway.seedFile('2025.age', await encryptData(identity.publicKey, legacyJson));

      // Seed 2025-01.age with leg-1, but overwrite 2025-02.age with an empty month file before verify.
      const emptyFebBytes = await encryptMonth('2025-02', [], [], t0);
      const origUpload = gateway.upload.bind(gateway);
      gateway.upload = async (name, bytes) => {
        const meta = await origUpload(name, bytes);
        if (name === '2025-02.age') {
          gateway.seedFile('2025-02.age', emptyFebBytes);
        }
        return meta;
      };

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const report = await syncEmotionBook(
          { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 },
          { reason: 'manual' }
        );
        expect(report.trashed).not.toContain('2025.age');
        expect(gateway.isTrashed('2025.age')).toBe(false);
        expect(dbOps.getDriveFiles(db).find((f) => f.name === '2025.age')?.state).toBe('active');
      } finally {
        warnSpy.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  it('trashes a month file when only expired (>365d) tombstones remain (T-03)', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');
      const MS_PER_DAY = 24 * 60 * 60 * 1000;

      // Seed a month file containing a record.
      dbOps.putRecord(db, makeRow('old-rec', new Date(2025, 0, 5, 9, 0), 'Old', t0 - 400 * MS_PER_DAY, '2025-01'), t0 - 400 * MS_PER_DAY);
      await syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 - 400 * MS_PER_DAY },
        { reason: 'manual' }
      );
      expect(gateway.hasFile('2025-01.age')).toBe(true);

      // Delete it 366 days before t0 so the tombstone is expired on sync at t0.
      dbOps.deleteRecord(db, 'old-rec', t0 - 366 * MS_PER_DAY, t0 - 366 * MS_PER_DAY);
      const report = await syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 },
        { reason: 'manual' }
      );

      expect(report.trashed).toEqual(['2025-01.age']);
      expect(gateway.isTrashed('2025-01.age')).toBe(true);
      expect(dbOps.getDriveFiles(db).find((f) => f.name === '2025-01.age')).toBeUndefined();
      expect(dbOps.getDirtyMonths(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('records sanitized error when ensureFreshToken fails with a non-auth error (T-03)', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const pid = 'pid-tok-fail';

      await expect(
        syncEmotionBook(
          {
            gateway,
            identity,
            db: client,
            pid,
            ensureFreshToken: async () => {
              throw new Error('Failed to fetch token');
            },
          },
          { reason: 'manual' }
        )
      ).rejects.toThrow('Network error while syncing with Google Drive.');
      expect(readStatusBeacon(pid)?.lastError).toBe('Network error while syncing with Google Drive.');
    } finally {
      db.close();
    }
  });

  it('does not re-upload a month when remote LWW win overwrites the only dirty local edit (M-08)', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');

      dbOps.putRecord(db, makeRow('r-lose', new Date(2026, 11, 10, 9, 0), 'Local older', t0 + 1000, '2026-12'), t0);
      gateway.seedFile(
        '2026-12.age',
        await encryptMonth(
          '2026-12',
          [{ id: 'r-lose', dateTime: new Date(2026, 11, 10, 9, 0).toISOString(), situation: 'Remote newer', updatedAt: t0 + 9000 }],
          [],
          t0 + 9000
        )
      );

      const report = await syncEmotionBook(
        { gateway, identity, db: client, ensureFreshToken: async () => {}, now: () => t0 + 10_000 },
        { reason: 'manual' }
      );
      expect(report.pulled).toEqual(['2026-12.age']);
      expect(report.remoteWins).toBe(1);
      expect(report.uploaded).toEqual([]);
      expect(gateway.getStats().uploadCalls).toBe(0);
      expect(dbOps.getDirtyMonths(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('scopes inFlightSync by pid, shares progress callbacks, and counts tombstone wins in remoteWins (L-04, L-07)', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      const gateway = new FakeDriveGateway();
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');

      dbOps.putRecord(db, makeRow('live-to-del', new Date(2026, 11, 5, 9, 0), 'Local live', t0, '2026-12'), t0);
      gateway.seedFile(
        '2026-12.age',
        await encryptMonth(
          '2026-12',
          [],
          [
            { id: 'live-to-del', deletedAt: t0 + 5000 }, // remote tombstone overwrites local live -> remoteWin
            { id: 'remote-stub', deletedAt: t0 + 4000 }, // stub insert -> NOT a remoteWin
          ],
          t0 + 5000
        )
      );

      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      const origList = gateway.list.bind(gateway);
      gateway.list = async () => {
        await listGate;
        return origList();
      };

      const progressA: string[] = [];
      const progressB: string[] = [];
      const p1 = syncEmotionBook(
        { gateway, identity, db: client, pid: 'pid-a', ensureFreshToken: async () => {}, now: () => t0 + 6000 },
        { reason: 'manual' },
        (p) => progressA.push(p.phase)
      );
      const p2 = syncEmotionBook(
        { gateway, identity, db: client, pid: 'pid-a', ensureFreshToken: async () => {}, now: () => t0 + 6000 },
        { reason: 'manual' },
        (p) => progressB.push(p.phase)
      );
      expect(p1).toBe(p2);

      // Different pid queues behind p1 rather than returning p1's promise.
      const p3 = syncEmotionBook(
        { gateway, identity, db: client, pid: 'pid-b', ensureFreshToken: async () => {}, now: () => t0 + 7000 },
        { reason: 'manual' }
      );
      expect(p3).not.toBe(p1);

      releaseList();
      const [reportA, , reportB] = await Promise.all([p1, p2, p3]);
      expect(reportA.remoteWins).toBe(1);
      expect(progressA.length).toBeGreaterThan(0);
      expect(progressB).toEqual(progressA);
      expect(reportB.pulled).toEqual([]);
    } finally {
      db.close();
    }
  });
});
