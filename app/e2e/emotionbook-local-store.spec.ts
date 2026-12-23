import { expect, test, type Page } from '@playwright/test';

const HARNESS_PATH = 'e2e/harness/index.html';

async function openHarness(page: Page) {
  await page.goto(HARNESS_PATH);
  await page.waitForFunction(() => Boolean(window.__eb));
}

async function generateIdentity(page: Page) {
  return page.evaluate(() => window.__eb.generateIdentity());
}

test.describe('EmotionBook local encrypted store & Drive sync (WP-10)', () => {
  test('persists encrypted records across reloads and never sends age secret key to worker', async ({ page }) => {
    const pid = `persist_${Date.now()}`;
    await openHarness(page);
    const identity = await generateIdentity(page);

    const open1 = await page.evaluate(
      ({ pid, identity }) => window.__eb.open(pid, 'acct-1', identity),
      { pid, identity }
    );
    expect(open1.ok).toBe(true);

    await page.evaluate(async () => {
      await window.__eb.put({
        id: 'rec-ascii',
        dateTime: '2026-12-10T09:00:00.000Z',
        situation: 'Calm morning reflection',
        automaticThoughts: 'Doing okay today',
        emotionIntensity: 35,
      });
      await window.__eb.put({
        id: 'rec-utf8',
        dateTime: '2025-05-04T14:30:00.000Z',
        situation: 'বাংলা এবং हिन्दी রেকর্ড',
        automaticThoughts: 'Peaceful evening',
        emotionIntensity: 25,
      });
    });

    const containsSecretBeforeReload = await page.evaluate(
      (secret) => window.__eb.containsSecretInMessages(secret),
      identity.secretKey
    );
    expect(containsSecretBeforeReload).toBe(false);

    await page.evaluate(() => window.__eb.close());

    // Reload page completely and reopen from OPFS with the same identity.
    await openHarness(page);
    const open2 = await page.evaluate(
      ({ pid, identity }) => window.__eb.open(pid, 'acct-1', identity),
      { pid, identity }
    );
    expect(open2.ok).toBe(true);

    const years = await page.evaluate(() => window.__eb.listYears());
    expect(years).toEqual([2026, 2025]);

    const r2026 = await page.evaluate(() => window.__eb.load(2026));
    const r2025 = await page.evaluate(() => window.__eb.load(2025));
    expect(r2026.map((r) => [r.id, r.situation])).toEqual([['rec-ascii', 'Calm morning reflection']]);
    expect(r2025.map((r) => [r.id, r.situation])).toEqual([['rec-utf8', 'বাংলা এবং हिन्दी রেকর্ড']]);

    expect(
      await page.evaluate((secret) => window.__eb.containsSecretInMessages(secret), identity.secretKey)
    ).toBe(false);

    await page.evaluate(() => window.__eb.wipe());
  });

  test('rejects wrong key with WRONG_KEY without writing or corrupting existing data', async ({ page }) => {
    const pid = `wrongkey_${Date.now()}`;
    await openHarness(page);
    const goodIdentity = await generateIdentity(page);
    const wrongIdentity = await generateIdentity(page);

    expect((await page.evaluate(({ pid, id }) => window.__eb.open(pid, 'acct-1', id), { pid, id: goodIdentity })).ok).toBe(true);
    await page.evaluate(() =>
      window.__eb.put({
        id: 'keep-intact',
        dateTime: '2026-12-12T10:00:00.000Z',
        situation: 'Original protected record',
      })
    );
    await page.evaluate(() => window.__eb.close());

    const wrongOpen = await page.evaluate(
      ({ pid, id }) => window.__eb.open(pid, 'acct-1', id),
      { pid, id: wrongIdentity }
    );
    expect(wrongOpen.ok).toBe(false);
    if (!wrongOpen.ok) {
      expect(wrongOpen.error.code).toBe('WRONG_KEY');
    }

    // Reopening with the right key still returns the intact record.
    expect((await page.evaluate(({ pid, id }) => window.__eb.open(pid, 'acct-1', id), { pid, id: goodIdentity })).ok).toBe(true);
    const loaded = await page.evaluate(() => window.__eb.load(2026));
    expect(loaded.map((r) => r.id)).toEqual(['keep-intact']);

    await page.evaluate(() => window.__eb.wipe());
  });

  test('encrypts OPFS pool files at rest with zero plaintext test strings or secret key', async ({ page }) => {
    const pid = `enc_${Date.now()}`;
    const sentinelAscii = 'PLAIN_SENTINEL_ASCII_88421';
    const sentinelThought = 'CONFIDENTIAL_THOUGHT_55109';
    const sentinelBengali = 'গোপন_বাংলা_বার্তা_772';
    await openHarness(page);
    const identity = await generateIdentity(page);

    expect((await page.evaluate(({ pid, id }) => window.__eb.open(pid, 'acct-1', id), { pid, id: identity })).ok).toBe(true);
    await page.evaluate(
      ({ a, b, c }) =>
        window.__eb.put({
          id: 'secret-row',
          dateTime: '2026-12-20T12:00:00.000Z',
          situation: `${a} ${c}`,
          automaticThoughts: b,
        }),
      { a: sentinelAscii, b: sentinelThought, c: sentinelBengali }
    );
    await page.evaluate(() => window.__eb.close());

    const poolInfo = await page.evaluate((p) => window.__eb.exportPoolFile(p), pid);
    expect(poolInfo.totalBytes).toBeGreaterThan(0);

    const scan = await page.evaluate(
      ({ p, needles }) => window.__eb.scanOpfsForStrings(p, needles),
      { p: pid, needles: [sentinelAscii, sentinelThought, sentinelBengali, identity.secretKey] }
    );
    expect(scan.poolFileCount).toBeGreaterThan(0);
    expect(scan.hits).toEqual([]);

    expect((await page.evaluate(({ pid, id }) => window.__eb.open(pid, 'acct-1', id), { pid, id: identity })).ok).toBe(true);
    await page.evaluate(() => window.__eb.wipe());
  });

  test('VAULT_LOCKED_EVENT closes and terminates worker within 500 ms', async ({ page }) => {
    const pid = `lock_${Date.now()}`;
    await openHarness(page);
    const identity = await generateIdentity(page);

    expect((await page.evaluate(({ pid, id }) => window.__eb.open(pid, 'acct-1', id), { pid, id: identity })).ok).toBe(true);
    await page.evaluate(() =>
      window.__eb.put({
        id: 'survives-lock',
        dateTime: '2026-12-18T12:00:00.000Z',
        situation: 'Committed before lock',
      })
    );

    const before = await page.evaluate(() => window.__eb.getStatus());
    expect(before.isOpen).toBe(true);
    expect(before.workerStats.active).toBe(1);

    const startedAt = Date.now();
    await page.evaluate(() => window.__eb.triggerVaultLock());
    await page.waitForFunction(() => !window.__eb.getStatus().isOpen && window.__eb.getStatus().workerStats.active === 0, undefined, {
      timeout: 500,
    });
    expect(Date.now() - startedAt).toBeLessThanOrEqual(500);

    // Reopen confirms durable commit.
    expect((await page.evaluate(({ pid, id }) => window.__eb.open(pid, 'acct-1', id), { pid, id: identity })).ok).toBe(true);
    expect((await page.evaluate(() => window.__eb.load(2026))).map((r) => r.id)).toEqual(['survives-lock']);
    await page.evaluate(() => window.__eb.wipe());
  });

  test('enforces single-tab ownership with LOCKED_BY_OTHER_TAB and supports takeover in both directions', async ({ context }) => {
    const pid = `tabs_${Date.now()}`;
    const pageA = await context.newPage();
    const pageB = await context.newPage();

    await openHarness(pageA);
    await openHarness(pageB);
    const identity = await generateIdentity(pageA);
    await pageB.evaluate((id) => window.__eb.setIdentity(id), identity);

    expect((await pageA.evaluate(({ pid, id }) => window.__eb.open(pid, 'acct-1', id), { pid, id: identity })).ok).toBe(true);
    await pageA.evaluate(() =>
      window.__eb.put({ id: 'from-a', dateTime: '2026-12-01T10:00:00.000Z', situation: 'Tab A write' })
    );

    // Tab B gets LOCKED_BY_OTHER_TAB.
    const blockedB = await pageB.evaluate((p) => window.__eb.start(p, 'acct-1'), pid);
    expect(blockedB.ok).toBe(false);
    if (!blockedB.ok) {
      expect(blockedB.error.code).toBe('LOCKED_BY_OTHER_TAB');
    }

    // Tab B takes over from Tab A.
    const takeoverB = await pageB.evaluate(
      ({ pid, id }) => window.__eb.requestTakeover(pid, 'acct-1', id),
      { pid, id: identity }
    );
    expect(takeoverB.ok).toBe(true);
    await pageA.waitForFunction(() => window.__eb.getMovedAwayCount() >= 1);
    expect(await pageA.evaluate(() => window.__eb.getStatus().isOpen)).toBe(false);

    expect((await pageB.evaluate(() => window.__eb.load(2026))).map((r) => r.id)).toEqual(['from-a']);
    await pageB.evaluate(() =>
      window.__eb.put({ id: 'from-b', dateTime: '2026-12-02T10:00:00.000Z', situation: 'Tab B write' })
    );

    // Tab A takes back over from Tab B.
    const takeoverA = await pageA.evaluate(
      ({ pid, id }) => window.__eb.requestTakeover(pid, 'acct-1', id),
      { pid, id: identity }
    );
    expect(takeoverA.ok).toBe(true);
    await pageB.waitForFunction(() => window.__eb.getMovedAwayCount() >= 1);

    const rowsInA = await pageA.evaluate(() => window.__eb.load(2026));
    expect(rowsInA.map((r) => r.id).sort()).toEqual(['from-a', 'from-b']);

    await pageA.evaluate(() => window.__eb.wipe());
    await pageA.close();
    await pageB.close();
  });

  test('bootstraps legacy and monthly files, resumes cleanly, and keeps unsynced count 0', async ({ page }) => {
    const pid = `boot_${Date.now()}`;
    await openHarness(page);
    const identity = await generateIdentity(page);

    expect((await page.evaluate(({ pid, id }) => window.__eb.open(pid, 'acct-1', id), { pid, id: identity })).ok).toBe(true);
    await page.evaluate(async () => {
      window.__eb.drive.reset();
      const nov = await window.__eb.drive.seedMonth('2026-11', [
        { id: 'm-nov', dateTime: '2026-11-10T09:00:00.000Z', situation: 'Nov v2', updatedAt: 1000 },
      ]);
      await window.__eb.drive.seedMonth('2026-12', [
        { id: 'm-dec', dateTime: '2026-12-10T09:00:00.000Z', situation: 'Dec v2', updatedAt: 2000 },
      ]);
      await window.__eb.drive.seedLegacy('2024', [
        { id: 'l-24', dateTime: '2024-06-15T09:00:00.000Z', situation: 'Legacy 2024' },
      ]);
      await window.__eb.drive.seedLegacy('2025', [
        { id: 'l-25', dateTime: '2025-03-12T09:00:00.000Z', situation: 'Legacy 2025' },
      ]);
      // Simulate an already-merged file from before an interrupted bootstrap.
      await window.__eb.mergeRemoteFileMeta({
        name: '2026-11.age',
        id: nov.id,
        md5: nov.md5Checksum,
        kind: 'month',
        partitionKey: '2026-11',
      });
    });

    const boot = await page.evaluate((p) => window.__eb.bootstrapWith(p), pid);
    expect(boot.totalFiles).toBe(4);
    expect(boot.skippedFiles).toBe(1);

    const summary = await page.evaluate(() => window.__eb.getSyncSummary());
    expect(summary.bootstrapState).toBe('complete');
    expect(summary.unsyncedCount).toBe(0);
    expect(summary.unsyncedSince).toBeNull();

    const dirty = await page.evaluate(() => window.__eb.getDirtyMonths());
    expect(dirty.map((d) => [d.monthKey, d.reason])).toEqual([
      ['2024-06', 'migration'],
      ['2025-03', 'migration'],
    ]);

    const all = await page.evaluate(() => window.__eb.loadAll());
    expect(all.map((r) => r.id).sort()).toEqual(['l-24', 'l-25', 'm-dec']);

    await page.evaluate(() => window.__eb.wipe());
  });

  test('typical sync uses 1 list + 1 upload; interrupted move never drops a record; writes during sync stay dirty', async ({ page }) => {
    const pid = `sync_${Date.now()}`;
    await openHarness(page);
    const identity = await generateIdentity(page);

    expect((await page.evaluate(({ pid, id }) => window.__eb.open(pid, 'acct-1', id), { pid, id: identity })).ok).toBe(true);
    await page.evaluate(async () => {
      window.__eb.drive.reset();
      await window.__eb.put(
        { id: 'r1', dateTime: '2026-01-10T09:00:00.000Z', situation: 'Initial Jan record' },
        10_000
      );
    });

    // Typical sync: 1 list, 1 upload, 0 downloads.
    const report1 = await page.evaluate((p) => window.__eb.syncWith(p), pid);
    expect(report1.uploaded).toEqual(['2026-01.age']);
    const stats1 = await page.evaluate(() => window.__eb.drive.getStats());
    expect(stats1.listCalls).toBe(1);
    expect(stats1.downloadCalls).toBe(0);
    expect(stats1.uploadCalls).toBe(1);

    // Move r1 from 2026-01 to 2026-02 and fail source month trash cleanup.
    await page.evaluate(async () => {
      window.__eb.drive.resetStats();
      window.__eb.drive.failTrashFor('2026-01.age');
      await window.__eb.put(
        { id: 'r1', dateTime: '2026-02-12T09:00:00.000Z', situation: 'Moved to Feb' },
        20_000
      );
    });

    let failed = false;
    try {
      await page.evaluate((p) => window.__eb.syncWith(p), pid);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);

    // Record is safely in 2026-02.age on Drive and 2026-01 remains dirty.
    const febAfterFail = await page.evaluate(() => window.__eb.drive.decryptFile('2026-02.age'));
    expect(febAfterFail?.rowIds).toEqual(['r1']);
    expect(await page.evaluate(() => window.__eb.drive.hasFile('2026-01.age'))).toBe(true);

    // Clear fault and write a second record during the next upload.
    await page.evaluate(async () => {
      window.__eb.drive.clearFaults();
      await window.__eb.put(
        { id: 'r2', dateTime: '2026-02-15T09:00:00.000Z', situation: 'Before concurrent sync' },
        30_000
      );
      window.__eb.drive.scheduleWriteDuringNextUpload(
        { id: 'r3', dateTime: '2026-02-16T09:00:00.000Z', situation: 'During sync' },
        35_000
      );
    });

    const report2 = await page.evaluate((p) => window.__eb.syncWith(p), pid);
    expect(report2.trashed).toEqual(['2026-01.age']);
    expect(await page.evaluate(() => window.__eb.drive.isTrashed('2026-01.age'))).toBe(true);

    // r3 was written after exportMonth snapshot, so 2026-02 stays dirty with unsyncedCount = 1.
    const midSummary = await page.evaluate(() => window.__eb.getSyncSummary());
    expect(midSummary.unsyncedCount).toBe(1);
    expect((await page.evaluate(() => window.__eb.getDirtyMonths())).map((d) => d.monthKey)).toEqual(['2026-02']);

    // Final sync uploads r3 and clears dirty state.
    await page.evaluate((p) => window.__eb.syncWith(p), pid);
    expect((await page.evaluate(() => window.__eb.getSyncSummary())).unsyncedCount).toBe(0);
    const febFinal = await page.evaluate(() => window.__eb.drive.decryptFile('2026-02.age'));
    expect(febFinal?.rowIds.sort()).toEqual(['r1', 'r2', 'r3']);

    await page.evaluate(() => window.__eb.wipe());
  });

  test('removal deletes /sm/<pid>/ from OPFS and clears status beacon and prefs', async ({ page }) => {
    const pid = `remove_${Date.now()}`;
    await openHarness(page);
    const identity = await generateIdentity(page);

    await page.evaluate(
      async ({ pid, id }) => {
        window.__eb.drive.reset();
        await window.__eb.enrollWith(pid, 'acct-1', id);
        await window.__eb.put({
          id: 'to-wipe',
          dateTime: '2026-12-22T10:00:00.000Z',
          situation: 'Temporary local record',
        });
        localStorage.setItem(
          `sm:eb:prefs:${pid}`,
          JSON.stringify({ v: 1, reminderDays: 1, syncOnOpen: true, enrollPromptDismissed: false })
        );
      },
      { pid, id: identity }
    );

    expect(await page.evaluate((p) => window.__eb.hasStoreDir(p), pid)).toBe(true);
    expect((await page.evaluate((p) => window.__eb.listOpfsEntries(`sm/${p}`), pid)).length).toBeGreaterThan(0);

    await page.evaluate((p) => window.__eb.removeLocalStoreData(p), pid);

    expect(await page.evaluate((p) => window.__eb.hasStoreDir(p), pid)).toBe(false);
    expect(await page.evaluate((p) => window.__eb.listOpfsEntries(`sm/${p}`), pid)).toEqual([]);
    const state = await page.evaluate((p) => window.__eb.readStorageState(p), pid);
    expect(state.beacon).toBeNull();
    expect(state.prefsRaw).toBeNull();
  });
});
