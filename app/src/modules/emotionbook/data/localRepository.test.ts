import { describe, expect, it, vi } from 'vitest';
import { createInMemoryDbClient, openMemoryDb } from '../../../test/sqlite3mcNode';
import { LocalEmotionBookRepository } from './localRepository';

describe('LocalEmotionBookRepository (WP-6)', () => {
  it('supports full CRUD, year listing, exportAll, importAll, and onMutated notifications without network calls', async () => {
    const db = await openMemoryDb();
    try {
      const client = createInMemoryDbClient(db);
      let clock = Date.parse('2026-12-22T10:00:00.000Z');
      const onMutated = vi.fn();
      const repo = new LocalEmotionBookRepository({ client, now: () => clock, onMutated });

      expect(repo.mode).toBe('local');
      expect(await repo.listYears()).toEqual([]);
      expect(await repo.loadYear('not-a-year')).toEqual([]);

      const created = await repo.create({
        dateTime: new Date(2026, 11, 20, 9, 0),
        situation: 'Local record',
        automaticThoughts: 'Fast save',
        emotionIntensity: 40,
        emotionSelections: [{ coreEmotion: 'happy' }],
        emotionIntensities: [{ emotionId: 'happy', intensity: 40 }],
      });
      expect(onMutated).toHaveBeenCalledTimes(1);
      expect(onMutated).toHaveBeenLastCalledWith(clock);
      expect(await repo.listYears()).toEqual(['2026']);

      // Update moves record to 2025.
      clock += 1000;
      const updated = await repo.update(created.id, {
        dateTime: new Date(2025, 0, 15, 9, 0),
        situation: 'Moved to 2025',
        automaticThoughts: 'Still local',
        emotionIntensity: 60,
      });
      expect(updated.id).toBe(created.id);
      expect(await repo.listYears()).toEqual(['2025']);
      expect(await repo.loadYear('2026')).toEqual([]);
      expect((await repo.loadYear('2025'))[0].situation).toBe('Moved to 2025');
      expect(onMutated).toHaveBeenCalledTimes(2);

      // Remove triggers onMutated only once; deleting again is a no-op.
      clock += 1000;
      await repo.remove(updated);
      await repo.remove(updated);
      expect(onMutated).toHaveBeenCalledTimes(3);
      expect(await repo.listYears()).toEqual([]);

      // importAll with only invalid entries skips worker call and does not notify.
      const callSpy = vi.spyOn(client, 'call');
      expect(
        await repo.importAll([
          {
            id: '',
            dateTime: new Date(2026, 0, 1),
            situation: 'invalid',
            automaticThoughts: '',
            emotionIntensity: 50,
          },
        ])
      ).toEqual({ imported: 0, skipped: 1 });
      expect(callSpy).not.toHaveBeenCalled();
      expect(onMutated).toHaveBeenCalledTimes(3);

      // importAll imports valid new rows, skips tombstoned + invalid rows, notifies once.
      clock += 1000;
      const imp = await repo.importAll([
        {
          id: created.id, // tombstoned
          dateTime: new Date(2025, 0, 15),
          situation: 'should skip tombstone',
          automaticThoughts: '',
          emotionIntensity: 50,
        },
        {
          id: 'imp-a',
          dateTime: new Date(2026, 5, 10, 12, 0),
          situation: 'Legacy imported',
          automaticThoughts: 'ok',
          emotionIntensity: 65,
          coreEmotion: 'calm',
        },
        {
          id: 'imp-bad',
          dateTime: new Date('invalid'),
          situation: 'bad date',
          automaticThoughts: '',
          emotionIntensity: 50,
        },
      ]);
      expect(imp).toEqual({ imported: 1, skipped: 2 });
      expect(onMutated).toHaveBeenCalledTimes(4);

      const exported = await repo.exportAll();
      expect(exported.map((r) => r.id)).toEqual(['imp-a']);
      expect(exported[0].emotionSelections).toEqual([{ coreEmotion: 'calm' }]);

      // Rejects future-dated create/update (M-03) and skips non-string / future importAll entries (M-02, M-03).
      await expect(
        repo.create({
          dateTime: new Date(clock + 1000),
          situation: 'Future',
          automaticThoughts: '',
          emotionIntensity: 50,
        })
      ).rejects.toThrow(RangeError);
      await expect(
        repo.update('imp-a', {
          dateTime: new Date(clock + 1000),
          situation: 'Future edit',
          automaticThoughts: '',
          emotionIntensity: 50,
        })
      ).rejects.toThrow(RangeError);

      const strictImp = await repo.importAll([
        {
          id: 999 as unknown as string,
          dateTime: new Date(2026, 5, 1),
          situation: 'Non-string id',
          automaticThoughts: '',
          emotionIntensity: 50,
        },
        {
          id: 'bad-sit',
          dateTime: new Date(2026, 5, 1),
          situation: {} as unknown as string,
          automaticThoughts: '',
          emotionIntensity: 50,
        },
        {
          id: 'bad-dt-type',
          dateTime: true as unknown as Date,
          situation: 'Bool date',
          automaticThoughts: '',
          emotionIntensity: 50,
        },
        {
          id: 'future-imp',
          dateTime: new Date(clock + 60_000),
          situation: 'Future import',
          automaticThoughts: '',
          emotionIntensity: 50,
        },
      ]);
      expect(strictImp).toEqual({ imported: 0, skipped: 4 });
    } finally {
      db.close();
    }
  });
});
