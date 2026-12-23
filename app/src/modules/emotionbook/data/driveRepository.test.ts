import { beforeAll, describe, expect, it } from 'vitest';
import { decryptData, encryptData, generateAgeIdentity, type AgeIdentity } from '../../../lib/crypto';
import { FakeDriveGateway } from '../../../test/fakeDriveGateway';
import { parseRemoteFile } from './codec';
import { DriveEmotionBookRepository } from './driveRepository';

describe('DriveEmotionBookRepository (WP-4)', () => {
  let identity: AgeIdentity;

  beforeAll(async () => {
    identity = await generateAgeIdentity();
  });

  async function seedLegacyYear(
    gateway: FakeDriveGateway,
    year: string,
    records: Array<{
      id: string;
      dateTime: string;
      situation: string;
      automaticThoughts?: string;
      emotionIntensity?: number;
      coreEmotion?: string;
    }>
  ) {
    const json = JSON.stringify({
      version: 1,
      year,
      updatedAt: `${year}-12-31T00:00:00.000Z`,
      records: records.map((r) => ({
        automaticThoughts: '',
        emotionIntensity: 50,
        ...r,
      })),
    });
    const encrypted = await encryptData(identity.publicKey, json);
    gateway.seedFile(`${year}.age`, encrypted);
  }

  it('merges legacy and v2 monthly files, creates minimal v2 month files without copying legacy, and avoids extra list calls', async () => {
    let clock = Date.parse('2026-12-22T10:00:00.000Z');
    const gateway = new FakeDriveGateway();
    await seedLegacyYear(gateway, '2025', [
      { id: 'leg-1', dateTime: new Date(2025, 0, 10, 9, 0).toISOString(), situation: 'Legacy Jan' },
      { id: 'leg-2', dateTime: new Date(2025, 1, 15, 9, 0).toISOString(), situation: 'Legacy Feb' },
    ]);

    const repo = new DriveEmotionBookRepository(gateway, identity, () => clock);
    expect(repo.mode).toBe('drive');
    expect(await repo.listYears()).toEqual(['2025']);
    const loaded2025 = await repo.loadYear('2025');
    expect(loaded2025.map((r) => r.id)).toEqual(['leg-2', 'leg-1']);

    gateway.resetStats();

    // Create in 2025-01: exactly 1 upload, 0 list calls, does not copy leg-2.
    clock += 1000;
    const created = await repo.create({
      dateTime: new Date(2025, 0, 20, 12, 0),
      situation: 'New Jan entry',
      automaticThoughts: 'Fresh thought',
      emotionIntensity: 60,
    });
    const createStats = gateway.getStats();
    expect(createStats.listCalls).toBe(0);
    expect(createStats.uploadCalls).toBe(1);
    expect(createStats.uploadedNames).toEqual(['2025-01.age']);

    const monthBytes = gateway.getBytes('2025-01.age')!;
    const parsedMonth = parseRemoteFile(
      '2025-01.age',
      await decryptData(identity.secretKey, monthBytes)
    );
    expect(parsedMonth.rows.map((r) => r.id)).toEqual([created.id]);

    // Same-month update: exactly 1 upload, 0 list calls.
    gateway.resetStats();
    clock += 1000;
    await repo.update(created.id, {
      dateTime: new Date(2025, 0, 21, 12, 0),
      situation: 'Edited Jan entry',
      automaticThoughts: 'Updated thought',
      emotionIntensity: 40,
    });
    const sameMonthStats = gateway.getStats();
    expect(sameMonthStats.listCalls).toBe(0);
    expect(sameMonthStats.uploadCalls).toBe(1);
    expect(sameMonthStats.uploadedNames).toEqual(['2025-01.age']);

    // Cross-month move: 2 operations, destination uploaded FIRST, emptied source trashed.
    gateway.resetStats();
    clock += 1000;
    await repo.update(created.id, {
      dateTime: new Date(2025, 2, 5, 12, 0),
      situation: 'Moved to March',
      automaticThoughts: 'Moved thought',
      emotionIntensity: 45,
    });
    const moveStats = gateway.getStats();
    expect(moveStats.listCalls).toBe(0);
    expect(moveStats.uploadedNames).toEqual(['2025-03.age']);
    expect(moveStats.trashedNames).toEqual(['2025-01.age']);
    expect(gateway.hasFile('2025-03.age')).toBe(true);
    expect(gateway.isTrashed('2025-01.age')).toBe(true);

    // Moving a legacy-only record only uploads the destination month.
    gateway.resetStats();
    clock += 1000;
    await repo.update('leg-1', {
      dateTime: new Date(2026, 0, 10, 9, 0),
      situation: 'Moved legacy Jan to 2026',
      automaticThoughts: '',
      emotionIntensity: 55,
    });
    expect(gateway.getStats().uploadedNames).toEqual(['2026-01.age']);
    expect(gateway.getStats().listCalls).toBe(0);
    expect(await repo.listYears()).toEqual(['2026', '2025']);

    // Deleting a legacy-only record writes a tombstone to its month file so it beats the legacy copy.
    gateway.resetStats();
    clock += 1000;
    await repo.remove(loaded2025.find((r) => r.id === 'leg-2')!);
    expect(gateway.getStats().uploadedNames).toEqual(['2025-02.age']);
    expect(gateway.getStats().listCalls).toBe(0);

    // Fresh repository instance: deleted leg-2 is suppressed by its tombstone in 2025-02.age,
    // and exportAll deduplicates leg-1 (moved from legacy 2025.age to 2026-01.age) via mergeView.
    const repo2 = new DriveEmotionBookRepository(gateway, identity, () => clock);
    expect((await repo2.loadYear('2025')).map((r) => r.id)).not.toContain('leg-2');
    expect((await repo2.loadYear('2026')).map((r) => r.id)).toEqual(['leg-1']);
    const exported = await repo2.exportAll();
    expect(exported.map((r) => r.id)).toEqual(['leg-1', created.id]);
    expect(exported.find((r) => r.id === 'leg-1')?.situation).toBe('Moved legacy Jan to 2026');
  });

  it('uploads destination month before source when failing during cross-month move', async () => {
    let clock = Date.parse('2026-12-22T10:00:00.000Z');
    const gateway = new FakeDriveGateway();
    const repo = new DriveEmotionBookRepository(gateway, identity, () => clock);

    const a = await repo.create({
      dateTime: new Date(2026, 0, 10, 9, 0),
      situation: 'Stay in Jan',
      automaticThoughts: '',
      emotionIntensity: 30,
    });
    clock += 1000;
    const b = await repo.create({
      dateTime: new Date(2026, 0, 15, 9, 0),
      situation: 'Move to Feb',
      automaticThoughts: '',
      emotionIntensity: 40,
    });
    expect(a.id).not.toBe(b.id);

    gateway.resetStats();
    const uploadOrder: string[] = [];
    gateway.onBeforeUpload = (name) => {
      uploadOrder.push(name);
      if (name === '2026-01.age') {
        throw new Error('Simulated upload failure');
      }
    };

    clock += 1000;
    await expect(
      repo.update(b.id, {
        dateTime: new Date(2026, 1, 20, 9, 0),
        situation: 'Moved to Feb',
        automaticThoughts: '',
        emotionIntensity: 45,
      })
    ).rejects.toThrow(/Simulated/);

    expect(uploadOrder).toEqual(['2026-02.age', '2026-01.age']);
    // Destination already has the moved record on Drive even though source cleanup failed.
    const feb = parseRemoteFile(
      '2026-02.age',
      await decryptData(identity.secretKey, gateway.getBytes('2026-02.age')!)
    );
    expect(feb.rows.map((r) => r.id)).toEqual([b.id]);
  });

  it('exportAll and importAll deduplicate existing and batch ids and upload each month once', async () => {
    const now = Date.parse('2026-12-22T10:00:00.000Z');
    const gateway = new FakeDriveGateway();
    await seedLegacyYear(gateway, '2025', [
      { id: 'existing-1', dateTime: new Date(2025, 3, 1, 10, 0).toISOString(), situation: 'Existing' },
    ]);

    const repo = new DriveEmotionBookRepository(gateway, identity, () => now);
    gateway.resetStats();
    const result = await repo.importAll([
      {
        id: 'existing-1',
        dateTime: new Date(2025, 3, 1, 10, 0),
        situation: 'Duplicate of existing',
        automaticThoughts: '',
        emotionIntensity: 50,
      },
      {
        id: 'new-jan-1',
        dateTime: new Date(2026, 0, 5, 10, 0),
        situation: 'Legacy emotion fields',
        automaticThoughts: '',
        emotionIntensity: 70,
        coreEmotion: 'sad',
      },
      {
        id: 'new-jan-1',
        dateTime: new Date(2026, 0, 6, 10, 0),
        situation: 'Duplicate inside batch',
        automaticThoughts: '',
        emotionIntensity: 70,
      },
      {
        id: 'new-jan-2',
        dateTime: new Date(2026, 0, 8, 10, 0),
        situation: 'Second Jan record',
        automaticThoughts: '',
        emotionIntensity: 30,
      },
      {
        id: '',
        dateTime: new Date(2026, 0, 9, 10, 0),
        situation: 'Missing id',
        automaticThoughts: '',
        emotionIntensity: 50,
      },
    ]);

    expect(result).toEqual({ imported: 2, skipped: 3 });
    expect(gateway.getStats().uploadedNames).toEqual(['2026-01.age']);

    const exported = await repo.exportAll();
    expect(exported.map((r) => r.id)).toEqual(['new-jan-2', 'new-jan-1', 'existing-1']);
    expect(exported.find((r) => r.id === 'new-jan-1')?.emotionSelections).toEqual([
      { coreEmotion: 'sad' },
    ]);
  });
});
