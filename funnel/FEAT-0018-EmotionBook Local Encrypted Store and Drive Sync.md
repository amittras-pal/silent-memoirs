# EmotionBook Local Encrypted Store & Drive Sync (Pilot)

## Feature ID: FEAT-0018
**Status**: Completed (automated checks passing; manual real-account checks and Android/macOS device matrix deferred)  
**Scope**: EmotionBook module only (pilot). The journal flow (editor, entries, viewer, media, manifest) stays exactly as it is today.  
**Planned on**: 2026-12-22  
**Builds on**: [FEAT-0014 — EmotionBook Module](<./FEAT-0014-EmotionBook Module.md>)

---

## Contents
1. [Objective](#1-objective)
2. [Background & Requirements](#2-background--requirements)
3. [Findings](#3-findings)
4. [Decisions](#4-decisions)
5. [Architecture](#5-architecture)
6. [User Experience & Interaction Flow](#6-user-experience--interaction-flow)
7. [Detailed Implementation Breakdown (Implementation Plan)](#7-detailed-implementation-breakdown-implementation-plan)
8. [Testing Strategy](#8-testing-strategy)
9. [Rollout, Migration & Rollback](#9-rollout-migration--rollback)
10. [Acceptance Criteria](#10-acceptance-criteria)
11. [Dependencies & Considerations](#11-dependencies--considerations)
12. [References](#12-references)
- [Appendix A — Wider evaluation (outside pilot scope)](#appendix-a--wider-evaluation-outside-pilot-scope)
- [Appendix B — Measurement method](#appendix-b--measurement-method)

---

## 1. Objective
Make EmotionBook fast and cheap on Google Drive:
- **Store data on the device:** move EmotionBook reads and writes to an **encrypted SQLite database on the device**. This uses SQLite compiled to WebAssembly, stored in the browser's origin private file system (OPFS) through `FileSystemSyncAccessHandle`.
- **Sync on demand:** sync to Google Drive **when the user chooses**, with clear reminders about anything not yet backed up.

The project's first guarantee still holds:
- **Nothing readable is stored on the device**, and no key is ever stored.
- **Drive files stay standard `age` files** containing plain JSON.

The local database is also the foundation for the planned EmotionBook yearly stats and analytics, which need SQL. Those features are a separate spec.

---

## 2. Background & Requirements

### 2.1 How EmotionBook works today
- **Storage:** one encrypted file per year on Drive, `silent-memoirs/emotionbook/YYYY.age`. It's age-encrypted (X25519) to the vault public key and contains `{ version: 1, year, updatedAt, records[] }` (see FEAT-0014).
- **Drive access:** [`EmotionBookSyncAdapter`](../app/src/modules/emotionbook/sync.ts) reads and writes whole year files through [`GoogleDriveStorage`](../app/src/lib/storage.ts).
- **In memory:** [`useEmotionBook`](../app/src/modules/emotionbook/useEmotionBook.ts) holds one year of records. Every create, update or delete re-encrypts and uploads the **entire year file**, then lists the folder again.

### 2.2 Problems
1. **Slow saves:** saves wait on 3–6 Drive calls made one after another. The upload grows all year, reaching about 10 MB per save at the expected volume (§3.2, §3.3).
2. **Drive cost:** 250–700 quota units per EmotionBook action, mostly on listings that aren't needed (§3.2).
3. **Data loss:** an update can remove the record from Drive between its two uploads (§3.7).
4. **Upload limit:** year files will exceed Drive's documented 5 MB limit for the multipart uploads the app uses (§3.3).
5. **No SQL:** there's no query engine for the planned analytics.

### 2.3 Goals
- **G1 — Instant saves:** every save commits locally, with no network call in the save path.
- **G2 — Local reads:** launch, year switching, list and calendar views read from the device, with zero Drive calls.
- **G3 — Low Drive usage:** about 2 calls and 150 quota units per sync.
- **G4 — Encrypted at rest:** on-device data is encrypted, and keys are never stored.
- **G5 — User control:** the user decides when data goes to Drive and always sees what isn't backed up.
- **G6 — SQL foundation:** ready for analytics.

### 2.4 Non-goals
- **Journal module:** no changes.
- **Background sync:** none, including service-worker or periodic sync (see D-09).
- **Concurrent multi-device editing:** not supported. One device writes at a time (A1), with only a minimal merge.
- **Offline vault unlock:** not included. Unlock still downloads `vault_key.age` from Drive.
- **Analytics features:** a separate spec.
- **Vault and crypto model:** unchanged.

### 2.5 Assumptions (confirmed by the owner, 2026-12-22)
- **A1 — Single writer:** EmotionBook is written from one device at a time. Other devices may read, and an occasional write from another device is tolerated through the last-writer-wins merge.
- **A2 — Volume:** 5–15 thought records per day.
- **A3 — Manual sync:** the user doesn't want a sync on every save; sync is manual with reminders.
- **A4 — Keep data on logout:** logout keeps the encrypted local data, and launches read locally first.

### 2.6 Requirements

**Functional**

| ID | Requirement |
|---|---|
| FR-1 | Opt in per device ("Keep EmotionBook on this device"), from EmotionBook and from Settings. |
| FR-2 | First download of all EmotionBook data from Drive into the local database, with progress. The rest of the app stays usable. |
| FR-3 | Create, update, delete and import commit to the local database only. No Drive calls. |
| FR-4 | Once a device is set up, all EmotionBook reads come from the local database. |
| FR-5 | "Sync now" uploads local changes and downloads remote changes, with the minimal merge (§5.8). |
| FR-6 | Track the last sync time and unsynced changes; show status and reminders (§5.10). |
| FR-7 | Optional "sync when the app opens if the last sync was over 24 h ago" (off by default). |
| FR-8 | Logout keeps encrypted data by default. If there are unsynced changes, offer **Sync and log out** (default) and **Remove from this device**. |
| FR-9 | Locking the vault closes the database and drops the key; unlocking reopens it. |
| FR-10 | One isolated store per Google account and vault. |
| FR-11 | Only one tab owns the database at a time, with an explicit takeover. |
| FR-12 | Unsupported environments (no OPFS, private windows) keep saving directly to Drive. |
| FR-13 | Migrate legacy year files to monthly files, then move the legacy files to Drive trash after verification. |
| FR-14 | "Remove from this device" deletes all local EmotionBook data for that account. |

**Non-functional**

| ID | Requirement |
|---|---|
| NFR-1 | **Security:** no unencrypted content or keys stored. The age secret key never leaves the main thread. The database worker is terminated on lock and logout. |
| NFR-2 | **Portability:** Drive files stay plain JSON inside standard age. |
| NFR-3 | **Performance:** local save ≤ 50 ms p95 on desktop and ≤ 150 ms on a mid-range phone. EmotionBook renders ≤ 300 ms after the database is open (warm). Database opens ≤ 1 s cold on mobile. |
| NFR-4 | **Drive cost:** a typical sync is ≤ 2 calls, ≤ 150 quota units and ≤ ~1 MB uploaded. |
| NFR-5 | **Bundle:** the SQLite files (about 582 KB gzipped for `v2.8.0-wasm-simd128`) load only when the EmotionBook store is used. |
| NFR-6 | **Durability:** unsynced data survives reloads, lock, logout and crashes. A storage start-up failure must never wipe data. |
| NFR-7 | **Compatibility:** Chrome/Edge 102+ (Android 109+) and Firefox 111+ on Windows, Android and macOS. iOS, Safari and incognito/private windows are out of scope (owner, 2026-12-23); unsupported environments fall back gracefully to Drive mode. |

---

## 3. Findings
All numbers below were measured or verified on 2026-12-22. The methods are in [Appendix B](#appendix-b--measurement-method).

### 3.1 Encryption is not the bottleneck (measured)
Measured with the app's own crypto library (`@kanru/rage-wasm` 0.3.2):

| Payload | Encrypt | Decrypt |
|---|---|---|
| 1 thought record (~1 KB JSON) | 1.1 ms | 1.2 ms |
| Year file, 1,000 records (~970 KB) | 10.5 ms | 11.6 ms |
| Year file, 2,000 records (~1.9 MB) | 19.0 ms | 23.2 ms |
| 2 MB binary | 19 ms | 25 ms |

That's about 10 ms per MB (container CPU; expect 3–5× slower on phones). Per-record age overhead is about 280 bytes. **What's slow is Drive network round-trips and whole-file uploads**, not encryption.

### 3.2 Drive cost of EmotionBook today
Counted from the code, assuming Drive file IDs are already cached. Unit costs follow Google's 2026 quota model (§3.4): list 100, download 200, create/update/trash 50, metadata get 5.

| Operation | Calls | Quota units | Upload |
|---|---|---|---|
| Create | 3, one after another | 250 | entire year file |
| Update (same year) | 5 | 400 | entire year file, **twice** |
| Update (record moves to another year) | 6–7 | 600–700 | two year files |
| Delete | 4 | 450 | downloads then uploads the entire year file |
| Open EmotionBook (first time this session) | 4 | 500 | — |

At 10 records/day, creates alone cost about **2,500 units a day**. Late in the year, each save uploads about 3–10 MB.

### 3.3 Year-file size at 5–15 records/day
Measured with the real record shape: emotion IDs average about 9 characters, and the free-text fields have no length limit.

| Writing style | Per record | 5/day | 10/day | 15/day |
|---|---|---|---|---|
| Terse (~150 chars of text, 1 emotion) | ~0.5 KB | 0.9 MB | 1.9 MB | 2.8 MB |
| Typical (~400 chars, 2 emotions) | ~0.9 KB | 1.6 MB | 3.2 MB | 4.8 MB |
| Verbose (~1,200 chars, 4 emotions) | ~2 KB | 3.4 MB | 6.9 MB | 10.3 MB |

- **Non-Latin scripts:** Bengali and Devanagari use 3 bytes per character in UTF-8, so text-heavy records in those scripts roughly **double** these sizes.
- **Upload limit:** Drive documents multipart uploads (`uploadType=multipart`, which [`uploadFile`](../app/src/lib/storage.ts#L170) always uses) for **files of 5 MB or less**, and resumable uploads above that. The upper half of the range breaks that limit.
- **Monthly files** hold 150–465 records, about **75 KB to 0.9 MB** each (up to ~1.8 MB for non-Latin, text-heavy months). That stays well under 5 MB.
- **Compression:** gzip before encryption would shrink files about 4× (3–6× depending on the writing), but they'd no longer decrypt to plain JSON. With monthly files it isn't needed.

### 3.4 Drive API quota model (2026)
Source: [Drive quotas](https://developers.google.com/workspace/drive/api/guides/quotas).

| Method group | Quota units per call |
|---|---|
| `files.get` (metadata), `changes.getStartPageToken` | 5 |
| `files.create` / `update` / `delete` / trash via `update` | 50 |
| `files.list`, `changes.list` | 100 |
| `files.get?alt=media` (download) | 200 |

- **Limits:** 1,000,000 units/minute per Cloud project, 325,000 units/minute per user per project, and 1 TiB/day egress (not enforced yet). Exceeding them returns `403 User rate limit exceeded` or `429`, which callers should retry with exponential backoff.
- **Tiers:** the Standard Tier is free. From **April 1, 2027**, projects not enrolled in a paid tier revert to Standard Tier limits and excess requests are throttled ([usage tiers](https://developers.google.com/workspace/guides/quota-usage-tiers)).
- **What this means:** the per-project limit is shared by every user of the deployed OAuth client. Listings (100) and downloads (200) are the expensive calls to cut. One user can't realistically hit the per-user limit.

### 3.5 Platform constraints

| ID | Constraint | Consequence for this feature | Source |
|---|---|---|---|
| P-1 | GitHub Pages can't set response headers such as COOP/COEP ([deploy.yml](../.github/workflows/deploy.yml)) | No cross-origin isolation, so no `SharedArrayBuffer`. The official `opfs` VFS is unusable; `opfs-sahpool` works without isolation. | [SQLite persistence](https://sqlite.org/wasm/doc/trunk/persistence.md) |
| P-2 | COOP `same-origin` interferes with the Google sign-in popup | Even with headers, isolation would break login. `coi-serviceworker` is ruled out. | [Google](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid), [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker) |
| P-3 | `FileSystemSyncAccessHandle` is only reliably available in **dedicated workers**. Support: Chrome 102 (Android 109), Firefox 111, Safari/iOS 15.2. The `mode` option is Chrome 121+ only. | The database must live in a dedicated worker. | [MDN BCD](https://github.com/mdn/browser-compat-data/blob/main/api/FileSystemFileHandle.json) |
| P-4 | `opfs-sahpool` is **exclusive to one tab**. `pauseVfs`/`unpauseVfs` exist since SQLite 3.50. | One tab owns the database, with takeover (§5.12). | [SQLite sahpool concurrency](https://sqlite.org/wasm/doc/trunk/persistence.md#vfs-opfs-sahpool-concurrency) |
| P-5 | By default, a failed `opfs-sahpool` start-up **wipes its storage**. `preserveOnInitFailure` (SQLite ≥ 3.54) prevents this. | Must always set it; requires SQLite ≥ 3.54. (Corrected from typo `reserveOnInitFailure` in WP0.) | [SQLite persistence](https://sqlite.org/wasm/doc/trunk/persistence.md) |
| P-6 | Browsers don't encrypt OPFS or IndexedDB; the bytes are readable from the profile directory or DevTools. | The app must encrypt the data itself. | [MDN OPFS](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system) |
| P-7 | OPFS is unavailable in Firefox and Safari private windows, and wiped when a Chrome Incognito window closes. | Refuse or warn when setting up; fall back to saving directly to Drive. | [Firefox bug](https://bugzilla.mozilla.org/show_bug.cgi?id=1975760), [WebKit](https://webkit.org/blog/12257/the-file-system-access-api-with-origin-private-file-system/) |
| P-8 | Safari may delete a site's stored data after 7 days of browser use without visiting it. Home Screen apps are exempt. `persist()` (15.2+) protects against storage pressure but **not** this rule. | Reminders at ≤ 3 days; recommend Home Screen install on iOS. | [WebKit tracking prevention](https://webkit.org/tracking-prevention/), [MDN quotas](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria) |
| P-9 | Google sign-in tokens last about 1 hour, the browser gets **no refresh token**, renewal needs an open page, and `prompt: ''` isn't guaranteed to be silent. | No background or service-worker sync. | [GIS token model](https://developers.google.com/identity/oauth2/web/guides/use-token-model) |
| P-10 | One-off and periodic Background Sync are Chromium-only; periodic sync needs an installed PWA and enough engagement. | Not used. | [MDN BCD](https://github.com/mdn/browser-compat-data/blob/main/api/SyncManager.json), [Chrome](https://developer.chrome.com/docs/capabilities/periodic-background-sync) |
| P-11 | Multipart upload is documented for files of 5 MB or less; resumable above that. | Monthly files keep uploads small (§3.3). | [Drive uploads](https://developers.google.com/workspace/drive/api/guides/manage-uploads) |
| P-12 | Drive v3 doesn't document a conditional (`If-Match`) update. | No compare-and-swap. Use download, merge, upload, with a small race window that the single-writer assumption makes acceptable. | [files.update](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update) |
| P-13 | `files.list` without `pageSize` returns the whole list on My Drive, but results must be paged whenever `nextPageToken` is present. | Implement paging (WP2). | [files.list](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list) |
| P-14 | The Drive `changes` API works with the `drive.file` scope. | Not needed for one small folder; kept as a future option. | [changes.list](https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/list) |
| P-15 | Media uploads and downloads can't be batched. | Process files one by one or with limited concurrency. | [Drive performance](https://developers.google.com/workspace/drive/api/guides/performance#batch-requests) |

### 3.6 SQLite3 Multiple Ciphers WASM: verified facts
- **Releases:** [v2.7.1](https://github.com/utelle/SQLite3MultipleCiphers/releases/tag/v2.7.1) (2026-11-15) and [v2.8.0](https://github.com/utelle/SQLite3MultipleCiphers/releases/tag/v2.8.0) (2026-12-10), both built on **SQLite 3.54.1**. Each ships `-wasm.zip`, `-wasm-simd128.zip`, `SHA256SUMS`, and the `.sig`/`.pem` signature files.
- **Pinned artifact (`v2.8.0-wasm-simd128`, confirmed in WP0):**
  - `sqlite3mc-2.8.0-sqlite-3.54.1-wasm-simd128.zip` SHA-256: `8a117eed799120ca96e28ae6c5a906d9d12a08261affddbea48513b13e8d0754` (matches release `SHA256SUMS`).
  - `sqlite3mc-wasm-3540100-simd128/jswasm/sqlite3.mjs`: 445,706 B (95,269 B gzipped), SHA-256 `4eef14ec482818b6261e9df2641cddc8b3e63936df7e59e1fa607e2fe24a7381`
  - `sqlite3mc-wasm-3540100-simd128/jswasm/sqlite3.wasm`: 1,085,405 B (487,177 B gzipped), SHA-256 `b7c074ce8d2f2ae756793defa3efd3887c961d95f997c8e68d2bcfb3506efd32`
  - Total: **about 582 KB gzipped** (smaller than baseline `v2.8.0-wasm` at ~591 KB gz).
  - *Why `v2.8.0` over `v2.7.1`:* fixes `GHSA-r3rv-3mw2-rv5c` (static libsodium symbol collision), verifies the key before hot-journal replay, verifies ChaCha20 page-1 salt, fixes a cipher-config use-after-free, and hard-fails malformed `hexkey` so the connection cannot be used unencrypted.
  - *Why `wasm-simd128` over baseline `wasm`:* Wasm SIMD128 shipped in Chrome/Edge 91 (desktop & Android) and Firefox 89 (desktop & Android), well below the OPFS floor (Chrome 102 / Android 109 / Firefox 111). Every browser in the target matrix supports it; it is smaller gzipped and improves ChaCha20 performance (especially on Firefox and Android ARM NEON).
- **JS API present in the build:** `installOpfsSAHPoolVfs` and its options `preserveOnInitFailure` and `forceReinitIfPreviouslyFailed`; `pauseVfs`/`unpauseVfs`, `removeVfs`, `wipeFiles` and `OpfsSAHPoolDb`; `capi.sqlite3mc_vfs_create(name: string, makeDefault: number): number`; and `sqlite3_key`.
- **WASM loading:** `sqlite3.mjs` finds the WASM file with `new URL('sqlite3.wasm', import.meta.url)`, so both files must be served from the same directory. In Node 24, default `mod.default()` fails (`undici` rejects `fetch('file:///...')`), but passing an `instantiateWasm` hook with `fs.readFileSync('sqlite3.wasm')` works cleanly (WP10).
- **Cipher wrapper is required:**
  - Without it, the cipher pragmas fail with "Encryption is not supported by the VFS".
  - With it: install the pool, call `capi.sqlite3mc_vfs_create('<poolName>', 0)`, then open with `vfs: 'multipleciphers-<poolName>'`.
  - This isn't in the Multiple Ciphers docs; it's documented by a [reference implementation](https://github.com/mmornati/ai-nutrition-coach/blob/main/docs/adr/0005-web-encrypted-store.md) (a third-party design document from October 2026). That project still lists real-device iOS and Android testing as pending.
- **Keying (settled in WP0):**
  - Run `PRAGMA cipher = 'chacha20'` before keying, then **`PRAGMA key = 'raw:<64 hex>'`**.
  - `raw:<64 hex>` (identical in binary format to `x'<64 hex>'`) skips the internal 64,007-iteration KDF (0.4–1.0 ms vs 30.5–41 ms for `PRAGMA hexkey` on desktop), which is safe because `dbKey` is already a 256-bit HKDF-SHA256 output. Short raw keys fail with `SQLITE_ERROR`.
  - **`raw:` and `hexkey` files are not interchangeable**, so all opens must use `PRAGMA key = 'raw:<64 hex>'`.
  - A wrong key surfaces as `SQLITE_NOTADB` (result code 26) on the first page read. ([pragmas](https://utelle.github.io/SQLite3MultipleCiphers/docs/configuration/config_sql_pragmas/))
- **`installOpfsSAHPoolVfs` options:**
  - `name` and `directory`: each pool needs its own; the directory may contain several path levels, and **no other files may be placed in it**.
  - `initialCapacity`: default 6; must be at least twice the number of database files.
  - Also `clearOnInit`, `forceReinitIfPreviouslyFailed` and `preserveOnInitFailure` (**not** `reserveOnInitFailure` — corrected in WP0).

### 3.7 Pre-existing issues found during the evaluation

| Issue | Where | Impact | Handled in |
|---|---|---|---|
| Update uploads the year without the record, then again with it | [useEmotionBook.ts#L155](../app/src/modules/emotionbook/useEmotionBook.ts#L155) | The record vanishes from Drive if the second upload fails | WP4 (direct-to-Drive mode); local mode doesn't have this pattern |
| Root folder listed on every save, result unused | [sync.ts#L164](../app/src/modules/emotionbook/sync.ts#L164) | +1 list (100 units) per save | WP4 |
| `listYears()` called again after every write | [useEmotionBook.ts#L140](../app/src/modules/emotionbook/useEmotionBook.ts#L140), L184, L202, L255 | +1 list per write | WP4 / WP6 |
| Delete downloads the whole year again | [sync.ts#L74](../app/src/modules/emotionbook/sync.ts#L74) | +200 units and a full download | WP4 |
| Folder listings don't request file `id`, so every later download looks the path up again with `files.list` | [storage.ts#L218](../app/src/lib/storage.ts#L218) | +100 units per download | WP2 |
| `nextPageToken` never checked | [storage.ts#L212](../app/src/lib/storage.ts#L212) | Low risk on My Drive; needed for correctness | WP2 |
| Uploads always use multipart | [storage.ts#L170](../app/src/lib/storage.ts#L170) | Year files over 5 MB break the documented limit | D-11 (monthly files) |
| Decrypt scripts skip `emotionbook/*.age` | [decrypt-vault.sh#L132](../app/src/assets/decrypt-vault.sh#L132), [Decrypt-Vault.ps1#L129](../app/src/assets/Decrypt-Vault.ps1#L129) | EmotionBook files must be decrypted with `age -d` by hand | Future work (§11.4) |
| `LogoutButton.tsx` is unused; the live logout dialog is inline in `ProtectedLayout` | [ProtectedLayout.tsx#L461](../app/src/components/ProtectedLayout.tsx#L461) | Edit the right dialog | WP9 |
| Agents.md says `BrowserRouter`; the app uses `HashRouter` | [Agents.md#L57](../app/Agents.md#L57), [main.tsx#L34](../app/src/main.tsx#L34) | Onboarding doc is out of date | WP11 (optional) |
| Journal images waiting to be saved sit unencrypted in IndexedDB until lock or logout | [stagedMedia.ts#L55](../app/src/lib/stagedMedia.ts#L55) | Unencrypted data at rest (journal, outside the pilot) | Appendix A |

---

## 4. Decisions
"Owner" means decided by the project owner on 2026-12-22. Everything else was decided during the technical evaluation, based on §3.

| ID | Decision | Rationale | Alternatives rejected |
|---|---|---|---|
| D-01 | The pilot covers **EmotionBook only**; the journal flow is unchanged. (Owner) | EmotionBook has small, fixed-shape records and the most frequent writes. | Making the whole app local-first now (Appendix A) |
| D-02 | The local engine is **SQLite (WASM)**. (Owner) | The planned yearly stats and analytics need SQL. | IndexedDB: simpler, but no SQL, and encrypting each record would block queries |
| D-03 | **Encrypt the whole database** (every page) with **SQLite3 Multiple Ciphers**, cipher **ChaCha20-Poly1305**. | SQL keeps working over encrypted storage. The cipher detects tampered pages. Official WASM builds exist (§3.6). | Encrypting each record with AES-GCM (breaks SQL). SQLCipher (only third-party WASM builds). PowerSync's wa-sqlite + Multiple Ciphers fork (depends on a fork). |
| D-04 | Storage layer: **`opfs-sahpool`**, wrapped with `sqlite3mc_vfs_create`. | Needs no COOP/COEP headers (P-1, P-2), and is the fastest OPFS option. | The `opfs` VFS (needs cross-origin isolation). `coi-serviceworker` (breaks the sign-in popup and Google profile images). wa-sqlite `OPFSCoopSyncVFS` (supports multiple tabs, but encryption needs a forked build). |
| D-05 | Pin the **official Multiple Ciphers `v2.8.0-wasm-simd128` release (SQLite 3.54.1)**, downloaded at build time, verified by SHA-256 and git-ignored. (Updated from `v2.7.1` in WP0.) | Supply-chain control. SQLite ≥ 3.54 is needed for `preserveOnInitFailure`. `v2.8.0` fixes `GHSA-r3rv-3mw2-rv5c`, hot-journal key verification, page-1 salt check, cipher-config UAF and malformed `hexkey` handling. SIMD128 is supported across the entire target matrix (Chrome 91+, Firefox 89+) and is smaller gzipped (~582 vs ~591 KB). | Third-party npm package. Committing the binaries. `v2.7.1` (superseded). Baseline `v2.8.0-wasm` (larger; only needed for pre-SIMD browsers outside our target matrix). |
| D-06 | The database runs in a **dedicated module worker**. **Age encryption stays on the main thread.** | Sync access handles exist only in dedicated workers (P-3). The age secret key never leaves the main thread. | Decrypting Drive files inside the worker, which would mean sending it the age secret key |
| D-07 | **Database key = HKDF-SHA256(age secret key, random per-store salt, info including the store ID)**, derived at unlock and never stored. | Independent of the password, so password changes and recovery-key unlocks don't affect it. Deleting the salt makes any leftover bytes undecryptable. | A password-derived key (breaks on password change). A fixed salt (no way to make leftovers undecryptable). A stored, wrapped random data key (more complexity). |
| D-08 | **One store per account and vault.** Store ID (`pid`) = first 32 hex characters of `SHA-256("sm/v1\|" + googleSub + "\|" + vaultPublicKey)`, with its own pool name and OPFS directory. | Isolates accounts; a re-created vault gets a new store. | One store for everyone. A store ID from the Google account (`sub`) alone. |
| D-09 | **Manual "Sync now" with reminders.** Optional sync when the app opens. Sync offered at logout. **No background sync.** (Owner) | Background sync can't work: tokens last about an hour, there's no refresh token, and Background Sync is Chromium-only (P-9, P-10). | Continuous upload (recommended in the evaluation, declined by the owner). Service-worker or periodic sync. |
| D-10 | **Reminders are driven by unsynced changes.** Warning when the oldest unsynced change is older than the reminder setting (1, 3 or 7 days; default 3) or 30+ records are pending. Critical at max(7 days, 2× the setting). | No nagging when nothing is pending. Caps exposure at about 45 records. | A time-only reminder ("not synced in 3 days") |
| D-11 | **Drive layout v2: one file per month**, `emotionbook/YYYY-MM.age`. Legacy `YYYY.age` files are migrated, verified, then moved to Drive trash. | Year files reach 1–10 MB (§3.3). Monthly files stay under about 1 MB and within the 5 MB multipart limit. | Year files with resumable uploads. Gzip before encryption (no longer plain JSON). One file per record (too many downloads). |
| D-12 | **Minimal merge:** the newer `updatedAt` wins per record. Deletions are kept as deletion markers (`deleted[]`, kept 365 days). A record missing from a remote file is never deleted. Legacy records count as `updatedAt = 0`. | Fits the single-writer assumption (A1); deterministic and cheap. | CRDTs or an operation log. Separate files per device. |
| D-13 | **Logout keeps the encrypted database.** "Sync and log out" is the default when changes are unsynced. Removal is an explicit action. (Owner) | Encrypted data on the device is as safe as the data on Drive. | Wiping on logout |
| D-14 | **Launch reads the local database first**, with no download at launch. (Owner) | Single writer; remote changes are pulled during sync. | Checking Drive on every launch (+1 list call) |
| D-15 | **One tab owns the database** (a Web Lock held by the worker), with an explicit "Use it here" takeover. | `opfs-sahpool` is exclusive to one tab (P-4); this is the simplest correct behaviour. | An owner tab that relays other tabs' requests. `OPFSCoopSyncVFS`. |
| D-16 | **Devices not set up, or unsupported, keep saving directly to Drive**, reading and writing the v2 monthly files, with today's bugs fixed. | "First launch behaves as today", plus a fallback for private windows. | Read-only on those devices. An in-memory SQLite database. |
| D-17 | **Setup is opt-in per device** ("trust this device"). | Privacy: no lasting copy on shared or untrusted devices. | Setting up every device automatically |
| D-18 | **Always set `preserveOnInitFailure: true`.** (Corrected from typo `reserveOnInitFailure` in WP0.) | The default wipes storage when start-up fails (P-5), which is unacceptable with unsynced data. | The default behaviour |
| D-19 | **An unencrypted status record in localStorage** holds only: set-up flag, last sync time, oldest unsynced time. No counts, no content. | The header indicator and logout dialog must work without loading SQLite. | Reading status only from the encrypted database (loads ~582 KB of WASM on every unlock) |
| D-20 | **Introduce Vitest** (unit tests) **and Playwright** (browser and worker tests). | No test runner exists; the sync, merge and crypto paths need automated coverage. | Manual testing only |
| D-21 | **All Drive access for EmotionBook goes through an `EmotionBookDriveGateway`** (list, download, upload, trash). | One place to substitute a fake Drive in tests, and Drive details stay isolated. | Calling `GoogleDriveStorage` directly everywhere |
| D-22 | **`month_key` (`YYYY-MM`, local time) is fixed when a record is written.** Records from Drive take the month of the file they came from. | Records don't jump between months when the device's time zone changes. | Recomputing the month on every read |

---

## 5. Architecture

### 5.1 Overview
```
MAIN THREAD (React app)
  EmotionBook UI ──> useEmotionBook ──> EmotionBookStore (mode, repository, sync status)
                                             |                         |
                                      LocalRepository          DriveRepository        <- devices not set up / unsupported
                                             |                         |
       SyncEngine / Bootstrap ───────────────+                         |
       (list -> pull+merge -> push)          |  RPC over postMessage   |
          |                                  v                         |
          | age encrypt/decrypt (vault identity stays on the main thread)
          +──────────────> EmotionBookDriveGateway <───────────────────+
                                  |
                                  v
                          GoogleDriveStorage ──> Google Drive API  (silent-memoirs/emotionbook/YYYY-MM.age)

                    dbKey (32 bytes, transferred once per unlock)
                                  |
                                  v
DEDICATED WORKER  emotionbook/local/db.worker.ts
  Web Lock "sm-eb-db-<pid>" held for the worker's lifetime
  SQLite3MC WASM ─ oo1.DB('/emotionbook.db', vfs: 'multipleciphers-sm-eb-<pid>')
     └─ cipher VFS shim (ChaCha20-Poly1305 pages)
          └─ opfs-sahpool 'sm-eb-<pid>' ─ OPFS /sm/<pid>/eb/*  (FileSystemSyncAccessHandle pool)
```
- **Write:**
  1. The form submits and `prepareRecord` runs on the main thread.
  2. `db.putRecord` runs in the worker as one transaction.
  3. The UI updates and the status record is refreshed.
  4. No network call is made.
- **Sync:**
  1. List the Drive folder.
  2. For each remote file that changed: download, decrypt, merge.
  3. For each dirty month: export, encrypt, upload, mark synced.
  4. Verify migrated legacy files, then trash them.
  5. Update the status record.

### 5.2 Code layout
FEAT-0014 requires EmotionBook code to stay inside `src/modules/emotionbook/`. Only the shared changes listed under "Shared" are made outside it.

```
app/src/modules/emotionbook/
  data/
    repository.ts          EmotionBookRepository interface + shared types
    prepareRecord.ts       normalization (moved from useEmotionBook) + toRecordRow()
    monthKey.ts            monthKeyOf(date), yearOfMonthKey()
    codec.ts               Drive file formats v1 (legacy year) / v2 (month): names, parse, serialize, mergeView()
    merge.ts               pure merge decisions (record / tombstone)
    driveGateway.ts        EmotionBookDriveGateway interface + Google implementation
    driveRepository.ts     Drive-direct repository (replaces sync.ts; v2 + bug fixes)
    localRepository.ts     SQLite-backed repository (talks to dbClient)
  local/
    engine-pin.ts          SQLITE3MC_VERSION + asset base URL
    sqlite3mc.d.ts         minimal type declarations for the vendored module
    dbProtocol.ts          worker request/response types
    db.worker.ts           dedicated module worker (SQLite + VFS + meta.json + Web Lock)
    dbOps.ts               SQL operations on a DB handle (pure; testable)
    schema.ts              DDL + migrations (PRAGMA user_version)
    dbClient.ts            main-thread singleton: start/open/call/shutdown, takeover, lifecycle events
    keys.ts                deriveDbKey() (HKDF)
    presence.ts            hasLocalStore(pid), readAccountHash(pid), removeLocalStore(pid) (main-thread OPFS)
    openLocalStore.ts      start -> derive -> open orchestration
    bootstrap.ts           first download / resume
    syncEngine.ts          syncEmotionBook()
    syncEntry.ts           lightweight entry: syncEmotionBookNow(ctx) for header/logout (dynamic imports)
  store/
    EmotionBookStoreProvider.tsx   mode resolution + repository selection
    useEmotionBookStore.ts
  sync/                    LIGHT: may be imported by the app shell; must not create the worker
    statusBeacon.ts        localStorage status beacon (read/write/subscribe)
    reminder.ts            computeReminderLevel()
    prefs.ts               reminderDays / syncOnOpen / enrollPromptDismissed per pid
    useEmotionBookSyncStatus.ts
    EmotionBookSyncIndicator.tsx   header icon
  components/
    SyncStatusBar.tsx, SyncReminderBanner.tsx, EnableOnDeviceCard.tsx,
    EnrollmentProgress.tsx, OtherTabNotice.tsx, StoreErrorNotice.tsx
  settings/
    EmotionBookDeviceCard.tsx      Settings page card (LIGHT)
  sync.ts                  REMOVED after WP4 (superseded by data/driveRepository.ts)

Shared (outside the module)
  app/src/lib/storage.ts           paging + ids/md5 in listings; upload returns metadata; downloadFileById; trashFile
  app/src/lib/googleAuth.ts        GoogleUserProfile.sub
  app/src/lib/devicePartition.ts   computePartitionId(), computeAccountHash()   (NEW, generic)
  app/src/lib/appEvents.ts         VAULT_LOCKED_EVENT, APP_LOGOUT_EVENT          (NEW)
  app/src/contexts/AppContext.tsx  emit lifecycle events; expose devicePartitionId
  app/src/components/ProtectedLayout.tsx  header indicator + logout dialog variants
  app/src/modules/settings/index.tsx      renders EmotionBookDeviceCard
  app/scripts/fetch-sqlite3mc.mjs  vendoring script (NEW)
  app/public/vendor/sqlite3mc/<version>/sqlite3.{mjs,wasm}   (generated, git-ignored)
```

### 5.3 Device storage layout
```
OPFS root
└── sm/
    └── <pid>/                        one per Google account + vault (D-08)
        ├── meta.json                 { "v":1, "salt":"<base64url 32B>", "accountHash":"<hex>", "createdAt":"<ISO>", "appVersion":"x.y.z" }
        └── eb/                       opfs-sahpool directory (VFS-managed; nothing else may live here)
            └── <pool slots>          emotionbook.db + rollback journal, page-encrypted

localStorage (plaintext, D-19)
  sm:eb:status:<pid>   { "v":1, "enrolled":true, "lastSyncAt":<ms|null>, "unsyncedSince":<ms|null>, "lastError":<string|null> }
  sm:eb:prefs:<pid>    { "v":1, "reminderDays":3, "syncOnOpen":false, "enrollPromptDismissed":false }
```
- **`pid`:** the first 32 hex characters of `SHA-256("sm/v1|" + googleSub + "|" + vaultPublicKey)`.
- **`accountHash`:** `SHA-256("sm/account|" + googleSub)`. It lets "remove old stores" offer only stores belonging to the **same** Google account (for example from a re-created vault). Other accounts' stores are never touched.
- **What counts as "set up":** the presence of `meta.json`. The status record in localStorage is only advisory (it can be cleared on its own).
- **Pool settings:** pool name `sm-eb-<pid>`, cipher VFS `multipleciphers-sm-eb-<pid>`, `initialCapacity: 6`, `preserveOnInitFailure: true`, `forceReinitIfPreviouslyFailed: true`.

### 5.4 Keys and their lifecycle
```
password ──PBKDF2-SHA256 (600k, existing)──> hex ──age scrypt──> unwraps vault_key.age ──> age secret key
                                                                     (main-thread memory only, as today)
age secret key ──HKDF-SHA256(salt = meta.salt, info = "silent-memoirs/emotionbook-db/v1/<pid>")──> dbKey (32 bytes)
dbKey ──postMessage (transferred; main-thread copy detached)──> worker ──PRAGMA key = 'raw:<64 hex>'──> SQLite3MC page encryption
vault public key ──age X25519──> emotionbook/YYYY-MM.age on Drive (same primitive as today)
```

| Event | Action |
|---|---|
| Unlock (vault identity available) | Nothing is loaded. The status record is read for the header. |
| EmotionBook opened, or a sync is triggered | `dbClient.start(pid)`: worker reads or creates `meta.json` and returns the salt. Main thread derives `dbKey`. `dbClient.open(dbKey)`: worker keys the database, checks the key, zeroes the key bytes. |
| Lock (`performVaultLock`, manual or after 10 min idle) | `VAULT_LOCKED_EVENT`: `close` sent to the worker (500 ms timeout), then `worker.terminate()`. Committed writes are durable. |
| Logout (`handleLogout`) | Same as lock, triggered by `APP_LOGOUT_EVENT`. The encrypted database stays (D-13). |
| Remove from this device | Worker (if running): `db.close()`, `poolUtil.removeVfs()`, terminate. Main thread: `removeEntry(pid, { recursive: true })` under `/sm/`. Clear the `sm:eb:*:<pid>` keys. |

The hex key string inside the worker can't be zeroed (JavaScript strings are immutable). It lives only until `terminate()`.

### 5.5 Encryption at rest: threat model

| Threat | Protected? | How |
|---|---|---|
| Lost or stolen device, disk image, copied browser profile, OS or cloud backups of the profile | Yes | Every database page is encrypted (ChaCha20-Poly1305); the key is derived at unlock and never stored. |
| Someone using the same browser profile while the vault is locked (DevTools, OPFS) | Yes | Same as above. |
| Leftover bytes after "Remove from this device" | Yes | The salt is deleted with the store, so the key for any leftovers can't be re-derived. |
| Tampering with the database file | Detected | Each page is authenticated; opening or reading fails. |
| Malicious extension, script injection or compromised dependency **while unlocked** | No (same as today) | Out of scope. A future hardening step is a Content-Security-Policy `<meta>` tag. |
| Attacker modifies the browser profile, then waits for the user to unlock | No | No browser app can defend against this. |
| Metadata | Partial | The localStorage status record reveals: set up or not, last sync time, oldest unsynced time. OPFS reveals the database size. No content, counts or record names are exposed. |

The resulting property: **stealing the device gives an attacker what stealing the Drive gives them** — encrypted data plus `vault_key.age`. The vault password remains the only gate.

### 5.6 SQLite schema (v1)
```sql
PRAGMA foreign_keys = ON;               -- set on every open
-- Rollback journal (default). Do NOT enable WAL on this VFS.

CREATE TABLE record (
  id            TEXT PRIMARY KEY,
  occurred_at   INTEGER NOT NULL,       -- ThoughtRecord.dateTime, epoch ms
  month_key     TEXT NOT NULL,          -- 'YYYY-MM', local time, fixed at write (D-22); Drive partition
  year          INTEGER NOT NULL,       -- CAST(substr(month_key,1,4) AS INTEGER)
  situation     TEXT NOT NULL DEFAULT '',
  thoughts      TEXT NOT NULL DEFAULT '',
  avg_intensity INTEGER NOT NULL DEFAULT 0,
  payload       TEXT NOT NULL,          -- canonical ThoughtRecord JSON without updatedAt ('{}' for tombstone stubs)
  updated_at    INTEGER NOT NULL,       -- epoch ms; LWW clock (legacy imports: occurred_at)
  deleted_at    INTEGER,                -- tombstone; NULL = live
  change_seq    INTEGER NOT NULL        -- 0 = matches Drive; >0 = local change sequence (kv.next_seq)
) STRICT;
CREATE INDEX record_live_time ON record(occurred_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX record_live_year ON record(year, occurred_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX record_month     ON record(month_key);

CREATE TABLE record_emotion (           -- normalized for analytics; live records only
  record_id  TEXT NOT NULL REFERENCES record(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,          -- 0 = primary selection
  core       TEXT,
  secondary  TEXT,
  tertiary   TEXT,
  emotion_id TEXT NOT NULL,             -- most specific id of the chain
  intensity  INTEGER NOT NULL,
  PRIMARY KEY (record_id, position)
) STRICT;
CREATE INDEX record_emotion_emotion ON record_emotion(emotion_id);

CREATE TABLE drive_file (               -- every EmotionBook file we know on Drive
  name          TEXT PRIMARY KEY,       -- '2026-12.age' or legacy '2026.age'
  kind          TEXT NOT NULL CHECK (kind IN ('month', 'legacy-year')),
  partition_key TEXT NOT NULL,          -- '2026-12' or '2026'
  file_id       TEXT,
  md5           TEXT,                   -- md5Checksum last downloaded or uploaded
  synced_seq    INTEGER NOT NULL DEFAULT 0,  -- month files: snapshot seq of last successful upload
  state         TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'trashed'))
) STRICT;

CREATE TABLE month_dirty (              -- months that must be uploaded
  month_key TEXT PRIMARY KEY,
  reason    TEXT NOT NULL CHECK (reason IN ('local', 'migration')),
  priority  INTEGER NOT NULL,           -- 0 = gained/changed records; 1 = only lost records (moved out)
  since     INTEGER NOT NULL,           -- first time it became dirty (epoch ms)
  dirty_seq INTEGER NOT NULL            -- highest change_seq that dirtied it (0 for migration)
) STRICT;

CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
-- keys: next_seq, last_sync_at, last_sync_error, bootstrap_state ('pending'|'complete')

PRAGMA user_version = 1;
```
- **Marking a month dirty** (upsert): `reason = 'local'` wins over `'migration'`. `priority` takes the minimum. `since` takes the minimum. `dirty_seq` takes the maximum.
- **Unsynced count:** `SELECT count(*) FROM record r LEFT JOIN drive_file f ON f.name = r.month_key || '.age' WHERE r.change_seq > coalesce(f.synced_seq, 0)`.
- **`unsyncedSince`:** `SELECT min(since) FROM month_dirty WHERE reason = 'local'`.
- **Analytics example** (future): `SELECT e.emotion_id, count(*), avg(e.intensity) FROM record_emotion e JOIN record r ON r.id = e.record_id WHERE r.deleted_at IS NULL AND r.year = 2026 GROUP BY 1 ORDER BY 2 DESC;`

### 5.7 Drive file format v2 (monthly)
- **Name:** `silent-memoirs/emotionbook/YYYY-MM.age`. Match it with `^(\d{4})-(0[1-9]|1[0-2])\.age$`.
- **Legacy name:** `YYYY.age`. Match it with `^(\d{4})\.age$`.
- **Content:** UTF-8 JSON, age X25519-encrypted to the vault public key (binary, not armored). This is exactly today's `encryptData()`.
```json
{
  "format": "silent-memoirs/emotionbook-month",
  "version": 2,
  "month": "2026-12",
  "updatedAt": "2026-12-22T11:55:11.195Z",
  "records": [
    {
      "id": "6f1c…", "dateTime": "2026-12-22T09:12:00.000Z",
      "situation": "…", "automaticThoughts": "…",
      "emotionIntensity": 62,
      "emotionIntensities": [{ "emotionId": "annoyed", "intensity": 70 }],
      "emotionSelections": [{ "coreEmotion": "angry", "secondaryEmotion": "frustrated", "tertiaryEmotion": "annoyed" }],
      "coreEmotion": "angry", "secondaryEmotion": "frustrated", "tertiaryEmotion": "annoyed",
      "updatedAt": "2026-12-22T09:13:05.000Z"
    }
  ],
  "deleted": [{ "id": "a91e…", "deletedAt": "2026-12-20T18:02:00.000Z" }]
}
```
- **Order:** `records` are sorted newest `dateTime` first, as in v1.
- **Deletion markers:** `deleted` holds markers up to **365 days** old (`TOMBSTONE_RETENTION_DAYS`). Because Drive-only mode does not migrate or trash legacy `YYYY.age` files, legacy files require at least one local-store migration sync within 365 days so deleted legacy records do not reappear after tombstone expiry.
- **Empty months:** a month with no records and no markers is moved to trash, not uploaded.
- **Portability:** `age -d -i key.txt 2026-12.age` prints plain JSON, so the files stay usable with standard tools.

### 5.8 Merge rules (pure functions in `data/merge.ts`, run inside the worker)

| Local row | Remote item | Action |
|---|---|---|
| none | record | **insert** with `change_seq = 0` and `month_key` = the file's month (v2) or computed from `dateTime` (legacy) |
| exists, `local.updated_at < remote.updatedAt` | record | **replace** the row: `deleted_at = NULL`, `change_seq = 0`, file's month. The newer remote version wins, even over unsynced local edits. |
| exists, `local.updated_at >= remote.updatedAt` (ties included) | record | **keep local** (if it has unsynced changes it's uploaded later) |
| none | deletion marker | **insert a stub**: payload `'{}'`, `deleted_at = updated_at = deletedAt`, `change_seq = 0` |
| exists, `local.updated_at < deletedAt` | deletion marker | **apply**: `deleted_at = updated_at = deletedAt`, `change_seq = 0`, delete its `record_emotion` rows |
| exists, `local.updated_at >= deletedAt` | deletion marker | **keep local** |
| live local row, synced, missing from the remote file | — | **keep**. Never delete because something is missing; prefer a record coming back over losing one. |

- **Legacy v1 records** have no `updatedAt` and count as `0`, so they can only *insert* missing ids.
- **Duplicates across files:** if a record appears in two files (for example after an interrupted move), the copy with the newer `updatedAt` wins, and the row's month follows the winning file.

### 5.9 Sync, first-download and migration algorithms
**`syncEmotionBook(ctx, { reason })`** runs on the main thread, and only in the tab that owns the database.
```
0. Token freshness: if token older than SESSION_REFRESH_TARGET_MS (50 min) -> await triggerRefresh(true)
   (falls back to the existing "Reconnect Google Drive" modal).
1. listing = gateway.list()                                                     1 call, 100 units
2. PULL  for f in listing where kind(f) in {month, legacy-year}
           and (unknown(f.name) or known.md5 != f.md5Checksum):
           months first, then legacy:
             bytes = gateway.download(f); json = decryptData(secret, bytes)     200 units each
             parsed = codec.parseRemoteFile(f.name, json)
             db.mergeRemote({ file: f, kind, partitionKey, rows, tombstones })  // records md5 + file_id
3. PUSH  dirty = db.getDirtyMonths()  ordered by priority ASC, month_key ASC
           for m in dirty:
             snap = db.exportMonth(m, cutoff = now - 365d)  // { snapshotSeq, fileId, records[], tombstones[] }
             if snap.records empty and snap.tombstones empty:
                 if snap.fileId: gateway.trash(...); db.forgetDriveFile(m)
                 db.clearDirty(m, snap.snapshotSeq); continue
             json  = codec.serializeMonthFile(m, snap.records, snap.tombstones, now)
             bytes = encryptData(publicKey, json)
             meta  = gateway.upload(`${m}.age`, bytes)                          50 units each
             db.markMonthSynced(m, meta.id, meta.md5Checksum, snap.snapshotSeq)
             // upsert drive_file; DELETE month_dirty WHERE dirty_seq <= snapshotSeq
4. MIGRATE (legacy-year files with state 'active' and no remaining 'migration' months for that year):
             verifyLegacyMigrated(year)  // §below; one-time cost
             gateway.trash(legacy); db.markLegacyTrashed(name)
5. db.setKv('last_sync_at', now); db.setKv('last_sync_error', '')
6. statusBeacon.write({ lastSyncAt: now, unsyncedSince: db.getSyncSummary().unsyncedSince, lastError: null })
```
- **Typical cost** (one dirty month, nothing changed remotely): **2 calls, 150 units, at most ~1 MB uploaded.**
- **Upload order:** months that gained records upload before months that only lost them (`priority`). An interrupted sync can therefore leave a record duplicated on Drive (resolved by the merge), never missing.
- **Writes during a sync** are allowed. Anything written after the export snapshot keeps `change_seq > snapshotSeq` and stays dirty.
- **Each month is independent and safe to repeat.** On failure, store `last_sync_error`, keep the dirty months, and surface the error. A 401 goes through the existing token-refresh queue in `GoogleDriveStorage`.

**`bootstrap()`** is the first download for a newly set-up device.
```
listing = gateway.list()
for f in month files (concurrency 3):  download -> decrypt -> parse -> db.mergeRemote(kind 'month')
for f in legacy files:                 download -> decrypt -> parse -> db.mergeRemote(kind 'legacy-year')
       // inserted legacy rows: change_seq 0, updated_at = occurred_at;
       // each month receiving legacy rows: markDirty(month, 'migration', 0, now, 0)
db.setKv('bootstrap_state', 'complete'); db.setKv('last_sync_at', now)
statusBeacon.write({ enrolled: true, lastSyncAt: now, unsyncedSince: null })
```
If `bootstrap_state` isn't `'complete'` when the database opens, re-run the bootstrap before showing local data. The merge is safe to repeat.

**`verifyLegacyMigrated(year)`** checks that a legacy year file is fully migrated before trashing it. It runs once per legacy file and costs (1 + number of months) downloads.
1. Download and parse the legacy file to get its record ids `L`.
2. Find the month files that should now hold them: the months of `year`, plus the `month_key` of any local row for an id in `L` (records that moved).
3. Download and parse those month files. Collect the ids of their records and deletion markers into `C`.
4. If every id in `L` is in `C`, trash the legacy file (recoverable from Drive trash for 30 days). Otherwise keep it, log a warning, and try again on the next sync.

### 5.10 Sync status, status record and reminders
- **Status record** (`sync/statusBeacon.ts`, D-19):
  - **Written:**
    - after every local write: `unsyncedSince ??= now`
    - after every sync: from the database summary
    - after setup and after removal
  - **Read by:** the header indicator, the logout dialog and the Settings card, none of which load the worker.
  - **Cross-tab:** other tabs see changes through the `storage` event, and the same tab through a `sm:eb-status` `CustomEvent`.
- **Status shape:**
```ts
interface EmotionBookSyncStatus {
  enrolled: boolean;
  lastSyncAt: number | null;
  unsyncedSince: number | null;   // from beacon or DB
  unsyncedCount: number | null;   // only when the DB is open
  syncing: boolean;
  lastError: string | null;
  level: ReminderLevel;           // 'none' | 'info' | 'warning' | 'critical'
}
```
- **Reminder levels** (`sync/reminder.ts`, pure function; `reminderDays` ∈ {1, 3, 7}, default 3):

| Level | Condition | Shown as |
|---|---|---|
| `none` | `unsyncedSince == null` | Neutral status: "Backed up to Drive · {relative}" |
| `info` | unsynced, younger than `reminderDays`, fewer than 30 records | "{n} changes not backed up yet" in the status bar; header dot |
| `warning` | oldest unsynced ≥ `reminderDays` days **or** ≥ 30 unsynced records | Dismissible banner in EmotionBook; header warning colour |
| `critical` | oldest unsynced ≥ max(7, 2 × `reminderDays`) days | Banner that can't be dismissed; header error colour |

### 5.11 Store modes (`EmotionBookStoreProvider`)
```
            ┌──────────── checking ────────────┐
            v                 v                v
      unsupported       not-enrolled       (meta.json exists)
     (Drive mode)       (Drive mode)              |
                            | Enable              v
                            v               opening ──> other-tab ──(Use it here)──> opening
                        enrolling ──fail──> enroll-failed (Retry / Cancel → not-enrolled)
                            | ok                  |
                            └────────> ready <────┘ ok      opening ──err──> error (WRONG_KEY | CIPHER_MISSING | VFS_INIT_FAILED | QUOTA)
```
- **`checking`** works out `pid` (needs `sub` and the vault public key), whether OPFS is supported, and whether a store exists (`presence.hasLocalStore`).
- **Drive mode** (`unsupported`, `not-enrolled`) uses `DriveRepository`.
- **`ready`** uses `LocalRepository`.
- **Browser cleared the data:** if the status record says `enrolled` but `meta.json` is missing, show the data-cleared notice (§6.3), then switch to `not-enrolled`.

### 5.12 One tab owns the database
- **Holding the lock:** the worker takes `navigator.locks.request('sm-eb-db-<pid>', { ifAvailable: true }, cb)` and holds it until the database closes or the worker is terminated. If the lock is already held, it responds `LOCKED_BY_OTHER_TAB`.
- **Takeover:**
  1. Tab B posts `{ type: 'takeover' }` on the `BroadcastChannel('sm-eb-<pid>')`.
  2. Tab A closes its database, terminates its worker (which releases the lock), and shows "EmotionBook moved to another tab".
  3. Tab B retries `start()` with a 3 s `AbortSignal` timeout.
- **Sync** only happens in the owning tab, so no separate sync lock is needed.
- **The journal** is unaffected in every tab.

### 5.13 Error codes and failure handling

| Code | Cause | What the user sees | Recovery |
|---|---|---|---|
| `UNSUPPORTED` | No OPFS or sync access handles; private window | Unsupported notice; Drive mode | — |
| `LOCKED_BY_OTHER_TAB` | Another tab owns the store | Other-tab notice | "Use it here" |
| `VFS_INIT_FAILED` | Pool start-up failed (data kept, thanks to `preserveOnInitFailure`) | Error notice | Retry once (`forceReinitIfPreviouslyFailed`), then offer a reload |
| `CIPHER_MISSING` | `sqlite3mc_vfs_create` failed or cipher pragmas rejected (a build problem) | Error notice | A bug: check the vendored files |
| `WRONG_KEY` | `SQLITE_NOTADB` after keying (for example the store belongs to another vault) | "Can't be opened with this vault" | Remove from this device |
| `QUOTA` | `QuotaExceededError` | Error notice with storage usage | Free space; sync, then remove the store |
| `NOT_OPEN` | Call made before `open` | (programming error) | — |
| `INTERNAL` | Anything else | Generic error with code | Retry; logs (never record content) |

Sync errors (Drive or network) are stored in `kv.last_sync_error` and in the status record's `lastError`. The changed months stay dirty, so nothing is lost.

---

## 6. User Experience & Interaction Flow

### 6.1 Entry points
- **EmotionBook page:**
  - status bar next to the existing toolbar
  - setup card (Drive mode, supported browser, not dismissed)
  - reminder banner
  - progress, other-tab and error notices
- **Header:** `EmotionBookSyncIndicator` next to [`<SessionTimerWidget />`](../app/src/components/ProtectedLayout.tsx#L168), shown only on set-up devices. Clicking it syncs; the tooltip shows status.
- **Settings:** an "EmotionBook on this device" card in [settings](../app/src/modules/settings/index.tsx). It shows status, whether storage is persistent, storage used, last sync, unsynced count (when open), preferences (reminder days, sync on open), and actions: Enable, Sync now, Remove from this device, Remove old stores.
- **Logout dialog** in [ProtectedLayout](../app/src/components/ProtectedLayout.tsx#L461): variants by sync state.

### 6.2 Flows
1. **Set up:**
   1. Click Enable.
   2. Capability check, then `navigator.storage.persist()`. If denied, show the persistence warning but continue.
   3. Start and open the store.
   4. First download, with progress ("n/total files").
   5. Mode `ready`; toast "EmotionBook is now stored on this device".
2. **Write:** submit the form. The record is committed locally, the UI updates immediately, and the "Saved" toast shows. The status bar moves to `info`.
3. **Sync now** (status bar, banner, header or Settings): the button shows a spinner. On success, toast "EmotionBook synced" and the status returns to `none`. On failure, toast with the error, `lastError` is shown, and "Retry" is available.
4. **Sync on open** (if enabled): after unlock, if `now - lastSyncAt ≥ 24 h`, sync once in the background. No dialogs, unless a token refresh needs the existing reconnect dialog.
5. **Lock:** the store closes silently. On unlock it reopens when EmotionBook is visited or a sync is triggered.
6. **Logout:**
   - **Set up with unsynced changes:** three buttons (Cancel / Log out without syncing / **Sync and log out**), plus a "Remove EmotionBook data from this device…" link.
   - **Set up and synced:** the normal text, plus the removal link.
   - **Not set up:** unchanged.
7. **Remove from this device:** a confirmation dialog, with the extra unsynced-data warning when relevant. Then the store is deleted and EmotionBook returns to Drive mode.
8. **Second tab:** the other-tab notice with "Use it here". The previous tab shows "moved to another tab" with "Use it here".
9. **Unsupported or private window:** the unsupported notice once (dismissible). EmotionBook works in Drive mode.

### 6.3 UI text

| Key | Text |
|---|---|
| enroll.title | Keep EmotionBook on this device |
| enroll.body | Save and browse instantly from an encrypted copy on this device. Changes go to Google Drive when you sync. |
| enroll.note | Only enable this on a device you trust. You can remove it any time. |
| enroll.cta / enroll.later | Enable on this device / Not now |
| enroll.progress | Preparing EmotionBook on this device… {done}/{total} files |
| enroll.failed | Couldn't finish setting up EmotionBook on this device. Your data on Google Drive is unchanged. — Try again / Cancel |
| enroll.done | EmotionBook is now stored on this device. |
| persist.denied | Your browser may clear stored data without asking (for example in private windows). Sync often, or install the app to your home screen. |
| status.none | Backed up to Drive · {relative} |
| status.info | {n} changes not backed up yet |
| status.syncing | Syncing with Google Drive… |
| status.error | Last sync failed · Retry |
| banner.warning | {n} thought record changes exist only on this device (since {date}). Sync now to back them up. — Sync now |
| banner.critical | EmotionBook hasn't been backed up for {days} days. If this device or its browser data is lost, these changes are lost too. — Sync now |
| header.tooltip.none | EmotionBook backed up {relative} |
| header.tooltip.pending | EmotionBook: changes not backed up since {date} |
| toast.synced | EmotionBook synced — Backed up {months} month(s) to Google Drive. |
| logout.unsynced | EmotionBook has changes on this device that aren't on Google Drive yet (since {date}). If you log out without syncing, they stay encrypted on this device. |
| logout.buttons | Cancel / Log out without syncing / Sync and log out |
| logout.removeLink | Remove EmotionBook data from this device… |
| remove.title | Remove EmotionBook from this device? |
| remove.body | This deletes the encrypted EmotionBook copy on this device. Data already on Google Drive is not affected. |
| remove.unsynced | {n} changes that aren't on Google Drive will be lost permanently. |
| otherTab.body | EmotionBook is open in another tab. It can only be used in one tab at a time. — Use it here |
| movedAway.body | EmotionBook moved to another tab. — Use it here |
| unsupported.body | This browser can't keep EmotionBook on the device (for example in a private window). EmotionBook saves directly to Google Drive here. |
| cleared.body | The EmotionBook copy on this device is no longer available — the browser removed it. Changes not synced since {date} couldn't be recovered. — Set up again / Dismiss |
| wrongKey.body | The EmotionBook copy on this device can't be opened with this vault. — Remove from this device / Cancel |

`{relative}` and `{date}` use `dayjs` (already a dependency) with the `relativeTime` plugin.

---

## 7. Detailed Implementation Breakdown (Implementation Plan)

### 7.1 How to pick this up
- Work through the packages in §7.3 in dependency order. Each one has a clear goal, the files it touches, steps, and a **"Done when"** checklist that can be verified on its own.
- **Update the Status column in §7.3** as you go (`Not started` → `In progress` → `Done`). Record surprises inside the package as a short **Notes** entry.
- **WP0 is a go/no-go gate.** If it fails, stop and revisit D-03/D-04 before writing product code.
- **WP2, WP3 and WP4 can start before or alongside WP0.** They don't depend on SQLite, and WP4 can ship on its own: it fixes the data-loss bug and shrinks Drive-mode uploads.
- Run every command from `app/` (Agents.md §2).

### 7.2 Conventions for this feature
- **TypeScript settings:** `erasableSyntaxOnly` is on, so don't use `enum`, parameter properties or `namespace`. Use string-literal unions and `as const` objects. `verbatimModuleSyntax` is on, so import types with `import type`.
- **Worker messages:** follow the export worker's pattern (`src/lib/export/exportTypes.ts`): discriminated unions with a `kind` field plus a numeric request `id`. Create the worker with `new Worker(new URL('./db.worker.ts', import.meta.url), { type: 'module' })`.
- **Never log record content, keys or decrypted JSON.** Log codes and counts only.
- **Never send the age secret key to the worker.** Only `dbKey`, transferred.
- **Module boundaries:**
  - EmotionBook-specific code stays in `src/modules/emotionbook/`.
  - Files under `sync/` and `settings/` must not create the worker or import `local/db.worker.ts`. Heavy work is reached through `local/syncEntry.ts` with `await import(...)`.
- **UI:** Mantine components and `@mantine/notifications` for toasts, consistent with the rest of the module.
- **Before finishing any package:** `npm run lint`, `npm run build`, and (once WP10 exists) `npm run test`.

### 7.3 Work packages

| WP | Title | Depends on | Estimate | Status |
|---|---|---|---|---|
| WP0 | Spike: SQLite3MC on `opfs-sahpool` (go/no-go) | — | 1–2 d | Done (desktop complete; live device & Pages preview deferred) |
| WP1 | Vendored SQLite3MC files and build pipeline | WP0 | 0.5–1 d | Done (Linux CI pending first push) |
| WP2 | Shared foundations (Drive storage, `sub`, store ID, lifecycle events) | — | 1–2 d | Done (unit tests passing; manual checks pending) |
| WP3 | EmotionBook data core: codec, record preparation, month key, merge | — | 1.5–2 d | Done (unit tests passing) |
| WP4 | Repository interface, Drive gateway, Drive repository (fallback + bug fixes) | WP2, WP3 | 2 d | Done (unit tests passing; manual checks pending) |
| WP5 | Database worker, protocol, client, schema, keys, tab ownership | WP1, WP3 | 3–4 d | Done (unit, SQL & browser tests passing) |
| WP6 | Local repository, store provider, hook refactor | WP4, WP5 | 2 d | Done (unit tests passing; manual checks pending) |
| WP7 | Device setup and first download | WP6 | 1.5–2 d | Done (unit & browser tests passing; manual checks pending) |
| WP8 | Sync engine and legacy migration | WP7 | 2.5–3 d | Done (unit & browser tests passing; manual checks pending) |
| WP9 | UI: status record, reminders, header, Settings card, logout, removal, notices | WP6, WP8 | 3–4 d | Done (unit & browser tests passing; manual checks pending) |
| WP10 | Test setup and tests (Vitest, Playwright, device matrix) | runs alongside; closes last | 3–4 d | Done (automated unit/SQL/E2E complete; manual device matrix pending) |
| WP11 | Docs and release | all | 0.5 d | Done (Agents.md, FEAT-0018 doc, version bump `1.2.0`, vault instructions) |
| | **Total** | | **≈ 22–28 days (4.5–5.5 weeks)** | |

This is up from the 3.5–5 week evaluation estimate. The extra time covers the vendoring pipeline, v2 support in the Drive-mode fallback, verifying legacy migration, and the browser test harness.

### 7.4 Work package details

#### WP0 — Spike: SQLite3MC on `opfs-sahpool` (go/no-go)
**Goal:** prove the exact stack on our hosting and target browsers before writing product code. Use a throwaway branch.  
**Steps**
1. Download `sqlite3mc-2.7.1-sqlite-3.54.1-wasm.zip` from the [v2.7.1 release](https://github.com/utelle/SQLite3MultipleCiphers/releases/tag/v2.7.1) (and `v2.8.0` baseline + `simd128` builds for comparison). Verify SHA-256 against `SHA256SUMS` (§3.6). Copy `jswasm/sqlite3.mjs` and `jswasm/sqlite3.wasm` to `app/public/vendor/sqlite3mc/<version>/`.
2. Write a minimal module worker that:
   1. `import()`s the module from `${import.meta.env.BASE_URL}vendor/sqlite3mc/<version>/sqlite3.mjs`, then calls `sqlite3InitModule()`.
   2. Installs the pool: `installOpfsSAHPoolVfs({ name: 'sm-eb-spike', directory: '/sm/spike/eb', initialCapacity: 6, preserveOnInitFailure: true, forceReinitIfPreviouslyFailed: true })`.
   3. Wraps it: `capi.sqlite3mc_vfs_create('sm-eb-spike', 0)` should return `0`.
   4. Opens `new sqlite3.oo1.DB({ filename: '/spike.db', vfs: 'multipleciphers-sm-eb-spike', flags: 'c' })`.
   5. Keys it: `PRAGMA cipher='chacha20'`, then `PRAGMA hexkey='<64 hex>'` (and compare against `PRAGMA key='raw:<64 hex>'`), then `SELECT count(*) FROM sqlite_master`.
   6. Creates the §5.6 tables and inserts 5,000 realistic rows in one transaction.
3. **Reopen:** reload the page, reopen, and check the count. A wrong key must fail with `SQLITE_NOTADB`. Test `PRAGMA key='raw:<hex>'` as an alternative.
4. **Measure** on each device:
   - worker start to database open (cold and warm)
   - single-row insert, p95
   - loading a year (5,475 rows) and parsing the payloads
   - the internal key-derivation cost of `hexkey` vs `raw:`
5. **Check for leaks:** `poolUtil.exportFile('/spike.db')`, then search for known test strings. None may appear.
6. **Two tabs:** in a second tab, start-up must fail **without wiping data**, and the Web Lock check must work.
7. **Hosting:** deploy to a GitHub Pages preview (fork or a temporary branch). Check the MIME types for `.mjs`/`.wasm` and that `BASE_URL` paths (`/silent-memoirs/`) resolve.
8. **Browsers (updated scope, 2026-12-23):** Chrome and Firefox on Windows, Android (tab and installed PWA) and macOS. iOS, Safari and incognito/private windows are out of scope.

**Done when**
- [x] A "Spike results" table (device × metric × pass/fail) is added at the end of this package (desktop Windows recorded; Android/macOS/Pages preview rows remain open).
- [x] A go/no-go decision is recorded here (**GO — 2026-12-23:** owner approved proceeding to WP1 based on desktop Windows findings; Android Chrome/Firefox, macOS Chrome/Firefox, and the live GitHub Pages preview are deferred to later before release, tracked in §8.4 and §11.3). No-go plan B: official `@sqlite.org/sqlite-wasm` with per-record AES-GCM. That gives up SQL over encrypted fields, so D-02/D-03 must be revisited with the owner.
- [x] The cipher (`chacha20`), key form (`PRAGMA key = 'raw:<64 hex>'`) and pinned version (`v2.8.0-wasm-simd128`) are confirmed and applied throughout this document.

**Spike results (2026-12-23 — desktop Windows only; WP0 not yet fully closed)**
- **Updated target scope (owner, 2026-12-23):** Chrome and Firefox on Windows, Android, and macOS only. iOS (any browser), Safari, and incognito/private windows on any platform are **out of scope**.
- **Environment:** `Windows_NT 10.0.26300 x64`, Node `v24.18.0`, local server mimicking GitHub Pages (`base: '/silent-memoirs/'`, `.mjs` → `text/javascript`, `.wasm` → `application/wasm`, **no COOP/COEP headers** → `crossOriginIsolated: false`, `SharedArrayBuffer: false`). Workload: §5.6 schema (`journal_mode = delete`, `STRICT`, `FOREIGN KEY ... ON DELETE CASCADE`), 5,000 bulk rows + 475 single `putRecord` transactions (5,475 total, 10,950 `record_emotion` rows, real emotion IDs, English + Bengali/Devanagari UTF-8).
- **Verified release artifacts (all SHA-256 hashes match each release's `SHA256SUMS`):**

| Variant | Zip SHA-256 | `sqlite3.mjs` (445,706 B / 95,269 B gz) | `sqlite3.wasm` | Total gzipped |
|---|---|---|---|---|
| `v2.7.1-wasm` | `be082d143a7865d22a1bfa2a66c5fe1d04eff41b8a78a370e942ea6fc0f3afac` | `4eef14ec482818b6261e9df2641cddc8b3e63936df7e59e1fa607e2fe24a7381` | 1,078,177 B / 484,200 B gz (`5087143d75e160f19b2178c042d152575bed8befe04a0a8b80e576cd6168505d`) | **~579 KB** |
| `v2.8.0-wasm` | `d032813fc21743846c5a53715f9288593de4986999ba67b259c7b653d033586d` | `4eef14ec482818b6261e9df2641cddc8b3e63936df7e59e1fa607e2fe24a7381` | 1,105,936 B / 495,426 B gz (`76e5086135671a926d960602cab60f2bd36bf4f55335c3a02b3a21c14ddc4701`) | **~591 KB** |
| `v2.8.0-wasm-simd128` | `8a117eed799120ca96e28ae6c5a906d9d12a08261affddbea48513b13e8d0754` | `4eef14ec482818b6261e9df2641cddc8b3e63936df7e59e1fa607e2fe24a7381` | 1,085,405 B / 487,177 B gz (`b7c074ce8d2f2ae756793defa3efd3887c961d95f997c8e68d2bcfb3506efd32`) | **~582 KB** |

- **Desktop browser × metric matrix** (all tested rows reported `hasWasmSimd: true`, analytics query 12–14.5 ms, non-Latin round-trip intact, wrong key + 1-byte page-2 tamper rejected with `SQLITE_NOTADB` code 26, zero plaintext hits on exported 9.35 MB DB and UTF-8/UTF-16LE scan):

| Browser / variant | Cold init | Warm reopen (`hexkey`*) | Single insert p50 / p95 (≤ 50 ms) | Load 5,475 + `JSON.parse` | `hexkey` / `raw:` p50 | Wrong key & tamper | Leak scan (export / `.opaque/*`) | Reload persists | 2-tab + takeover | `persist()` | Result |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Chrome 159 / `2.7.1` | 139 ms | 146 ms | 7.2 / 8.8 ms | 29.7 ms (21.1 + 8.4) | 33.6 / 0.4 ms | Pass (26) | 0 hits / — | Pass (5,475) | — | `false` | Pass |
| Chrome 159 / `2.8.0` | 121 ms | 149 ms | 7.2 / 9.1 ms | 32.4 ms (23.5 + 8.7) | 31.5 / 0.4 ms | Pass (26) | 0 hits / — | Pass (5,475) | — | `false` | Pass |
| Chrome 159 / `2.8.0-simd128` | 124 ms | 144 ms | 7.1 / 8.1 ms | 29.3 ms (20.8 + 8.4) | 30.5 / 0.4 ms | Pass (26) | 0 hits / 0 hits (6 files, 1.02 MB) | Pass (5,475) | Pass | `false` | Pass |
| Edge 159 / `2.7.1` | 148 ms | 171 ms | 7.2 / 41.1 ms | 33.3 ms (24.5 + 8.6) | 32.4 / 0.6 ms | Pass (26) | 0 hits / — | Pass (5,475) | — | `false` | Pass |
| Edge 159 / `2.8.0` | 130 ms | 152 ms | 7.2 / 40.6 ms | 32.3 ms (24.0 + 8.1) | 31.9 / 0.5 ms | Pass (26) | 0 hits / — | Pass (5,475) | — | `false` | Pass |
| Edge 159 / `2.8.0-simd128` | 128 ms | 171 ms | 6.8 / 39.3 ms | 32.4 ms (23.7 + 8.4) | 31.1 / 0.4 ms | Pass (26) | 0 hits / — | Pass (5,475) | Pass | `false` | Pass |
| Firefox 149 / `2.7.1` | 447 ms | 232 ms | 27 / 67 ms | 48 ms (24 + 24) | 38 / 1 ms | Pass (26) | 0 hits / — | — | — | `true` | Pass (p95 > 50 ms on 2.7.1) |
| Firefox 149 / `2.8.0` | 220 ms | 176 ms | 18 / 24 ms | 40 ms (22 + 18) | 41 / 1 ms | Pass (26) | 0 hits / — | — | — | `true` | Pass |
| Firefox 149 / `2.8.0-simd128` | 221 ms | 174 ms | 14 / 18 ms | 43 ms (22 + 20) | 37 / 1 ms | Pass (26) | 0 hits / 0 hits (6 files, 1.02 MB) | Pass (510, restart) | Pass | `true` | Pass |

  \*Warm reopen timings above used `PRAGMA hexkey` (~30–49 ms KDF overhead). With `PRAGMA key = 'raw:<64 hex>'`, keying drops to ~0.4–1 ms.

- **Key technical findings (applied to §3.6, D-05, D-18, §5, WP1, WP5, WP10, §8 and §11):**
  1. **Critical typo corrected — `reserveOnInitFailure` → `preserveOnInitFailure`:** All 10 original references in FEAT-0018 used `reserveOnInitFailure`, which does **not** exist in `sqlite3.mjs` (it only matched as a substring of `preserveOnInitFailure`). The real option is `preserveOnInitFailure` (default `false`); leaving the typo causes `installOpfsSAHPoolVfs` to call `thePool.removeVfs()` (`removeEntry('.opaque', { recursive: true })`) on non-lock init failures, wiping the store. (On handle-lock contention specifically, `removeEntry` fails silently because another tab holds open handles.)
  2. **`PRAGMA hexkey` vs `PRAGMA key = 'raw:<64 hex>'`:** `hexkey` runs SQLite3MC's 64,007-iteration KDF (30.5–41 ms p50 on desktop). `PRAGMA key = 'raw:<64 hex>'` skips the redundant KDF (0.4–1.0 ms p50; HKDF-SHA256 derivation itself measured 0.0–0.1 ms median) and is equivalent in format to `x'<64 hex>'`. Short raw keys (`raw:a1b2c3d4`) fail with `SQLITE_ERROR`. **`hexkey` and `raw:` files are not interchangeable**, so `raw:<64 hex>` is locked in before WP5.
  3. **`v2.7.1` vs `v2.8.0-wasm-simd128`:** `v2.8.0` fixes `GHSA-r3rv-3mw2-rv5c` (static libsodium symbol collision), verifies the key before hot-journal replay, verifies ChaCha20 page-1 salt, fixes a cipher-config use-after-free, and hard-fails malformed `hexkey` (`"Malformed hex string. The database connection can no longer be used."` vs `v2.7.1`'s `"Malformed hex string"`). A DB created in `v2.7.1` (`raw:` key) opened cleanly in `v2.8.0-simd128` (55/55 rows on both Chrome and Firefox). `v2.8.0-wasm-simd128` is slightly smaller than baseline `v2.8.0-wasm` (~582 vs ~591 KB gz) and faster on Firefox (bulk insert 473 vs 627 ms; single p95 18 vs 24 ms); Wasm SIMD128 is supported in every browser in the target matrix (Chrome/Edge 91+, Firefox 89+).
  4. **Node 24 compatibility (WP10):** Default `mod.default()` fails under Node 24 (`undici` rejects `fetch('file:///...')`), **but** passing an `instantiateWasm` hook backed by `fs.readFileSync('sqlite3.wasm')` works across all three builds for both unencrypted `:memory:` and encrypted `multipleciphers-unix` (MEMFS, `SQLITE_NOTADB` code 26). `@sqlite.org/sqlite-wasm` is not needed as an extra devDependency.
  5. **`worker.terminate()` handling (WP5):** Calling `worker.terminate()` emits neither `onmessage` nor `onerror`; `dbClient.ts` must reject all pending RPC promises immediately on terminate (caused an indefinite hang during spike takeover testing until fixed).
  6. **Vite 8 build check:** Using Vite `8.0.7` in isolation, `import(/* @vite-ignore */ `${import.meta.env.BASE_URL}vendor/sqlite3mc/.../sqlite3.mjs`)` compiled cleanly to `/silent-memoirs/vendor/sqlite3mc/.../sqlite3.mjs` and copied `dist/vendor/sqlite3mc/...` intact. *(Update from WP1: once `sqlite3.wasm` sits under `app/public/vendor/`, Workbox's default `globPatterns` **does** add `vendor/sqlite3mc/2.8.0/sqlite3.wasm` to `dist/sw.js`'s precache manifest, though `sqlite3.mjs` is excluded and `injectRegister` is `null`.)*
  7. **Observation notes:** Edge single-row insert p95 was `39.3–41.1 ms` (p50 ~7 ms; still ≤ 50 ms). `persist()` returned `false` on Chrome/Edge localhost and `true` on Firefox's normal profile. Two-worker raw contention without Web Locks failed with `NoModificationAllowedError` and preserved 100/100 rows after clean close in both Chrome and Firefox.
  8. **Informational private-window results (out of target scope):** Chrome `--incognito` and Edge `--inprivate` allowed OPFS (`persist: false`, ephemeral); Firefox `-private-window` failed with `SecurityError: Security error when calling GetDirectory`.
- **Not yet verified (cannot run on Windows host / without publishing a preview):**
  - Android Chrome (tab & installed PWA) and Android Firefox. *(Theoretical assessment: high confidence on Chrome Android 109+ and Firefox Android 111+; main real-device risks to watch are stale `NoModificationAllowedError` locks on rapid reload / background kill and flash `fsync()` write latency — mitigated in WP5.)*
  - macOS Chrome and macOS Firefox.
  - Live GitHub Pages preview headers for `.mjs` and `.wasm` (current live site only serves JS as `application/javascript; charset=utf-8` because `rage-wasm` is inlined).

#### WP1 — Vendored SQLite3MC files and build pipeline
**Goal:** reproducible, verified, git-ignored WASM files in every dev build and CI build. It must work on Windows and Linux.  
**Files:** `app/scripts/fetch-sqlite3mc.mjs` (new), `app/package.json`, `app/.gitignore`, `app/src/modules/emotionbook/local/engine-pin.ts` (new).  
**Steps**
1. Add devDependency `fflate` (pure-JS unzip; Windows has no `unzip`).
2. Write `fetch-sqlite3mc.mjs` in Node with no shell dependencies. It must:
   1. Use the constants `VERSION = '2.8.0'`, `SQLITE = '3.54.1'`, `ZIP_NAME = 'sqlite3mc-2.8.0-sqlite-3.54.1-wasm-simd128.zip'`, `ZIP_SHA256 = '8a117eed799120ca96e28ae6c5a906d9d12a08261affddbea48513b13e8d0754'` and `FILES = { 'sqlite3.mjs': '4eef14ec482818b6261e9df2641cddc8b3e63936df7e59e1fa607e2fe24a7381', 'sqlite3.wasm': 'b7c074ce8d2f2ae756793defa3efd3887c961d95f997c8e68d2bcfb3506efd32' }`.
   2. Skip work if `public/vendor/sqlite3mc/<VERSION>/` already holds both files with matching hashes.
   3. Download `https://github.com/utelle/SQLite3MultipleCiphers/releases/download/v<VERSION>/<ZIP_NAME>` and `sqlite3mc-<VERSION>-SHA256SUMS`.
   4. Check the zip hash against `ZIP_SHA256` **and** against its line in `SHA256SUMS`.
   5. Extract only `sqlite3mc-wasm-3540100-simd128/jswasm/sqlite3.mjs` and `…/sqlite3.wasm` (note the `-simd128` directory prefix!), verify their hashes, and write them.
   6. Stop with a clear error on any mismatch.
3. Add to `package.json`:
   - `"vendor:sqlite3mc": "node scripts/fetch-sqlite3mc.mjs"`
   - `"predev": "npm run vendor:sqlite3mc"`
   - `"prebuild": "npm run vendor:sqlite3mc"`

   The deploy workflow's `npm run build` then fetches the files automatically.
4. Add `public/vendor/` to `app/.gitignore`.
5. `engine-pin.ts`: `export const SQLITE3MC_VERSION = '2.8.0';` and `export const SQLITE3MC_BASE = \`${import.meta.env.BASE_URL}vendor/sqlite3mc/${SQLITE3MC_VERSION}/\`;`. A unit test (WP10) checks it matches the script's `VERSION`.
6. **Upgrading later:** change the constants, run the script, re-run WP0 steps 2–5 on Chrome and Firefox (desktop & Android), update §3.6. Optionally verify `SHA256SUMS` with the release's `.sig`/`.pem` using cosign.

**Done when**
- [x] On a clean checkout, `npm run build` produces `dist/vendor/sqlite3mc/2.8.0/sqlite3.{mjs,wasm}`.
- [x] A tampered zip or file fails the build.
- [ ] Works on Windows (PowerShell) and Linux (CI). *(Verified on Windows PowerShell / Node 24.18.0; pure Node + `fflate`, no shell deps. Linux CI confirmation pending first CI run.)*
- [x] The vendored files are not tracked by git.

**Notes (2026-12-23)**
- `fflate` (`^0.8.4`) was installed with `--legacy-peer-deps`, matching CI's `npm ci --legacy-peer-deps` (pre-existing `@mantine/dates@9.1.1` vs `@mantine/core@9.0.1` peer conflict).
- `fetch-sqlite3mc.mjs` exports its constants and verification helpers (`verifyZipHashes`, `extractAndVerifyFiles`, `parseSha256Sums`, `sha256Hex`) and guards `main()` behind an entrypoint check so WP10 tests can import it without triggering downloads. Writes are staged to temp files and renamed into place; a corrupted cached file warns and is re-downloaded and re-verified.
- **Service worker precache catch:** `dist/sw.js` lists `vendor/sqlite3mc/2.8.0/sqlite3.wasm` (not `sqlite3.mjs`) because Workbox's default `globPatterns` matches `*.wasm`. It is currently inert because `injectRegister: null`, but add `workbox.globIgnores` for `vendor/sqlite3mc/**` in `vite.config.ts` if SW registration is ever enabled.
- `npm run lint` still exits 1 with 35 pre-existing issues (33 errors, 2 warnings) in unrelated files; `engine-pin.ts` passes ESLint cleanly.

#### WP2 — Shared foundations
**Goal:** the generic pieces EmotionBook needs, without changing journal behaviour.  
**Files:** `src/lib/storage.ts`, `src/lib/googleAuth.ts`, `src/lib/devicePartition.ts` (new), `src/lib/appEvents.ts` (new), `src/contexts/AppContext.tsx`.  
**Steps**
1. `storage.ts`:
   - `StorageDirectoryItem` gains `id: string`, `md5Checksum?: string | null` and `size?: number | null`.
   - `listDirectoryItems(prefix)`:
     - Request `fields=nextPageToken,files(id,name,mimeType,modifiedTime,md5Checksum,size)` with `pageSize=1000`.
     - Loop on `nextPageToken`.
     - Seed `pathCache` with `normalize(fullPrefix + '/' + name) → id`.
   - `uploadFile(...)`: append `fields=id,md5Checksum,modifiedTime` to the upload URL. Return `UploadResult = { id; md5Checksum: string | null; modifiedTime: string }`, and update the `StorageProvider` interface (existing callers ignore the result).
   - New `downloadFileById(fileId): Promise<Uint8Array | null>`.
   - New `trashFile(path): Promise<void>`: `PATCH /files/{id}` with body `{ "trashed": true }`, then drop the cache entry.
   - Keep the 401 behaviour unchanged.
2. `googleAuth.ts`: add `sub: string | null` to `GoogleUserProfile`. Parse it in `fetchGoogleUserProfile` and when reading the cache; older caches without `sub` become `null`.
3. `devicePartition.ts`:
   - `computePartitionId(sub, vaultPublicKey)`: `bufferToHex(SHA-256("sm/v1|" + sub + "|" + vaultPublicKey.trim())).slice(0, 32)`.
   - `computeAccountHash(sub)`: `bufferToHex(SHA-256("sm/account|" + sub))`.
4. `appEvents.ts`: `export const VAULT_LOCKED_EVENT = 'sm:vault-locked'`, `export const APP_LOGOUT_EVENT = 'sm:app-logout'`, and `emitAppEvent(name)` (`window.dispatchEvent(new Event(name))`).
5. `AppContext.tsx`:
   - Emit `VAULT_LOCKED_EVENT` in `performVaultLock` ([L198](../app/src/contexts/AppContext.tsx#L198)), before the state resets.
   - Emit `APP_LOGOUT_EVENT` in `handleLogout` ([L170](../app/src/contexts/AppContext.tsx#L170)), before `resetAppState`.
   - Add `devicePartitionId: string | null` to the context, computed once `vaultManager.identity` and `userProfile.sub` are known. If `sub` is missing after unlock, re-fetch the profile once with the current token and cache it.

**Done when**
- [x] Unit tests (mocked `fetch`) cover paging, ID seeding, the upload `fields` parameter and result, and `trashFile`. *(Verified in `src/lib/storage.test.ts`.)*
- [ ] Journal smoke test passes: save an entry with an image, open the viewer, last-entry panel, PDF export, rebuild manifest. *(Manual check pending.)*
- [ ] A fresh login caches the profile with `sub`; an old cache without `sub` gets filled in after unlock. *(Implemented; manual check pending.)*

**Notes (2026-12-23)**
- `devicePartition.ts` implements its own 3-line Web Crypto `sha256Hex` helper instead of importing `bufferToHex` from `src/lib/crypto.ts`, avoiding a top-level `@kanru/rage-wasm` import so WP10 Node/Vitest tests stay clean.
- `downloadFileById` and `trashFile` were added on `GoogleDriveStorage` (not `StorageProvider`), matching the WP2 interface scope; `StorageProvider.uploadFile` now returns `Promise<UploadResult>`.
- `GoogleDriveStorage.listDirectoryItems` parses Drive's string/number `size` into `number | null`, guards `nextPageToken` paging, and seeds `pathCache` for returned items (including folders).
- `AppContext.tsx` keys `partitionState` by `${userSub}|${vaultPublicKey}` so `devicePartitionId` clears synchronously on lock/logout without calling `setState` synchronously inside `useEffect`; the post-unlock profile backfill resets its attempt ref if cleaned up before settling (StrictMode-safe).
- `npm run build` (`tsc -b && vite build`) exited 0. ESLint on the 5 touched files reported only the 2 pre-existing errors (`AppContext.tsx:508` `react-refresh/only-export-components`, `storage.ts:206` `data as any`); no new errors or warnings.

#### WP3 — EmotionBook data core: codec, record preparation, month key, merge
**Goal:** pure, fully unit-tested logic shared by both repositories, the worker and the sync engine.  
**Files:** `data/monthKey.ts`, `data/prepareRecord.ts`, `data/codec.ts`, `data/merge.ts` (all new); `types.ts` (add `updatedAt?: string` to `ThoughtRecord`).  
**Interfaces**
```ts
// monthKey.ts
export function monthKeyOf(date: Date): string;            // local time 'YYYY-MM'
export function yearOfMonthKey(monthKey: string): number;

// prepareRecord.ts — normalization moved out of useEmotionBook (create/update today)
export type ThoughtRecordInput = Omit<ThoughtRecord, 'id' | 'updatedAt'>;
export function prepareRecord(input: ThoughtRecordInput, opts: { id?: string }): ThoughtRecord;
export interface EmotionRow { position: number; core: string | null; secondary: string | null; tertiary: string | null; emotionId: string; intensity: number }
export interface RecordRow {
  id: string; occurredAt: number; monthKey: string; year: number;
  situation: string; thoughts: string; avgIntensity: number;
  payload: string;           // canonical JSON, dateTime ISO, no updatedAt
  updatedAt: number; emotions: EmotionRow[];
}
export function toRecordRow(record: ThoughtRecord, updatedAt: number, monthKey?: string): RecordRow;
export function fromPayload(payload: string, updatedAt: number): ThoughtRecord;   // dateTime -> Date

// codec.ts
export const EMOTIONBOOK_DIR = 'emotionbook';
export const TOMBSTONE_RETENTION_DAYS = 365;
export type RemoteFileKind = 'month' | 'legacy-year';
export function classifyFileName(name: string): { kind: RemoteFileKind; partitionKey: string } | null;
export interface RemoteTombstone { id: string; deletedAt: number }
export interface ParsedRemoteFile { kind: RemoteFileKind; partitionKey: string; rows: RecordRow[]; tombstones: RemoteTombstone[]; invalid: number }
export function parseRemoteFile(name: string, json: string): ParsedRemoteFile;      // v1 + v2; legacy updatedAt = 0
export function serializeMonthFile(month: string, records: { payload: string; updatedAt: number }[],
                                   tombstones: RemoteTombstone[], now: number): string;
export function mergeView(files: ParsedRemoteFile[]): { live: RecordRow[]; tombstones: RemoteTombstone[] }; // Drive mode

// merge.ts
export interface LocalMergeState { updatedAt: number; deletedAt: number | null }
export function decideRecord(local: LocalMergeState | null, remoteUpdatedAt: number): 'insert' | 'replace' | 'keep';
export function decideTombstone(local: LocalMergeState | null, deletedAt: number): 'insert-stub' | 'apply' | 'keep';
```
**Rules:** see §5.7 and §5.8. `parseRemoteFile` skips invalid records (missing `id`, `situation`, or a valid `dateTime`), as `deserializeRecords` does today, and counts them in `invalid`.  
**Done when**
- [x] Unit tests cover: *(Verified in `monthKey.test.ts`, `merge.test.ts`, `prepareRecord.test.ts`, `codec.test.ts`.)*
  - v1 and v2 round-trips
  - legacy records parsed as `updatedAt = 0`
  - newer-wins merge with ties
  - deletion markers: apply, keep, and stub
  - month boundaries (Dec→Jan, DST) and a non-Latin text round-trip
  - marker retention cutoff and invalid-record counting
- [x] `useEmotionBook` uses `prepareRecord` (no behaviour change).

**Notes (2026-12-23)**
- `prepareRecord` preserves `useEmotionBook`'s existing normalization behavior (`normalizeEmotionSelections`, `normalizeEmotionIntensities`, `calculateAverageEmotionIntensity`) while cloning `dateTime` and omitting `updatedAt`.
- `toRecordRow` produces canonical JSON with ISO `dateTime` and no `updatedAt`; it derives `record_emotion` rows from `getRecordEmotionSelections` / `getRecordEmotionIntensities` so legacy v1 records without `emotionSelections` still populate analytics rows.
- `fromPayload` omits `updatedAt` when `updatedAt <= 0` so legacy records round-trip without a synthetic epoch timestamp.
- `parseRemoteFile` treats all `legacy-year` records as `updatedAt = 0`, uses the file's month key for v2 `month` files (and `monthKeyOf(dateTime)` for legacy files), falls back to `DEFAULT_EMOTION_INTENSITY` for non-finite `emotionIntensity`, and counts malformed record/tombstone entries in `invalid`.
- `serializeMonthFile` writes `format: "silent-memoirs/emotionbook-month"`, `version: 2`, deduplicates tombstones by latest `deletedAt` within `TOMBSTONE_RETENTION_DAYS` (365d), and sorts records newest `dateTime` first.
- `mergeView` processes `month` files before `legacy-year` files using `decideRecord` / `decideTombstone` so v2 month files win exact-timestamp ties (e.g. `updatedAt === 0`).
- `npm run build` (`tsc -b && vite build`) exited 0; `npx eslint` on all 6 touched WP3 files exited 0 with zero warnings.

#### WP4 — Repository interface, Drive gateway, Drive repository (fallback + bug fixes)
**Goal:** one repository interface. Drive mode moves to the v2 monthly files and drops the wasted calls and the double write. **This package can ship on its own.**  
**Files:** `data/repository.ts`, `data/driveGateway.ts`, `data/driveRepository.ts` (new); `useEmotionBook.ts` (refactor); `sync.ts` (delete once unused).  
**Interfaces**
```ts
// repository.ts
export type RepositoryMode = 'drive' | 'local';
export interface EmotionBookRepository {
  readonly mode: RepositoryMode;
  listYears(): Promise<string[]>;                       // cheap: cached listing (drive) / SQL (local)
  loadYear(year: string): Promise<ThoughtRecord[]>;     // live records, newest first
  create(input: ThoughtRecordInput): Promise<ThoughtRecord>;
  update(id: string, input: ThoughtRecordInput): Promise<ThoughtRecord>;
  remove(record: ThoughtRecord): Promise<void>;
  exportAll(): Promise<ThoughtRecord[]>;
  importAll(records: ThoughtRecord[]): Promise<{ imported: number; skipped: number }>;
}

// driveGateway.ts
export interface RemoteFileMeta { name: string; id: string; md5Checksum: string | null; modifiedTime: string; size: number | null }
export interface EmotionBookDriveGateway {
  list(): Promise<RemoteFileMeta[]>;                    // direct children of emotionbook/, paged
  download(file: RemoteFileMeta): Promise<Uint8Array>;
  upload(name: string, bytes: Uint8Array): Promise<RemoteFileMeta>;  // create or overwrite emotionbook/<name>
  trash(file: RemoteFileMeta): Promise<void>;
}
export function createGoogleDriveGateway(storage: GoogleDriveStorage): EmotionBookDriveGateway;
```
**Drive repository behaviour**
- **Session cache:**
  - the folder listing (fetched once per session)
  - parsed month files and legacy files per year
  - an index from record `id` to month
- **`loadYear(year)`:** download that year's month files plus any legacy `YYYY.age`, 4 at a time. Decrypt, `parseRemoteFile`, `mergeView`, cache, then return the live records sorted.
- **`create`:**
  1. `prepareRecord`, set `updatedAt = now`, `month = monthKeyOf(dateTime)`.
  2. Make sure that month is loaded.
  3. Add the record, serialize the month, encrypt, upload. **One upload.**
- **`update`:**
  - Same month: replace the record and upload once.
  - Different month: upload the **destination month first**, then the source month without the record. No deletion marker is needed, since the record moved.
- **`remove`:** add a deletion marker `{ id, deletedAt: now }` to the record's month, drop the record, and upload once. This also works for records that exist only in a legacy year file, because the marker beats the legacy copy.
- **`listYears`:** derived from the cached listing (`YYYY-MM` and `YYYY` names). **No Drive call after a write.**
- **`importAll`:** load all years, skip existing ids, group by month, and upload each affected month once.

**Hook changes (`useEmotionBook.ts`)**
- Build the repository instead of `EmotionBookSyncAdapter`. In WP6 it comes from the store instead.
- After each write, update the reducer state locally:
  - **create:** prepend the record if it's in the active year; add its year to `availableYears`.
  - **update:** replace the record or move it out of the active year; add the new year.
  - **delete:** filter the record out; refresh years via `repo.listYears()`, which is cheap.
- Remove every `adapter.listYears()` call that follows a write ([L140](../app/src/modules/emotionbook/useEmotionBook.ts#L140), L184, L202, L255).

**Done when**
- [ ] On a vault with only legacy files, EmotionBook reads as before. The first write creates `emotionbook/YYYY-MM.age`, and reads merge legacy and monthly data correctly. *(Implemented; unit tests deferred to WP10 and manual check pending.)*
- [ ] Update in the same month makes 1 upload. A move between months makes 2 uploads, destination first. Delete makes 1 upload with a deletion marker. No list calls after the first load. *(Implemented; unit tests deferred to WP10 and manual check pending.)*
- [ ] Export and import still work. `sync.ts` is deleted. *(`sync.ts` deleted; manual export/import check pending.)*

**Notes (2026-12-23)**
- `DriveEmotionBookRepository` keeps `monthCache` unmerged with legacy `legacyCache` so first writes to a legacy year create a minimal `YYYY-MM.age` without copying untouched legacy records; `mergeView` combines them on read (`loadYear` / `exportAll`).
- Cross-month moves clone state before persisting, upload the destination month first, and only modify the source month if it holds the record (avoiding pointless writes/trashes when the record lived only in a legacy year file); empty months (0 rows and 0 active tombstones) are trashed via `gateway.trash` instead of uploading an empty file (§5.7).
- `loadYear` downloads uncached month and legacy files with concurrency 4, and `indexRecordMonth` guards against older cross-year duplicate rows overwriting a newer `recordMonthIndex` entry.
- `importAll` deduplicates both against live existing records and within the import batch itself, preserves legacy emotion selections via `getRecordEmotionSelections`, and uploads each affected month once.
- `useEmotionBook` removes all post-write `listYears()` calls on `create` and `update`, uses the cached `repository.listYears()` on `delete` and `import`, and sorts updated year records newest-first.
- `app/src/modules/emotionbook/sync.ts` has been removed (`git rm`).
- `npm run build` (`tsc -b && vite build`) exited 0; `npx eslint` on all 4 WP4 source files exited 0 with zero warnings.

#### WP5 — Database worker, protocol, client, schema, keys, tab ownership
**Goal:** a robust encrypted SQLite service in a dedicated worker, plus its main-thread client.  
**Files (all new under `local/`):** `dbProtocol.ts`, `db.worker.ts`, `dbOps.ts`, `schema.ts`, `dbClient.ts`, `keys.ts`, `presence.ts`, `openLocalStore.ts`, `sqlite3mc.d.ts`.  
**Protocol (`dbProtocol.ts`)**
```ts
export type DbErrorCode = 'UNSUPPORTED' | 'LOCKED_BY_OTHER_TAB' | 'VFS_INIT_FAILED' | 'CIPHER_MISSING'
                        | 'WRONG_KEY' | 'QUOTA' | 'NOT_OPEN' | 'INTERNAL';
export type KvKey = 'next_seq' | 'last_sync_at' | 'last_sync_error' | 'bootstrap_state';
export type DbRequest =
  | { kind: 'start'; pid: string; accountHash: string; appVersion: string }   // -> { salt: Uint8Array; created: boolean }
  | { kind: 'open'; key: ArrayBuffer }                                        // transferred; -> { schemaVersion: number }
  | { kind: 'listYears' }                                                     // -> number[]
  | { kind: 'loadYear'; year: number }                                        // -> { payload: string; updatedAt: number }[]
  | { kind: 'loadAll' }
  | { kind: 'putRecord'; row: RecordRow }                                     // -> { changeSeq: number }
  | { kind: 'deleteRecord'; id: string; deletedAt: number }
  | { kind: 'importRows'; rows: RecordRow[] }                                 // -> { imported: number; skipped: number }
  | { kind: 'mergeRemote'; file: { name: string; id: string; md5: string | null; kind: RemoteFileKind; partitionKey: string };
      rows: RecordRow[]; tombstones: RemoteTombstone[] }                     // -> { inserted; replaced; kept; tombstoned }
  | { kind: 'getDriveFiles' } | { kind: 'getDirtyMonths' }
  | { kind: 'exportMonth'; month: string; tombstoneCutoff: number }           // -> { snapshotSeq; fileId; records; tombstones }
  | { kind: 'markMonthSynced'; month: string; fileId: string; md5: string | null; snapshotSeq: number }
  | { kind: 'clearDirty'; month: string; snapshotSeq: number }
  | { kind: 'forgetDriveFile'; name: string } | { kind: 'markLegacyTrashed'; name: string }
  | { kind: 'getSyncSummary' }      // -> { unsyncedCount; unsyncedSince; lastSyncAt; lastError; bootstrapState }
  | { kind: 'setKv'; key: KvKey; value: string }
  | { kind: 'close' } | { kind: 'wipe' };
export type DbRequestMessage = DbRequest & { id: number };
export type DbResponseMessage =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: DbErrorCode; message: string } };
```
**Worker (`db.worker.ts`)**
1. **`start`:**
   1. Check that `navigator.storage.getDirectory` exists and `'createSyncAccessHandle' in FileSystemFileHandle.prototype`; otherwise `UNSUPPORTED`.
   2. Take the Web Lock `sm-eb-db-<pid>` with `ifAvailable: true`, and hold it through a promise that never resolves until `close`; otherwise `LOCKED_BY_OTHER_TAB`.
   3. `import(/* @vite-ignore */ \`${SQLITE3MC_BASE}sqlite3.mjs\`)`, then `await sqlite3InitModule()` (verified under Vite 8 in WP0).
   4. `installOpfsSAHPoolVfs({ name: 'sm-eb-<pid>', directory: '/sm/<pid>/eb', initialCapacity: 6, preserveOnInitFailure: true, forceReinitIfPreviouslyFailed: true })`. On transient `NoModificationAllowedError` (Android Chrome stale file lock after rapid reload / background kill), retry 2–3 times with short backoff (e.g. 200–500 ms) before returning `VFS_INIT_FAILED`.
   5. `capi.sqlite3mc_vfs_create('sm-eb-<pid>', 0)` must return `0`; otherwise `CIPHER_MISSING`.
   6. Read or create `/sm/<pid>/meta.json` through a sync access handle (write, then `flush()`, then `close()`). A new store gets a random 32-byte salt from `crypto.getRandomValues`.
   7. Return `{ salt, created }`.
2. **`open`:**
   1. `new sqlite3.oo1.DB({ filename: '/emotionbook.db', vfs: 'multipleciphers-sm-eb-<pid>', flags: 'c' })`.
   2. `PRAGMA cipher='chacha20'`, then **`PRAGMA key='raw:<64 hex>'`** (settled in WP0 — skips redundant KDF), then **zero the key bytes**.
   3. `SELECT count(*) FROM sqlite_master`. On `SQLITE_NOTADB`: close and return `WRONG_KEY`.
   4. `PRAGMA foreign_keys=ON`, then `schema.migrate(db)`.
3. **Other requests** call `dbOps.*` inside `BEGIN IMMEDIATE … COMMIT` (reads use plain transactions).
   - Map SQLite `SQLITE_FULL` and DOM `QuotaExceededError` to `QUOTA`.
   - Map everything else to `INTERNAL` with a short message that **never includes data**.
4. **`close`:** `db.close()`, then release the lock. **`wipe`:** close, `poolUtil.removeVfs()`, delete `meta.json` and the `<pid>` directory, release the lock. After either, the main thread terminates the worker.

**`dbOps.ts`** holds one pure function per request, taking a database handle. They follow §5.6 and §5.8:
- `putRecord`:
  1. Bump `next_seq`.
  2. Upsert the record with `deleted_at = NULL` and `change_seq = seq`.
  3. Replace its `record_emotion` rows.
  4. Mark its month dirty (`'local'`, priority 0). If the month changed, also mark the previous month dirty with priority 1.
- `deleteRecord`: set the deletion marker (`deleted_at = updated_at = deletedAt`, new `change_seq`), delete its emotions, and mark the month dirty.
- `exportMonth`: reads the snapshot in a single read transaction, with `snapshotSeq = next_seq - 1`.

**`schema.ts`:** `MIGRATIONS: readonly string[]` (entry *n* takes the schema to version *n + 1*). `migrate(db)` applies the missing entries in one transaction and sets `PRAGMA user_version`.  
**`keys.ts`**
```ts
export async function deriveDbKey(ageSecretKey: string, salt: Uint8Array, pid: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const ikm = await crypto.subtle.importKey('raw', enc.encode(ageSecretKey), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(`silent-memoirs/emotionbook-db/v1/${pid}`) }, ikm, 256);
  return new Uint8Array(bits);
}
```
**`dbClient.ts`**: a singleton.
- **Methods:**
  - `start(pid, accountHash)`
  - `open(key)`: transfers `key.buffer`
  - `call(req)`: typed result per `kind`
  - `shutdown(reason)`: sends `close` with a 500 ms timeout, then calls `worker.terminate()`, **immediately rejects all pending RPC promises, and marks the client terminated** (`terminate()` fires neither `onmessage` nor `onerror` — WP0 finding).
  - `requestTakeover()`: `BroadcastChannel('sm-eb-<pid>')`, then retries `start` with a 3 s `AbortSignal`
  - `onMovedAway(cb)`
- **Event listeners:** `VAULT_LOCKED_EVENT`, `APP_LOGOUT_EVENT`, and `pagehide` (best-effort flush/close to avoid stale Android Chrome OPFS locks) call `shutdown`.

**`presence.ts`** (main thread, async OPFS, read-only plus delete):
- `hasLocalStore(pid)`
- `readMeta(pid)`
- `listStores(): { pid, accountHash }[]`
- `removeLocalStore(pid)`: `removeEntry(pid, { recursive: true })` under `/sm`; only when no worker owns the store

**`openLocalStore.ts`:** `start` → `deriveDbKey(identity.secretKey, salt, pid)` → `open` → returns `{ created }`.  
**Done when**
- [x] The harness (WP10) can start, open, put, load, close, then reopen and read the data back. *(Verified in Playwright Chromium & Firefox and Node 24 `dbOps.test.ts`.)*
- [x] A wrong key gives `WRONG_KEY`, and nothing is written. *(Verified in Node 24 `multipleciphers-unix` and Playwright Chromium & Firefox.)*
- [x] A second tab gets `LOCKED_BY_OTHER_TAB`, and takeover works in both directions. *(Verified in `dbClient.test.ts` and Playwright Chromium & Firefox.)*
- [x] `VAULT_LOCKED_EVENT` terminates the worker within 500 ms. *(Verified in `dbClient.test.ts` and Playwright Chromium & Firefox.)*
- [x] Spying on `postMessage` shows no age secret key in any message. *(Verified in Playwright Chromium & Firefox via wrapped `Worker.prototype.postMessage`.)*
- [x] An exported pool file contains no test strings. *(Verified in Playwright Chromium & Firefox UTF-8/UTF-16LE scan across `/sm/<pid>/`.)*

**Notes (2026-12-23)**
- **Protocol envelope fix:** `DbRequestMessage` wraps `{ id: number; request: DbRequest }` instead of `DbRequest & { id: number }` because `deleteRecord` already defines `id: string` (intersecting `string & number` yields `never`). `DbRequest` field names and `DbResponseMessage` match §7.4 verbatim.
- **`month_dirty.since` transition fix:** `markMonthDirty` preserves `local` timestamps when merging a `'migration'` mark into an already `'local'` month, and resets `since` to the local write's timestamp when upgrading a `'migration'` month to `'local'`, preventing stale migration timestamps from immediately triggering `warning`/`critical` reminders.
- **`dbOps` semantics:** Mutating `dbOps` helpers run without starting their own transactions so `db.worker.ts` wraps writes in `BEGIN IMMEDIATE` and reads (including `exportMonth`) in plain transactions, keeping WP10 direct calls simple. `mergeRemote` decides legacy rows against `row.updatedAt` (`0`, insert-only) while storing `updated_at = row.occurredAt` and marking inserted legacy months dirty with `reason = 'migration'`, `dirty_seq = 0`. `deleteRecord` clears row content (`payload = '{}'`) and is idempotent on missing or already-deleted IDs. `importRows` skips existing live and tombstoned IDs and allocates one `change_seq` per non-empty batch. Optional `now?: number` was added to mutating requests for deterministic WP10 tests.
- **Worker/client shutdown & OPFS safety:** `db.worker.ts` serializes all messages through a promise queue, retries `installOpfsSAHPoolVfs` 3× (200/350/500 ms) on `NoModificationAllowedError`, always passes `preserveOnInitFailure: true` and `forceReinitIfPreviouslyFailed: true`, zeroes `keyBytes` in `finally`, calls `poolUtil.pauseVfs()` best-effort on `close` to release sync access handles cleanly on mobile, and never includes raw SQL error messages in `INTERNAL` errors. `dbClient.ts` detaches/transfers `dbKey`, immediately rejects all pending promises on `worker.terminate()` (WP0 finding), shuts down on `VAULT_LOCKED_EVENT`, `APP_LOGOUT_EVENT`, and `pagehide`, and guards `BroadcastChannel` takeover notifications so listeners fire once per takeover.
- `presence.ts` also exports `isLocalStoreSupported()`, `readAccountHash()`, `LocalStoreMeta`, and base64url salt helpers shared with `db.worker.ts`. `db.worker.ts` will be emitted as a worker chunk in `dist/assets/` once WP6 imports `dbClient` / `openLocalStore`.
- `npm run build` (`tsc -b && vite build`) exited 0; `npx eslint src/modules/emotionbook/local/` exited 0 with zero errors or warnings. Ephemeral Node 24 smoke checks passed for `keys.ts`, `presence.ts`, `schema.ts`, `dbOps.ts`, and `multipleciphers-unix` ChaCha20 encryption / `SQLITE_NOTADB` (26).

#### WP6 — Local repository, store provider, hook refactor
**Goal:** EmotionBook switches between Drive mode and local mode with no UI rewrite.  
**Files:** `data/localRepository.ts`, `store/EmotionBookStoreProvider.tsx`, `store/useEmotionBookStore.ts` (new); `index.tsx` (wrap the content in the provider); `useEmotionBook.ts` (get the repository from the store).  
**Local repository mapping**

| Method | Worker calls |
|---|---|
| `listYears` | `listYears` → strings, newest first |
| `loadYear` | `loadYear(Number(year))` → `fromPayload(payload, updatedAt)` |
| `create` | `prepareRecord` → `toRecordRow(record, now)` → `putRecord` → `statusBeacon.markUnsynced(now)` |
| `update` | same as `create`, with the existing `id` |
| `remove` | `deleteRecord(id, now)` → `markUnsynced` |
| `exportAll` | `loadAll` |
| `importAll` | validate and prepare → `importRows`. Skips existing ids; imported rows are local changes, so they count as unsynced. |

**Store provider**
- Resolves the mode as in §5.11:
  1. Wait for `devicePartitionId` and `vaultManager.identity`.
  2. If OPFS isn't supported → `unsupported`.
  3. If `presence.hasLocalStore(pid)` is false → `not-enrolled` (and show the data-cleared notice if the status record says `enrolled`).
  4. Otherwise `opening`: `openLocalStore()`, then `ready`. If `bootstrap_state != 'complete'`, run the WP7 resume first.
- **Exposes** `{ mode, repository, error, enroll(), cancelEnroll(), takeOver(), removeFromDevice(), refresh() }`.
- **Keeps the worker running across route changes.** It's a singleton; only lock, logout or removal shuts it down.

**Done when**
- [ ] With a store set up, all EmotionBook views (summary, list, calendar, year switch, create, edit, delete, import, export) work with **zero Drive calls**. *(Implemented; manual & WP10 automated checks pending.)*
- [ ] Navigating away and back doesn't reopen the database. *(Implemented via `dbClient.isOpen && dbClient.pid === devicePartitionId` fast path; manual check pending.)*
- [ ] Lock, then unlock, then revisit reopens it. *(Implemented — `VAULT_LOCKED_EVENT` shuts down `dbClient`; manual check pending.)*
- [ ] Drive mode still behaves exactly as in WP4. *(Implemented; manual check pending.)*

**Notes (2026-12-23)**
- `LocalEmotionBookRepository` accepts optional `{ client, now, onMutated }` so WP9 can wire `statusBeacon.markUnsynced(pid, at)` without introducing a dependency on `sync/statusBeacon.ts` in WP6. `importAll` mirrors `DriveEmotionBookRepository`'s validation and legacy emotion-selection preservation, skips the worker call if no valid rows remain, and only invokes `onMutated` when `imported > 0` (and `remove` only when `deleted` is `true`).
- `EmotionBookStoreContext` and `useEmotionBookStore()` live in `store/useEmotionBookStore.ts` to keep `store/EmotionBookStoreProvider.tsx` compliant with `react-refresh/only-export-components`.
- `EmotionBookStoreProvider` derives `'unsupported'` and already-open `'ready'` states synchronously (no flash, no synchronous `setState` in `useEffect`), deduplicates in-flight `openLocalStore` calls per `pid` (React 19 StrictMode safe), never shuts down `dbClient` on route unmount, handles `onMovedAway` and `takeOver()`, and exposes stubbed `enroll` / `cancelEnroll` / `removeFromDevice` hooks for WP7 and WP9. WP7 will plug `bootstrap_state` resume into the `'opening'` flow, and WP9 will wire `statusBeacon` (including the data-cleared notice).
- `useEmotionBook` consumes `repository` from `useEmotionBookStore()`, reports `DbClientError` via toast + error code only (never record content), and clears `loading` on error.
- `index.tsx` wraps `<EmotionBookContent />` in `<EmotionBookStoreProvider>` and renders minimal Mantine `<Alert>` fallbacks for `'other-tab'` ("Use it here") and `'error'` ("Retry") until WP9 replaces them with dedicated notice components.
- `npm run build` (`tsc -b && vite build`) exited 0 and emitted `dist/assets/db.worker-B-2IGgwc.js` (19.28 kB) cleanly as a separate module worker chunk; `npx eslint` on all touched WP6 files exited 0 with zero errors or warnings.

#### WP7 — Device setup and first download
**Goal:** opt-in setup that safely downloads everything from Drive and can be resumed.  
**Files:** `local/bootstrap.ts`, `local/enrollment.ts`, `components/EnableOnDeviceCard.tsx`, `components/EnrollmentProgress.tsx` (new).  
**Steps**
1. **`enroll()`:**
   1. Check capability (`presence` checks plus the worker's `start` result).
   2. `const persisted = await navigator.storage.persist()`, and keep the result for the UI.
   3. `openLocalStore()`: a new store has `created: true` and `bootstrap_state = 'pending'`.
   4. Run `bootstrap(onProgress)` as in §5.9.
   5. `setKv('bootstrap_state', 'complete')`, write the status record (`enrolled: true`, `lastSyncAt: now`), and switch the mode to `ready`.
2. **On failure:** mode `enroll-failed`.
   - **Retry** re-runs the bootstrap, which is safe to repeat.
   - **Cancel** runs `wipe` and returns to `not-enrolled`.
3. **Progress** is reported per downloaded file (`done/total`).
4. **Imported data:**
   - Legacy rows use `updated_at = occurred_at` and `change_seq = 0`. Months that received legacy rows are marked dirty with reason `'migration'`, so they don't count as unsynced for reminders.
   - Monthly v2 rows use `change_seq = 0`. Each file's `file_id` and `md5` are recorded.

**Done when**
- [ ] A vault with 2 legacy years and some monthly files downloads completely. Record counts match Drive, the unsynced count is 0, and the "migration" months are dirty. *(Implemented; Playwright/manual checks pending.)*
- [ ] Killing the tab during the download, then reopening, resumes and finishes. *(Implemented via `bootstrap_state` resume in `EmotionBookStoreProvider` and `isAlreadyMerged` skipping committed files; Playwright/manual checks pending.)*
- [ ] Cancel removes all local data. *(Implemented via `cancelEnrollment` / `removeLocalStoreData`; Playwright/manual checks pending.)*

**Notes (2026-12-23)**
- Added `EB_LOCAL_STORE_ENABLED = true` in `local/engine-pin.ts` (§9.1 rollout flag) alongside lightweight sync primitives (`sync/types.ts`, `sync/statusBeacon.ts`, `sync/prefs.ts`, `sync/liveState.ts`) so `bootstrap.ts` and `enrollment.ts` update status without pulling worker/WASM code into the app shell.
- `bootstrapLocalStore` downloads month files with concurrency 3 then legacy year files sequentially, skips files already committed in `drive_file` with matching `file_id` and non-null `md5` so interrupted setup resumes cleanly, wraps errors without leaking record content, marks `bootstrap_state = 'complete'`, and updates both `statusBeacon` and `liveState`.
- `enrollLocalStore` checks capability, calls `navigator.storage.persist()` (surfacing `persistDenied` without blocking setup), reuses an already-open DB on Retry after `enroll-failed`, and exports `removeLocalStoreData` (Web Lock-guarded when the worker is not running in this tab) shared with `cancelEnrollment` and WP9 removal.
- `dbClient.ts` clears `liveState` on worker termination, and `openLocalStore.ts` records `{ open: true, schemaVersion }` in `liveState`.
- `EmotionBookStoreProvider` now wires `enroll()`, `cancelEnroll()`, and incomplete `bootstrap_state` resume during both initial `opening` and `takeOver()`, plus restores `statusBeacon` from `getSyncSummary()` if `localStorage` was cleared separately.

#### WP8 — Sync engine and legacy migration
**Goal:** "Sync now" as specified in §5.9: list, pull and merge, push, migrate, update status.  
**Files:** `local/syncEngine.ts`, `local/syncEntry.ts` (new); `dbOps` additions.  
**Interfaces**
```ts
export interface SyncContext {
  gateway: EmotionBookDriveGateway;
  identity: AgeIdentity;
  db: EmotionBookDbClient;
  ensureFreshToken: () => Promise<void>;      // wraps SessionManager.triggerRefresh(true) when token > 50 min
  now?: () => number;
}
export interface SyncReport { pulled: string[]; uploaded: string[]; trashed: string[]; remoteWins: number; durationMs: number }
export type SyncProgress = { phase: 'list' | 'pull' | 'push' | 'migrate'; done: number; total: number };
export async function syncEmotionBook(ctx: SyncContext, opts: { reason: 'manual' | 'logout' | 'app-open' },
                                      onProgress?: (p: SyncProgress) => void): Promise<SyncReport>;

// syncEntry.ts (LIGHT) — used by header indicator, logout dialog, settings, sync-on-open
export async function syncEmotionBookNow(args: { storage: GoogleDriveStorage; identity: AgeIdentity; pid: string;
  accountHash: string; ensureFreshToken: () => Promise<void>; reason: 'manual' | 'logout' | 'app-open' }): Promise<SyncReport>;
// dynamically imports openLocalStore/syncEngine; opens the store if it is not open; returns LOCKED_BY_OTHER_TAB error if another tab owns it
```
**Steps**
1. Implement steps 0–6 of §5.9 exactly, including the priority order, the empty-month trash rule and the 365-day marker cutoff.
2. **Error handling:**
   - Errors in one file don't stop the pull of other files.
   - Upload errors stop the push. Months already uploaded stay synced; the rest stay dirty.
   - Store the error text (without data) in `kv` and the status record.
3. **`verifyLegacyMigrated(year)`** as in §5.9. Trash a legacy file only when every id is accounted for.
4. **Run only one sync at a time** within the tab (an in-memory promise guard). Only the owning tab can sync.
5. **Sync on open:** after unlock, if the store is set up, `prefs.syncOnOpen` is on and `now - lastSyncAt ≥ 24 h`, call `syncEmotionBookNow({ reason: 'app-open' })` once in the background.

**Done when**
- [ ] **Typical sync** (one dirty month, Drive unchanged): exactly 1 list and 1 upload. *(Implemented; Playwright/manual checks pending.)*
- [ ] **Remote change**: a month edited directly on Drive (by a device not set up) is downloaded and merged with the newer-wins rule, then uploaded only if the local copy was newer. *(Implemented; Playwright/manual checks pending.)*
- [ ] **Moves:** a record moved between months is never missing from Drive after an interrupted sync (simulated by failing the second upload). *(Implemented via priority-ordered push; Playwright/manual checks pending.)*
- [ ] **Migration:** legacy files are trashed only after verification. Running the sync again changes nothing. *(Implemented via `verifyLegacyMigrated` and `getRecordMonths`; Playwright/manual checks pending.)*
- [ ] **Writes during a sync** stay dirty afterwards. *(Implemented via `exportMonth` snapshotSeq and `clearDirty` guard; Playwright/manual checks pending.)*

**Notes (2026-12-23)**
- Added `getRecordMonths` to `dbProtocol.ts`, `dbOps.ts` (chunked `IN (...)` batches of 500 IDs), and `db.worker.ts` so `verifyLegacyMigrated` resolves moved records' fixed `month_key`s accurately (D-22).
- `syncEngine.ts` implements §5.9 steps 0–6 with a single-flight in-tab promise guard, pull continuation on per-file errors, push abort on upload errors, `listingByName` updates after uploads/trashes before legacy verification, and an in-sync cache of parsed month ID sets during migration verification. Sync error strings are sanitized before storing in `kv.last_sync_error` or `statusBeacon.lastError`.
- `syncEntry.ts` keeps all heavy imports dynamic (`dbClient`, `openLocalStore`, `bootstrap`, `syncEngine`, `enrollment`, `driveGateway`, `devicePartition`), completes any pending `bootstrap_state` before running `syncEmotionBook`, and also exposes `enrollLocalStoreNow`, `cancelEnrollmentNow`, and `removeLocalStoreNow` for light consumers (`ProtectedLayout`, `EmotionBookDeviceCard`).
- `useEmotionBook` subscribes to `liveState.lastPulledAt` in local mode to refresh visible records silently after a sync pulls remote changes.
- WP9 wires the sync-on-open trigger in `ProtectedLayout` (after unlock, `prefs.syncOnOpen`, `≥ 24 h`).

#### WP9 — UI: status record, reminders, header, Settings card, logout, removal, notices
**Goal:** the user always knows what's backed up, and every action in §6 is available.  
**Files:**
- New under `sync/`: `statusBeacon.ts`, `reminder.ts`, `prefs.ts`, `useEmotionBookSyncStatus.ts`, `EmotionBookSyncIndicator.tsx`
- New under `components/`: `SyncStatusBar.tsx`, `SyncReminderBanner.tsx`, `OtherTabNotice.tsx`, `StoreErrorNotice.tsx`
- New under `settings/`: `EmotionBookDeviceCard.tsx`
- Modified: `index.tsx`, [`ProtectedLayout.tsx`](../app/src/components/ProtectedLayout.tsx), [`modules/settings/index.tsx`](../app/src/modules/settings/index.tsx)

**Steps**
1. **`statusBeacon.ts`:**
   - `read(pid)`, `write(pid, patch)`, `markUnsynced(pid, at)` (sets `unsyncedSince` only if it's null) and `subscribe(pid, cb)` (`storage` event plus `sm:eb-status` CustomEvent).
   - JSON is versioned (`v: 1`). Corrupt values are treated as missing.
2. **`reminder.ts`:** `computeReminderLevel({ unsyncedSince, unsyncedCount }, now, reminderDays)` as in §5.10. Pure and unit-tested.
3. **`useEmotionBookSyncStatus(pid)`:** combines the status record, the database summary (only when the store is open), the `syncing` flag and the reminder level. Uses `useSyncExternalStore`.
4. **`EmotionBookSyncIndicator`** (header):
   - Render it **only if** `status.enrolled`.
   - Use a cloud icon from `@tabler/icons-react` (for example `IconCloudCheck` / `IconCloudUpload`), coloured by level.
   - The tooltip follows §6.3.
   - Click → `syncEmotionBookNow({ reason: 'manual' })`. If another tab owns the store, show the other-tab toast.
   - Place it before `<SessionTimerWidget />` ([L168](../app/src/components/ProtectedLayout.tsx#L168)).
5. **EmotionBook page:**
   - `SyncStatusBar` on the toolbar's right with a "Sync now" button.
   - `SyncReminderBanner` (warning can be dismissed for the session; critical can't).
   - `EnableOnDeviceCard` in Drive mode when supported and not dismissed. "Not now" sets `prefs.enrollPromptDismissed`.
   - `EnrollmentProgress`, `OtherTabNotice`, `StoreErrorNotice` per store mode.
6. **Logout dialog** ([L461](../app/src/components/ProtectedLayout.tsx#L461)): implement the three variants in §6.2 (6).
   - **"Sync and log out":** show progress in the dialog. On success, `handleLogout()`. On failure, show the error with **Retry** and **Log out without syncing**.
   - **Removal link:** opens the removal confirmation, then `removeFromDevice()`, then continues the logout.
   - Keep today's unsaved-changes and PDF-export wording; combine messages where needed.
   - **Note:** [`LogoutButton.tsx`](../app/src/components/LogoutButton.tsx) is unused. Leave it, or delete it with the owner's agreement.
7. **Settings card** (`EmotionBookDeviceCard`):
   - Shows: status, whether storage is persistent (`navigator.storage.persisted()`), origin usage (`navigator.storage.estimate()`), last sync, unsynced count when the store is open, and the last error.
   - Preferences: reminder days (1/3/7) and sync on open.
   - Actions: Enable, Sync now, Remove from this device.
   - **"Remove old stores":** lists `presence.listStores()` entries with the same `accountHash` but a different `pid`, and removes them after confirmation.
   - A **Diagnostics** expander shows the SQLite3MC version, pool name, schema version and pid prefix.
8. **Removal** (`removeFromDevice`):
   - Confirm, with the unsynced count from the database or the status record.
   - If the worker is running: `wipe`, then terminate. Otherwise: `presence.removeLocalStore(pid)`.
   - Clear `sm:eb:status:<pid>` and `sm:eb:prefs:<pid>`, and switch to `not-enrolled`.
   - If another tab owns the store, ask the user to close it or take over first.

**Done when**
- [ ] Every string in §6.3 appears in the right place. *(Implemented across `EnableOnDeviceCard`, `EnrollmentProgress`, `SyncStatusBar`, `SyncReminderBanner`, `EmotionBookSyncIndicator`, `OtherTabNotice`, `StoreErrorNotice`, `RemoveLocalStoreModal`, `EmotionBookDeviceCard`, `index.tsx`, and `ProtectedLayout.tsx`; manual review pending.)*
- [x] Reminder levels change at the documented thresholds (checked with a fake clock in unit tests and by editing the status record by hand). *(Unit-tested across all boundary thresholds in `sync/reminder.test.ts`; manual check still open.)*
- [ ] The header indicator appears only on set-up devices, and loads no WASM until clicked. *(Implemented via `useEmotionBookSyncStatus` + dynamic imports in `syncEntry.ts`; manual/bundle check pending.)*
- [ ] All three logout variants work, including "Sync and log out" failing. *(Implemented in `ProtectedLayout.tsx`; manual check pending.)*
- [ ] After removal, `/sm/<pid>/` no longer exists in OPFS. *(Implemented via `removeLocalStoreData` / `removeLocalStoreNow` with Web Lock guard; Playwright/manual check pending.)*

**Notes (2026-12-23)**
- Added `sync/reminder.ts` (pure threshold logic), `sync/format.ts` (`dayjs` + `relativeTime`, byte formatting, lock/safe error helpers without importing `dbClient.ts`), `sync/useEmotionBookSyncStatus.ts` (`useSyncExternalStore` over `statusBeacon`, `prefs`, and `liveState` with 60 s reminder-level tick), and `sync/EmotionBookSyncIndicator.tsx`.
- Added `components/SyncStatusBar.tsx`, `components/SyncReminderBanner.tsx` (warning dismissible for session, critical non-dismissible), `components/OtherTabNotice.tsx`, `components/StoreErrorNotice.tsx` (`WRONG_KEY` / `QUOTA` estimate / `CIPHER_MISSING` / retry), and shared `components/RemoveLocalStoreModal.tsx`.
- Added lightweight `settings/EmotionBookDeviceCard.tsx` (status, persistence, origin estimate, last sync, unsynced count when open, reminder days & sync-on-open preferences, Enable/Sync/Remove actions, same-account `Remove old stores` with Web Lock check, and Diagnostics expander) rendered from `modules/settings/index.tsx`.
- Updated `EmotionBookStoreProvider` to detect browser-cleared stores (`enrolled` beacon with missing `meta.json`), wire `LocalEmotionBookRepository.onMutated` to `markUnsynced` + live unsynced count refresh, and implement `removeFromDevice`.
- Updated `ProtectedLayout.tsx` to render `<EmotionBookSyncIndicator />` before `<SessionTimerWidget />`, trigger optional background sync-on-open once per unlock (≥ 24 h stale), and implement all three logout dialog variants plus the removal link.
- Left unused `LogoutButton.tsx` untouched per WP9 step 6.

#### WP10 — Test setup and tests
**Goal:** automated coverage for the pure logic and the browser-only parts (worker, OPFS).  
**Files:**
- `app/vitest.config.ts`, `app/playwright.config.ts`
- `app/e2e/harness/index.html`, `app/e2e/harness/harness.ts`
- `app/e2e/emotionbook-local-store.spec.ts`
- Unit tests next to their modules (`*.test.ts`)
- `package.json` scripts and devDependencies

**Steps**
1. **Install** devDependencies `vitest`, `@vitest/coverage-v8`, and `@playwright/test` (plus `fflate` from WP1). Add scripts `"test": "vitest run"`, `"test:watch": "vitest"`, `"test:coverage": "vitest run --coverage"`, and `"test:e2e": "playwright test"`.
   - In `app/vitest.config.ts`, configure `test.coverage` with `provider: 'v8'`, `reporter: ['text', 'json-summary']`, and `reportsDirectory: 'coverage'` so local runs print a readable summary and CI ([`.github/workflows/unit-tests.yml`](../.github/workflows/unit-tests.yml)) can post the coverage summary from `app/coverage/coverage-summary.json`.
   - Add `coverage/` to `app/.gitignore`.
2. **Unit tests** (Vitest, `environment: 'node'`), each with its own file:
   - **WP3 logic:** codec, merge, month key, `prepareRecord`/`toRecordRow`
   - **Reminders:** reminder levels
   - **Drive storage:** paging, ID seeding, upload `fields`, `trashFile` (mocked `fetch`)
   - **Store ID:** `devicePartition`
   - **Version pin:** `engine-pin` matches the fetch script
   - **Drive repository:** against an **in-memory fake gateway** (a `Map` of name → bytes with md5 and ids)
3. **SQL tests:** run `dbOps.ts` against the **vendored `sqlite3mc` `sqlite3.mjs`** in Node 24 (verified in WP0 — no `@sqlite.org/sqlite-wasm` devDependency needed).
   - Default `mod.default()` fails in Node 24 (`undici` rejects `fetch('file:///...')`), so load via a 5-line `instantiateWasm(imports, onSuccess)` hook backed by `fs.readFileSync('sqlite3.wasm')`.
   - Use `:memory:` for fast SQL logic tests, and `multipleciphers-unix` (Emscripten MEMFS via `capi.sqlite3mc_vfs_create('unix', 0)`) when testing ChaCha20 encryption / `SQLITE_NOTADB` (26) / `PRAGMA key = 'raw:<64 hex>'` in Node.
4. **Browser harness** (`e2e/harness`): a page (Vite dev server, outside the app's routes) that exposes `window.__eb` with:
   - `start/open/put/load/close`
   - `syncWith(fakeGateway)`
   - `exportPoolFile()`
   - `postMessageLog` (for the "no age secret in messages" check)

   It uses a fixed test age identity generated with `keygen()` and a fake gateway. **No Google login or Drive network access.**
5. **Playwright specs** (projects `chromium`, `firefox`; `webkit` is out of scope per owner, 2026-12-23):
   - Persistence across reloads
   - Wrong key
   - Encrypted at rest: no test strings in the exported pool file
   - Lock event terminates the worker
   - Second tab: `LOCKED_BY_OTHER_TAB`, then takeover
   - First download from fake legacy and monthly files
   - Typical sync call counts (1 list, 1 upload)
   - Interrupted move between months: the record is never missing
   - Writes during a sync stay dirty
   - Removal deletes OPFS data
6. **Manual device matrix** (§8.4), recorded in this document before release.

**Done when**
- [x] `npm run test`, `npm run test:coverage` (producing `app/coverage/coverage-summary.json` for `.github/workflows/unit-tests.yml`), and `npm run test:e2e` pass locally.
- [ ] Every acceptance criterion in §10 is covered by an automated test or a recorded manual check. *(Automated unit, SQL, and Chromium/Firefox E2E tests pass; real-device matrix §8.4 and live Google Drive checks §8.3 remain open before release.)*

**Notes (2026-12-23)**
- Installed `vitest@^5.1.2`, `@vitest/coverage-v8@^5.1.2`, and `@playwright/test@^1.66.1` with `--legacy-peer-deps`; added `test`, `test:watch`, `test:coverage`, `pretest:e2e`, and `test:e2e` scripts to `app/package.json` and ignored `coverage/`, `test-results/`, and `playwright-report/` in `app/.gitignore` and `app/eslint.config.js`.
- Added `app/vitest.config.ts` (Node environment, `@kanru/rage-wasm` alias to `dist/index.js`, `src/test/vitest.setup.ts` providing the `globalThis.module` shim required by `@kanru/rage-wasm` 0.3.2 under Node ESM, and coverage exclusions for `public/vendor/**`, `src/test/**`, `e2e/**`, `*.test.*`, `*.d.ts`).
- Split `app/tsconfig.test.json` out of `app/tsconfig.app.json` (and added `vitest.config.ts`/`playwright.config.ts` to `app/tsconfig.node.json` plus `app/scripts/fetch-sqlite3mc.d.mts`) so `tsc -b` checks app, config, test, and E2E code cleanly without leaking Node types into the app bundle.
- **25 Vitest suites / 81 tests pass** under both local time and `TZ=UTC`, including `dbOps.test.ts` against vendored `sqlite3mc` in Node 24 (`:memory:` and `multipleciphers-unix` ChaCha20 / `raw:<64 hex>` / `SQLITE_NOTADB` code 26). Coverage: **87.54% statements (89.71% lines, 90.03% functions, 79.70% branches)**, matching `.github/workflows/unit-tests.yml`'s `detect` script and `coverage/coverage-summary.json` schema. `npm ci --dry-run --legacy-peer-deps` verified clean.
- **16 Playwright E2E tests pass** (`chromium` 161 & `firefox` 162, 8 specs each) against `app/e2e/harness/`.
- **Two real browser bugs caught & fixed by Playwright:**
  1. `presence.ts`: `isLocalStoreSupported()` checked `'createSyncAccessHandle' in FileSystemFileHandle.prototype` on the main thread (Window scope), where the API is `[Exposed=DedicatedWorker]` — returning `false` on both real Chrome and Firefox and blocking enrollment. Removed the main-thread check; `db.worker.ts` still validates it inside the dedicated worker.
  2. `enrollment.ts`: `navigator.storage.persist()` opens a non-modal permission prompt in Firefox whose promise stays pending if unanswered, hanging enrollment indefinitely. Added a `persisted()` pre-check and a 2 s timeout fallback (`persisted: false` warning, non-blocking).

#### WP11 — Docs and release
**Steps**
1. **Agents.md:** add an "EmotionBook local store" subsection to §7, covering the storage layout, module boundaries, the vendoring command, and the "never send the age secret to the worker" rule. Add the new npm scripts. Optionally fix the `BrowserRouter` → `HashRouter` mismatch (§3.7).
2. **This document:** set the status to `Completed` once §10 passes, fill in the WP status table, and attach the spike and device-matrix results.
3. **Version:** bump `app/package.json` (minor).
4. **Optional:** add a line to `vault-directory-instructions.txt` explaining how to decrypt `emotionbook/YYYY-MM.age` with `age -d`, until the decrypt scripts support it (§11.4).

---

## 8. Testing Strategy

### 8.1 Unit tests (Vitest, Node)
- **Data core:** codec v1/v2, merge decisions, month keys (including DST and time-zone edge cases), record preparation and normalization.
- **Status:** reminder levels.
- **Drive:** the Drive storage client with mocked `fetch`; the Drive repository against a fake gateway.
- **SQL:** `dbOps` against vendored `sqlite3mc` in Node via `instantiateWasm` (§7.4 WP10 step 3).

### 8.2 Browser tests (Playwright harness)
- **Worker and storage:** worker lifecycle, OPFS persistence, encryption at rest, wrong key, tab ownership and takeover.
- **Sync:** first download, the sync algorithm against a fake gateway (call counts, ordering, interrupted moves, writes during a sync), removal.
- **Browsers:** Chromium and Firefox projects (Safari/WebKit out of scope).

### 8.3 Manual end-to-end (real Google account, test vault)
1. On a vault with legacy files only: set up the device, check counts, create, update across months, delete, then sync. Check Drive: monthly files are present, and legacy files are in trash after verification.
2. Turn off networking and write 20 records. Reload, lock and unlock: everything is still there and still unsynced. Turn the network back on, sync, and check Drive.
3. Logout with unsynced changes: try each button. After "Log out without syncing", log back in: the data is there and still unsynced.
4. Second account on the same device: completely separate store. "Remove old stores" doesn't list the other account's store.
5. Device not set up (another browser): Drive mode reads the monthly files. A record written there is merged on the set-up device's next sync.
6. Token older than 50 minutes: "Sync now" refreshes the token (silently, or through the existing reconnect dialog) and completes.

### 8.4 Device matrix (record results here before release)

Target matrix updated 2026-12-23: **Chrome & Firefox on Windows, Android, and macOS only** (iOS, Safari, and incognito/private windows are out of scope). Windows desktop rows below reflect the WP0 spike (`v2.8.0-wasm-simd128`, 5,475 rows, `hexkey` open timings; `raw:` saves ~30–49 ms on open).

| Browser / mode | Setup | Persist granted | Save p95 | Open (cold) | Reload persists | Lock/unlock | 2 tabs | Private window |
|---|---|---|---|---|---|---|---|---|
| Chrome desktop (Windows, 159) | Pass (spike) | `false` (localhost) | 8.1 ms (p50 7.1) | 124 ms | Pass (5,475) | pending WP5 | Pass | out of scope (works, ephemeral) |
| Edge desktop (Windows, 159) | Pass (spike) | `false` (localhost) | 39.3 ms (p50 6.8) | 128 ms | Pass (5,475) | pending WP5 | Pass | out of scope (works, ephemeral) |
| Firefox desktop (Windows, 149) | Pass (spike) | `true` | 18 ms (p50 14) | 221 ms | Pass (510, restart) | pending WP5 | Pass | out of scope (`SecurityError`) |
| Chrome desktop (macOS) | | | | | | | | out of scope |
| Firefox desktop (macOS) | | | | | | | | out of scope |
| Android Chrome tab | | | | | | | | out of scope |
| Android installed PWA | | | | | | | | n/a |
| Android Firefox | | | | | | | | out of scope |
| Safari macOS / iOS | out of scope | — | — | — | — | — | — | out of scope |

---

## 9. Rollout, Migration & Rollback
1. **Feature flag:** `EB_LOCAL_STORE_ENABLED` in `local/engine-pin.ts` (or a sibling `config.ts`), `true` for the pilot build.
   - **If set to `false`:** the setup card and Settings "Enable" are hidden.
   - **Devices already set up keep working** and can still sync and remove, so unsynced data is never stranded.
2. **Pilot order:**
   1. Owner's desktop Chrome (Windows / macOS).
   2. Android installed PWA (Chrome) & Android Firefox.
   3. Desktop Firefox (Windows / macOS).
3. **WP4 can ship first** on its own: the data-loss fix, monthly files and fewer Drive calls in Drive mode.
4. **Migration:** legacy `YYYY.age` files are converted by the first sync on a set-up device, verified, then trashed. Drive keeps trashed files for 30 days.
5. **Rolling back the app** to a version without FEAT-0018: older versions read only `YYYY.age`.
   - **Within 30 days of migration:** restore the legacy files from Drive trash. Changes made after the migration exist only in the monthly files.
   - **Alternatively:** "Export All" (JSON) from the new version, then import into the old one.
6. **No telemetry** (the app has no backend). Problems are diagnosed with the Settings card's Diagnostics expander and the browser console (codes and counts only).

---

## 10. Acceptance Criteria

**Device setup and first download**
- [ ] Setup is opt-in per device, available from EmotionBook and Settings, and refused or warned in unsupported and private contexts.
- [ ] The first download imports every legacy and monthly record; the counts match Drive; the unsynced count is 0 afterwards.
- [ ] An interrupted first download resumes; Cancel leaves no OPFS data behind.

**Local reads and writes**
- [ ] With a store set up, create, update, delete, import, export, year switch, list, calendar and summary make **zero Drive calls**.
- [ ] Local save p95 is ≤ 50 ms on desktop and ≤ 150 ms on mid-range mobile. EmotionBook renders ≤ 300 ms after the database is open (warm).
- [ ] Data survives reloads, lock/unlock, logout/login and a crashed tab.

**Sync**
- [ ] "Sync now" uploads dirty months and pulls changed remote files. A typical sync is ≤ 2 calls, ≤ 150 quota units, ≤ ~1 MB.
- [ ] Merge follows §5.8 (newer wins; deletion markers; legacy counts as 0; nothing deleted because it's missing).
- [ ] An interrupted sync never leaves a record missing from Drive. Re-running a sync is safe.
- [ ] Legacy files are trashed only after verification.
- [ ] Optional sync on open works and is off by default.

**Status and reminders**
- [ ] Last sync and unsynced status show in EmotionBook, the header (set-up devices only) and Settings.
- [ ] Reminder levels follow §5.10, including the user-configurable reminder days.

**Lock, logout and removal**
- [ ] Lock and logout terminate the worker. The encrypted database stays after logout.
- [ ] The logout dialog variants work, including "Sync and log out" failing.
- [ ] "Remove from this device" deletes `/sm/<pid>/` and clears the status record and preferences.

**Security**
- [ ] No record content, keys or decrypted JSON in OPFS (verified by a scan), IndexedDB, localStorage or logs.
- [ ] The age secret key is never posted to the worker. `dbKey` is transferred, zeroed after keying, and never stored.
- [ ] A wrong key or a store from another vault gives `WRONG_KEY`, with no writes.
- [ ] Drive files are plain JSON inside standard age (`age -d` works).

**Multiple tabs and accounts**
- [ ] A second tab gets the other-tab notice; takeover works in both directions.
- [ ] Each account and vault has an isolated store. "Remove old stores" only lists stores from the same account.

**Fallback (devices not set up)**
- [ ] Drive mode reads legacy and monthly files and writes monthly files.
- [ ] Update makes one upload per affected month; there are no wasted listings; the update data-loss window is gone.

**Quality**
- [~] `npm run lint` (0 FEAT-0018 errors; pre-existing errors remain in unrelated legacy files), `npm run build`, `npm run test` (27/27 files, 114/114 tests), and `npm run test:e2e` (16/16 Chromium + Firefox) pass.
- [ ] The device matrix (§8.4) is filled in *(deferred — desktop Windows spike recorded)*.
- [x] Agents.md is updated.

---

## 11. Dependencies & Considerations

### 11.1 Dependencies
- **Feature baseline:** FEAT-0014 (EmotionBook module).
- **New runtime asset:** SQLite3 Multiple Ciphers WASM `v2.8.0-wasm-simd128`, vendored and verified (WP1).
- **New devDependencies:** `fflate`, `vitest`, `@vitest/coverage-v8`, `@playwright/test`. (`@sqlite.org/sqlite-wasm` is not needed — WP0 verified the vendored `sqlite3.mjs` runs in Node 24 via `instantiateWasm`.)
- **No new runtime npm dependencies.**
- **Browser APIs:** OPFS, `FileSystemSyncAccessHandle` (dedicated worker), Web Locks, BroadcastChannel, WebCrypto HKDF, `navigator.storage.persist/estimate`.

### 11.2 Risks and mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Android Chrome stale OPFS file locks (`NoModificationAllowedError`) on rapid reload / background kill | Medium | Medium | Flush/close on `pagehide`; retry `installOpfsSAHPoolVfs` 2–3× with short backoff (WP5); `preserveOnInitFailure: true` prevents wipes. |
| Unsynced data lost to browser eviction or clearing ("Clear browsing data", low-disk eviction) | Medium | High | Reminders by default (D-10); "Sync and log out" as the default; `persist()` (install PWA on Android); data-cleared notice so the loss is visible. |
| Pool start-up failure wipes data | Low (with mitigation) | High | `preserveOnInitFailure: true` (D-18; fixed from typo `reserveOnInitFailure`); retry with `forceReinitIfPreviouslyFailed`. |
| Supply chain: tampered WASM | Low | High | Pinned version, SHA-256 checked against the release's `SHA256SUMS`, files verified after extraction, git-ignored, optional cosign signature check. |
| The rare case of edits on two devices at once (assumption A1 broken) | Low | Medium | Newer-wins per record and deletion markers; the losing edit is overwritten, which is acceptable for the pilot. |
| Old app versions don't see monthly files after migration | Low | Medium | Legacy files go to Drive trash (30-day recovery); rollback procedure in §9 (5). |
| Time-zone or DST edge cases move records between months | Low | Low | `month_key` fixed at write (D-22); unit tests. |
| The WASM download slows down EmotionBook's first open | Medium | Low | Loaded only for EmotionBook or a sync; browser HTTP cache; versioned path. |
| GitHub Pages serves `.mjs`/`.wasm` with the wrong MIME type | Low | Medium | Check on a live GitHub Pages preview branch before closing WP0. |
| Database open cost from `hexkey` key derivation on slow phones | Resolved | — | Switched to `PRAGMA key = 'raw:<64 hex>'` in WP0 (0.4–1.0 ms vs 30.5–41 ms desktop; zero KDF overhead). |

### 11.3 Open items to settle in WP0
- ~~Pin v2.7.1 or v2.8.0.~~ **Settled:** `v2.8.0-wasm-simd128` (D-05, §3.6).
- ~~`PRAGMA hexkey` vs `PRAGMA key='raw:…'` for ChaCha20, and the key-derivation cost at open.~~ **Settled:** `PRAGMA key = 'raw:<64 hex>'` (0.4–1.0 ms vs 30.5–41 ms desktop; §3.6).
- ~~Whether the vendored `sqlite3.mjs` runs in Node for the SQL unit tests, or the official npm build is used for that.~~ **Settled:** vendored `sqlite3.mjs` runs in Node 24 via a 5-line `instantiateWasm` hook (WP10).
- **Deferred (per owner, 2026-12-23):** real-device behaviour on Android (Chrome tab/PWA, Firefox) and macOS (Chrome, Firefox). *(iOS and Safari are out of scope; track results in §8.4 before release.)*
- **Deferred (per owner, 2026-12-23):** GitHub Pages live preview MIME types for `.mjs`/`.wasm` and `BASE_URL` resolution. *(Vite 8 build verified locally.)*

### 11.4 Future work (not in this pilot)
- **EmotionBook yearly stats and analytics** (separate spec): SQL over `record` and `record_emotion`.
- **Decrypt scripts:** support `emotionbook/*.age` in `decrypt-vault.sh` and `Decrypt-Vault.ps1` (§3.7).
- **Journal module:** adopt the same local-store foundation (Appendix A), reusing `devicePartition`, lifecycle events and the vendoring pipeline.
- **Offline unlock:** cache `vault_key.age` on the device, with an md5 freshness check when online.
- **Drive `changes` API** for multi-folder incremental pulls.
- **Content-Security-Policy:** a `<meta>` tag as defence-in-depth against script injection.

---

## 12. References

### 12.1 Internal
- [FEAT-0014 — EmotionBook Module](<./FEAT-0014-EmotionBook Module.md>)
- [app/Agents.md](../app/Agents.md)
- [app/src/modules/emotionbook/sync.ts](../app/src/modules/emotionbook/sync.ts), [useEmotionBook.ts](../app/src/modules/emotionbook/useEmotionBook.ts), [types.ts](../app/src/modules/emotionbook/types.ts), [index.tsx](../app/src/modules/emotionbook/index.tsx)
- [app/src/lib/storage.ts](../app/src/lib/storage.ts), [crypto.ts](../app/src/lib/crypto.ts), [vault.ts](../app/src/lib/vault.ts), [googleAuth.ts](../app/src/lib/googleAuth.ts), [stagedMedia.ts](../app/src/lib/stagedMedia.ts)
- [app/src/contexts/AppContext.tsx](../app/src/contexts/AppContext.tsx), [components/ProtectedLayout.tsx](../app/src/components/ProtectedLayout.tsx), [components/SessionManager.tsx](../app/src/components/SessionManager.tsx)
- [app/src/workers/exportPdf.worker.ts](../app/src/workers/exportPdf.worker.ts), [lib/export/exportTypes.ts](../app/src/lib/export/exportTypes.ts) (worker messaging pattern)
- [app/vite.config.ts](../app/vite.config.ts), [.github/workflows/deploy.yml](../.github/workflows/deploy.yml)

### 12.2 External
- **SQLite WASM:**
  - [Persistence and `opfs-sahpool` (options, concurrency)](https://sqlite.org/wasm/doc/trunk/persistence.md)
- **SQLite3 Multiple Ciphers:**
  - [Project site](https://utelle.github.io/SQLite3MultipleCiphers/)
  - [SQL pragmas](https://utelle.github.io/SQLite3MultipleCiphers/docs/configuration/config_sql_pragmas/)
  - [C API](https://utelle.github.io/SQLite3MultipleCiphers/docs/configuration/config_capi/)
  - [Installation and WASM](https://utelle.github.io/SQLite3MultipleCiphers/docs/installation/install_overview/)
  - [Release v2.8.0](https://github.com/utelle/SQLite3MultipleCiphers/releases/tag/v2.8.0) (pinned), [Release v2.7.1](https://github.com/utelle/SQLite3MultipleCiphers/releases/tag/v2.7.1) (evaluated in WP0)
  - [Reference implementation (third-party design doc, 2026-10)](https://github.com/mmornati/ai-nutrition-coach/blob/main/docs/adr/0005-web-encrypted-store.md)
- **Alternatives considered:**
  - [wa-sqlite VFS overview](https://github.com/rhashimoto/wa-sqlite/blob/master/src/examples/README.md)
  - [PowerSync wa-sqlite fork](https://github.com/powersync-ja/wa-sqlite)
  - [SQLCipher Community Edition](https://www.zetetic.net/sqlcipher/community/)
  - [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker)
  - [Document-Isolation-Policy](https://developer.chrome.com/blog/document-isolation-policy)
- **Browser support (MDN BCD):**
  - [FileSystemFileHandle / sync access handles](https://github.com/mdn/browser-compat-data/blob/main/api/FileSystemFileHandle.json)
  - [SyncManager](https://github.com/mdn/browser-compat-data/blob/main/api/SyncManager.json)
  - [StorageManager](https://github.com/mdn/browser-compat-data/blob/main/api/StorageManager.json)
- **Browser storage:**
  - [MDN OPFS](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)
  - [MDN storage quotas and eviction](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)
  - [MDN Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)
  - [WebKit tracking prevention (7-day rule)](https://webkit.org/tracking-prevention/)
  - [WebKit OPFS](https://webkit.org/blog/12257/the-file-system-access-api-with-origin-private-file-system/)
  - [Firefox private-browsing OPFS bug](https://bugzilla.mozilla.org/show_bug.cgi?id=1975760)
  - [Chrome Periodic Background Sync](https://developer.chrome.com/docs/capabilities/periodic-background-sync)
- **Google identity:**
  - [Token model](https://developers.google.com/identity/oauth2/web/guides/use-token-model)
  - [Token response](https://developers.google.com/identity/oauth2/web/reference/js-reference#TokenResponse)
  - [COOP guidance](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)
- **Google Drive:**
  - [Quotas](https://developers.google.com/workspace/drive/api/guides/quotas)
  - [Usage tiers](https://developers.google.com/workspace/guides/quota-usage-tiers)
  - [files.list](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list)
  - [files.update](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update)
  - [File resource](https://developers.google.com/workspace/drive/api/reference/rest/v3/files)
  - [Uploads](https://developers.google.com/workspace/drive/api/guides/manage-uploads)
  - [changes.list](https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/list)
  - [Batch limits](https://developers.google.com/workspace/drive/api/guides/performance#batch-requests)

---

## Appendix A — Wider evaluation (outside pilot scope)
The original evaluation covered the whole app. The journal outcomes are recorded here so they aren't lost.

**Journal Drive costs today** (warm path cache; 2026 quota units)

| Operation | Calls | Quota units | Notes |
|---|---|---|---|
| Save entry (no images) | 3–4 | 200–300 | Uploads the entry plus the **entire `manifest.age`**, which grows with the number of entries |
| Each attached image | +2 | +150 | Plus one media-folder listing per save |
| Launch → unlock → first screen | ~11 | ~1,500 | Root listing; `vault_key.age` and `vault_pub.txt` path lookups and downloads; `.vault-utils-version` check; manifest |
| PDF export | 2 per file | 300 per file | The worker looks up and downloads every entry and image |

**Recommendations, not adopted in this pilot:**
- **Cache file IDs** from listings (done generically in WP2; benefits the journal too).
- **Cache the version check:** remember `ensureInstructionsFile`'s version check per account.
- **Keep an encrypted copy of Drive files on the device** (byte for byte), plus an upload queue encrypted to the vault public key, which could upload even while locked.
- **Upload continuously** for the journal (wait 2–5 s after a change; also on hide, lock and logout) rather than deferring.
- **Use the `changes` API** for incremental pulls.
- **Encrypt staged images** when added (today [stagedMedia.ts](../app/src/lib/stagedMedia.ts#L55) keeps them unencrypted until lock or logout).
- **Optional offline unlock** by caching `vault_key.age` (re-check its md5 against Drive when online; after a password change on another device, a stale cache accepts the old password until refreshed).
- **Content-Security-Policy** through a `<meta>` tag.

**Points from the original idea and how they were resolved:**
- **Weekly or monthly push:** resolved as manual sync with reminders (D-09, D-10). Deferring uploads by weeks is unsafe because of browser eviction (P-8) and device loss.
- **Service-worker sync:** not feasible (P-9, P-10).
- **IndexedDB vs SQLite:** IndexedDB would be enough for speed alone; SQLite was chosen for analytics (D-02).

---

## Appendix B — Measurement method
- **Crypto benchmark (§3.1):**
  - Node 24.22 with `@kanru/rage-wasm` 0.3.2, installed in a scratch directory outside the repo (a `globalThis.module` shim is needed for wasm-bindgen under Node ESM).
  - Synthetic `ThoughtRecord`s of about 1 KB; median of 5–20 runs; container CPU.
- **Sizes (§3.3):**
  - Records built to the real shape (emotion IDs from `emotions.json`, average 8.6 characters, maximum 23), stringified with `JSON.stringify`, measured in UTF-8 bytes.
  - Gzip ratio measured with zlib level 6 on unique prose: 5.9× (inflated by a repetitive corpus); estimated about 4× (3–6×) for personal writing.
- **Drive costs (§3.2, Appendix A):** counted by reading the code paths (`GoogleDriveStorage` path lookup, `EmotionBookSyncAdapter`, `useEmotionBook`, `SyncEngine`), assuming warm caches, and priced with the 2026 quota table.
- **SQLite3MC artifact (§3.6):** release assets listed with `gh api`; the zip downloaded, its SHA-256 compared with `SHA256SUMS`, its contents listed, and the JS searched for the API names; then deleted.
- **Platform facts (§3.5):** checked against the cited sources on 2026-12-22.

