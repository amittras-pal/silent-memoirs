function e(e,t){return e===null?`insert`:e.updatedAt<t?`replace`:`keep`}function t(e,t){return e===null?`insert-stub`:e.updatedAt<t?`apply`:`keep`}function n(e){if(Number.isNaN(e.getTime()))throw RangeError(`Invalid date`);return`${String(e.getFullYear()).padStart(4,`0`)}-${String(e.getMonth()+1).padStart(2,`0`)}`}function r(e){return Number.parseInt(e.slice(0,4),10)}function i(e){return Math.trunc(e)}function a(e,t){let n=e.selectValue(`SELECT value FROM kv WHERE key = ?`,[t]);return typeof n==`string`?n:null}function o(e,t,n){e.exec(`INSERT INTO kv (key, value)
     VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,{bind:[t,n]})}function s(e){let t=a(e,`next_seq`);if(!t)return 1;let n=Number.parseInt(t,10);return Number.isFinite(n)&&n>=1?n:1}function c(e){let t=s(e);return o(e,`next_seq`,String(t+1)),t}function l(e,t,n,r,a,o){e.exec(`INSERT INTO month_dirty (month_key, reason, priority, since, dirty_seq)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(month_key) DO UPDATE SET
       reason = CASE
         WHEN month_dirty.reason = 'local' OR excluded.reason = 'local' THEN 'local'
         ELSE 'migration'
       END,
       priority = MIN(month_dirty.priority, excluded.priority),
       since = CASE
         WHEN month_dirty.reason = 'migration' AND excluded.reason = 'local' THEN excluded.since
         WHEN month_dirty.reason = 'local' AND excluded.reason = 'migration' THEN month_dirty.since
         ELSE MIN(month_dirty.since, excluded.since)
       END,
       dirty_seq = MAX(month_dirty.dirty_seq, excluded.dirty_seq)`,{bind:[t,n,i(r),i(a),i(o)]})}function u(e,t,n){e.exec(`DELETE FROM record_emotion WHERE record_id = ?`,{bind:[t]});for(let r of n)e.exec(`INSERT INTO record_emotion
         (record_id, position, core, secondary, tertiary, emotion_id, intensity)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,{bind:[t,i(r.position),r.core,r.secondary,r.tertiary,r.emotionId,Math.round(r.intensity)]})}function d(e,t,n,r,a,o){e.exec(`INSERT INTO record
       (id, occurred_at, month_key, year, situation, thoughts, avg_intensity, payload, updated_at, deleted_at, change_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(id) DO UPDATE SET
       occurred_at = excluded.occurred_at,
       month_key = excluded.month_key,
       year = excluded.year,
       situation = excluded.situation,
       thoughts = excluded.thoughts,
       avg_intensity = excluded.avg_intensity,
       payload = excluded.payload,
       updated_at = excluded.updated_at,
       deleted_at = NULL,
       change_seq = excluded.change_seq`,{bind:[t.id,i(t.occurredAt),n,i(r),t.situation,t.thoughts,Math.round(t.avgIntensity),t.payload,i(a),i(o)]}),u(e,t.id,t.emotions)}function f(e){return e.selectValues(`SELECT DISTINCT year FROM record WHERE deleted_at IS NULL ORDER BY year DESC`).map(e=>Number(e))}function p(e,t){return e.selectObjects(`SELECT payload, updated_at AS updatedAt
     FROM record
     WHERE year = ? AND deleted_at IS NULL
     ORDER BY occurred_at DESC, id ASC`,[i(t)])}function m(e){return e.selectObjects(`SELECT payload, updated_at AS updatedAt
     FROM record
     WHERE deleted_at IS NULL
     ORDER BY occurred_at DESC, id ASC`)}function h(e,t,n=Date.now()){let r=e.selectObject(`SELECT month_key AS monthKey, updated_at AS updatedAt FROM record WHERE id = ?`,[t.id]),a=r?Math.max(i(t.updatedAt),i(r.updatedAt)+1):i(t.updatedAt),o=c(e);return d(e,t,t.monthKey,t.year,a,o),l(e,t.monthKey,`local`,0,n,o),r&&r.monthKey!==t.monthKey&&l(e,r.monthKey,`local`,1,n,o),{changeSeq:o}}function g(e,t,n,r=Date.now()){let a=e.selectObject(`SELECT month_key AS monthKey,
            updated_at AS updatedAt,
            deleted_at AS deletedAt,
            change_seq AS changeSeq
     FROM record
     WHERE id = ?`,[t]);if(!a)return{changeSeq:0,deleted:!1};if(a.deletedAt!==null)return{changeSeq:a.changeSeq,deleted:!1};let o=c(e),s=Math.max(i(n),i(a.updatedAt)+1);return e.exec(`UPDATE record
     SET situation = '',
         thoughts = '',
         avg_intensity = 0,
         payload = '{}',
         updated_at = ?,
         deleted_at = ?,
         change_seq = ?
     WHERE id = ?`,{bind:[s,s,o,t]}),e.exec(`DELETE FROM record_emotion WHERE record_id = ?`,{bind:[t]}),l(e,a.monthKey,`local`,0,r,o),{changeSeq:o,deleted:!0}}function _(e,t,n=Date.now()){let r=0,i=0,a=null,o=new Set;for(let n of t){if(e.selectValue(`SELECT 1 FROM record WHERE id = ?`,[n.id])!==void 0){i++;continue}a===null&&(a=c(e)),d(e,n,n.monthKey,n.year,n.updatedAt,a),o.add(n.monthKey),r++}if(a!==null)for(let t of o)l(e,t,`local`,0,n,a);return{imported:r,skipped:i}}function v(a,o,s,c,u=Date.now()){let f=0,p=0,m=0,h=0,g=0,_=0,v=new Set;for(let t of s){let n=a.selectObject(`SELECT updated_at AS updatedAt, deleted_at AS deletedAt FROM record WHERE id = ?`,[t.id]),s=e(n?{updatedAt:n.updatedAt,deletedAt:n.deletedAt}:null,t.updatedAt);if(s===`keep`){m++;continue}let c=o.kind===`month`?o.partitionKey:t.monthKey;d(a,t,c,r(c),o.kind===`legacy-year`&&t.updatedAt===0?Math.min(i(t.occurredAt),i(u)):i(t.updatedAt),0),s===`insert`?(f++,o.kind===`legacy-year`&&v.add(c)):(p++,_++)}for(let e of c){let s=a.selectObject(`SELECT updated_at AS updatedAt, deleted_at AS deletedAt FROM record WHERE id = ?`,[e.id]),c=t(s?{updatedAt:s.updatedAt,deletedAt:s.deletedAt}:null,e.deletedAt);if(c===`keep`){m++;continue}let l=i(e.deletedAt);if(c===`insert-stub`){let t=o.kind===`month`?o.partitionKey:n(new Date(l)),s=r(t);a.exec(`INSERT INTO record
           (id, occurred_at, month_key, year, situation, thoughts, avg_intensity, payload, updated_at, deleted_at, change_seq)
         VALUES (?, ?, ?, ?, '', '', 0, '{}', ?, ?, 0)`,{bind:[e.id,l,t,i(s),l,l]})}else{if(o.kind===`month`){let t=r(o.partitionKey);a.exec(`UPDATE record
           SET month_key = ?,
               year = ?,
               situation = '',
               thoughts = '',
               avg_intensity = 0,
               payload = '{}',
               updated_at = ?,
               deleted_at = ?,
               change_seq = 0
           WHERE id = ?`,{bind:[o.partitionKey,i(t),l,l,e.id]})}else a.exec(`UPDATE record
           SET situation = '',
               thoughts = '',
               avg_intensity = 0,
               payload = '{}',
               updated_at = ?,
               deleted_at = ?,
               change_seq = 0
           WHERE id = ?`,{bind:[l,l,e.id]});a.exec(`DELETE FROM record_emotion WHERE record_id = ?`,{bind:[e.id]}),g++,_++}h++}for(let e of v)l(a,e,`migration`,0,u,0);return o.kind===`month`&&_>0&&m===0&&!v.has(o.partitionKey)&&Number(a.selectValue(`SELECT count(*) FROM record WHERE month_key = ? AND change_seq > 0`,[o.partitionKey])??0)===0&&a.exec(`DELETE FROM month_dirty WHERE month_key = ? AND reason = 'local'`,{bind:[o.partitionKey]}),a.exec(`INSERT INTO drive_file (name, kind, partition_key, file_id, md5, synced_seq, state)
     VALUES (?, ?, ?, ?, ?, 0, 'active')
     ON CONFLICT(name) DO UPDATE SET
       kind = excluded.kind,
       partition_key = excluded.partition_key,
       file_id = excluded.file_id,
       md5 = excluded.md5,
       state = 'active'`,{bind:[o.name,o.kind,o.partitionKey,o.id,o.md5]}),{inserted:f,replaced:p,kept:m,tombstoned:h,tombstonesApplied:g}}function y(e){return e.selectObjects(`SELECT name,
            kind,
            partition_key AS partitionKey,
            file_id AS fileId,
            md5,
            synced_seq AS syncedSeq,
            state
     FROM drive_file
     ORDER BY name ASC`)}function ee(e){return e.selectObjects(`SELECT month_key AS monthKey,
            reason,
            priority,
            since,
            dirty_seq AS dirtySeq
     FROM month_dirty
     ORDER BY priority ASC, month_key ASC`)}function te(e,t,n){return{snapshotSeq:s(e)-1,fileId:e.selectValue(`SELECT file_id FROM drive_file WHERE name = ?`,[`${t}.age`])??null,records:e.selectObjects(`SELECT payload, updated_at AS updatedAt
     FROM record
     WHERE month_key = ? AND deleted_at IS NULL
     ORDER BY occurred_at DESC, id ASC`,[t]),tombstones:e.selectObjects(`SELECT id, deleted_at AS deletedAt
     FROM record
     WHERE month_key = ? AND deleted_at IS NOT NULL AND deleted_at >= ?
     ORDER BY deleted_at DESC, id ASC`,[t,i(n)])}}function ne(e,t,n,r,a){let o=i(a);e.exec(`INSERT INTO drive_file (name, kind, partition_key, file_id, md5, synced_seq, state)
     VALUES (?, 'month', ?, ?, ?, ?, 'active')
     ON CONFLICT(name) DO UPDATE SET
       kind = 'month',
       partition_key = excluded.partition_key,
       file_id = excluded.file_id,
       md5 = excluded.md5,
       synced_seq = MAX(drive_file.synced_seq, excluded.synced_seq),
       state = 'active'`,{bind:[`${t}.age`,t,n,r,o]}),b(e,t,o)}function b(e,t,n){e.exec(`DELETE FROM month_dirty WHERE month_key = ? AND dirty_seq <= ?`,{bind:[t,i(n)]})}function x(e,t){e.exec(`DELETE FROM drive_file WHERE name = ?`,{bind:[t]})}function S(e,t){e.exec(`UPDATE drive_file SET state = 'trashed' WHERE name = ? AND kind = 'legacy-year'`,{bind:[t]})}function re(e,t){if(t.length===0)return[];let n=new Set;for(let r=0;r<t.length;r+=500){let i=t.slice(r,r+500),a=i.map(()=>`?`).join(`, `),o=e.selectValues(`SELECT DISTINCT month_key FROM record WHERE id IN (${a})`,i);for(let e of o)typeof e==`string`&&e&&n.add(e)}return Array.from(n).sort((e,t)=>e.localeCompare(t))}function C(e){let t=Number(e.selectValue(`SELECT count(*)
       FROM record r
       LEFT JOIN drive_file f ON f.name = r.month_key || '.age'
       WHERE r.change_seq > coalesce(f.synced_seq, 0)`)??0),n=e.selectValue(`SELECT min(since) FROM month_dirty WHERE reason = 'local'`),r=typeof n==`number`&&Number.isFinite(n)?n:null,i=a(e,`last_sync_at`),o=null;if(i){let e=Number(i);Number.isFinite(e)&&e>=0&&(o=e)}let s=a(e,`last_sync_error`)||null,c=a(e,`bootstrap_state`)===`complete`?`complete`:`pending`;return{unsyncedCount:t,unsyncedSince:r,lastSyncAt:o,lastError:s,bootstrapState:c}}const w=`meta.json`,T=/^[a-zA-Z0-9_-]+$/;function E(e){return T.test(e)}function D(e){return e instanceof DOMException&&e.name===`NotFoundError`}function O(e){let t=``;for(let n=0;n<e.length;n++)t+=String.fromCharCode(e[n]);return btoa(t).replace(/\+/g,`-`).replace(/\//g,`_`).replace(/=+$/,``)}function k(e){let t=e.replace(/-/g,`+`).replace(/_/g,`/`),n=(4-t.length%4)%4,r=atob(t+`=`.repeat(n)),i=new Uint8Array(r.length);for(let e=0;e<r.length;e++)i[e]=r.charCodeAt(e);return i}function ie(e){try{let t=JSON.parse(e);if(!t||typeof t!=`object`)return null;let n=t;return n.v!==1||typeof n.salt!=`string`||!n.salt||typeof n.accountHash!=`string`||!n.accountHash||typeof n.createdAt!=`string`||!n.createdAt||typeof n.appVersion!=`string`||!n.appVersion||k(n.salt).byteLength!==32?null:{v:1,salt:n.salt,accountHash:n.accountHash,createdAt:n.createdAt,appVersion:n.appVersion}}catch{return null}}const A=[`
  CREATE TABLE record (
    id            TEXT PRIMARY KEY,
    occurred_at   INTEGER NOT NULL,
    month_key     TEXT NOT NULL,
    year          INTEGER NOT NULL,
    situation     TEXT NOT NULL DEFAULT '',
    thoughts      TEXT NOT NULL DEFAULT '',
    avg_intensity INTEGER NOT NULL DEFAULT 0,
    payload       TEXT NOT NULL,
    updated_at    INTEGER NOT NULL,
    deleted_at    INTEGER,
    change_seq    INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX record_live_time ON record(occurred_at DESC) WHERE deleted_at IS NULL;
  CREATE INDEX record_live_year ON record(year, occurred_at DESC) WHERE deleted_at IS NULL;
  CREATE INDEX record_month     ON record(month_key);

  CREATE TABLE record_emotion (
    record_id  TEXT NOT NULL REFERENCES record(id) ON DELETE CASCADE,
    position   INTEGER NOT NULL,
    core       TEXT,
    secondary  TEXT,
    tertiary   TEXT,
    emotion_id TEXT NOT NULL,
    intensity  INTEGER NOT NULL,
    PRIMARY KEY (record_id, position)
  ) STRICT;
  CREATE INDEX record_emotion_emotion ON record_emotion(emotion_id);

  CREATE TABLE drive_file (
    name          TEXT PRIMARY KEY,
    kind          TEXT NOT NULL CHECK (kind IN ('month', 'legacy-year')),
    partition_key TEXT NOT NULL,
    file_id       TEXT,
    md5           TEXT,
    synced_seq    INTEGER NOT NULL DEFAULT 0,
    state         TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'trashed'))
  ) STRICT;

  CREATE TABLE month_dirty (
    month_key TEXT PRIMARY KEY,
    reason    TEXT NOT NULL CHECK (reason IN ('local', 'migration')),
    priority  INTEGER NOT NULL,
    since     INTEGER NOT NULL,
    dirty_seq INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE kv (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;
  `];A.length;function j(e){let t=Number(e.selectValue(`PRAGMA user_version`)??0);return t>=A.length?t:(e.transaction(`IMMEDIATE`,()=>{for(let n=t;n<A.length;n++)e.exec(A[n]);e.exec(`PRAGMA user_version = ${A.length}`)}),A.length)}const M=[200,350,500];var N=class extends Error{code;constructor(e,t){super(t),this.name=`WorkerDbError`,this.code=e}};let P=null,F=null,I=null,L=null,R=null,z=null,B=Promise.resolve();function V(e,t){let n=self;t&&t.length>0?n.postMessage(e,{transfer:t}):n.postMessage(e)}function H(e){return Array.from(e,e=>e.toString(16).padStart(2,`0`)).join(``)}function U(e){return new Promise(t=>setTimeout(t,e))}function W(e){return typeof e!=`object`||!e?null:`name`in e&&typeof e.name==`string`?e.name:null}function G(e){return e instanceof Error?e.message:typeof e==`string`?e:``}function K(e){return typeof e!=`object`||!e?null:`resultCode`in e&&typeof e.resultCode==`number`?e.resultCode:null}function q(e,t){return W(e)===t||typeof e==`object`&&e&&`cause`in e&&W(e.cause)===t?!0:G(e).includes(t)}function J(e){let t=K(e);return t!==null&&(t&255)==13?!0:q(e,`QuotaExceededError`)}function ae(e){return q(e,`NoModificationAllowedError`)}function oe(e){if(e instanceof N)return{code:e.code,message:e.message};let t=K(e);if(t!==null){let e=t&255;return e===26?{code:`WRONG_KEY`,message:`Database key does not match this store.`}:e===13?{code:`QUOTA`,message:`Device storage is full.`}:{code:`INTERNAL`,message:`Database operation failed (code ${e}).`}}return J(e)?{code:`QUOTA`,message:`Device storage is full.`}:{code:`INTERNAL`,message:`Database operation failed.`}}function se(){if(!(typeof navigator<`u`&&typeof navigator.storage?.getDirectory==`function`&&typeof FileSystemFileHandle<`u`&&`createSyncAccessHandle`in FileSystemFileHandle.prototype&&typeof navigator.locks?.request==`function`))throw new N(`UNSUPPORTED`,`This browser does not support encrypted local storage.`)}async function Y(e){return new Promise((t,n)=>{let r=!1;navigator.locks.request(e,{ifAvailable:!0},e=>{if(!e){r=!0,t(null);return}return new Promise(e=>{r=!0,t(()=>e())})}).catch(e=>{r||n(e)})})}function X(){let e=z;z=null,e&&e()}function Z(){let e=R;if(R=null,e?.isOpen())try{e.close()}catch{}}function Q(){let e=L;if(e)try{e.pauseVfs()}catch{}}async function ce(e,t,n){let r={name:t,directory:`/sm/${n}/eb`,initialCapacity:6,preserveOnInitFailure:!0,forceReinitIfPreviouslyFailed:!0};for(let t=0;t<=M.length;t++)try{return await e.installOpfsSAHPoolVfs(r)}catch(e){if(J(e))throw new N(`QUOTA`,`Device storage is full.`);if(ae(e)&&t<M.length){await U(M[t]);continue}throw new N(`VFS_INIT_FAILED`,`Local storage pool failed to initialize.`)}throw new N(`VFS_INIT_FAILED`,`Local storage pool failed to initialize.`)}async function le(e,t,n){let r=await(await(await navigator.storage.getDirectory()).getDirectoryHandle(`sm`,{create:!0})).getDirectoryHandle(e,{create:!0});try{let e=await(await r.getFileHandle(w,{create:!1})).createSyncAccessHandle();try{let t=e.getSize(),n=new Uint8Array(t),r=0;for(;r<t;){let t=e.read(n.subarray(r),{at:r});if(t<=0)break;r+=t}let i=ie(new TextDecoder().decode(n.subarray(0,r)));if(!i)throw new N(`STORE_CORRUPT`,`Store metadata file is corrupted and cannot be read.`);return{salt:k(i.salt),created:!1}}finally{e.close()}}catch(e){if(!D(e))throw e}let i=crypto.getRandomValues(new Uint8Array(32)),a={v:1,salt:O(i),accountHash:t,createdAt:new Date().toISOString(),appVersion:n},o=new TextEncoder().encode(JSON.stringify(a)),s=await(await r.getFileHandle(w,{create:!0})).createSyncAccessHandle();try{s.truncate(0);let e=0;for(;e<o.byteLength;){let t=s.write(o.subarray(e),{at:e});if(t<=0)throw new N(`INTERNAL`,`Failed to write store metadata.`);e+=t}s.flush()}finally{s.close()}return{salt:i,created:!0}}function $(){if(!R||!R.isOpen())throw new N(`NOT_OPEN`,`Database is not open.`);return R}async function ue(e,t,n){if(se(),!E(e))throw new N(`INTERNAL`,`Invalid store partition identifier.`);if(z!==null)throw new N(`INTERNAL`,`Database worker is already started.`);let r=await Y(`sm-eb-db-${e}`);if(!r)throw new N(`LOCKED_BY_OTHER_TAB`,`EmotionBook is open in another tab.`);z=r;try{let r=await(await import(`/silent-memoirs/vendor/sqlite3mc/2.8.0/sqlite3.mjs`)).default();I=r;let i=`sm-eb-${e}`;if(L=await ce(r,i,e),r.capi.sqlite3mc_vfs_create(i,0)!==r.capi.SQLITE_OK)throw new N(`CIPHER_MISSING`,`Encrypted SQLite VFS is unavailable.`);let a=await le(e,t,n);return P=e,F=`multipleciphers-${i}`,a}catch(e){throw Q(),L=null,P=null,F=null,X(),e}}function de(e){let t=new Uint8Array(e),n=null;try{if(!I||!F)throw new N(`NOT_OPEN`,`Database worker has not been started.`);if(R?.isOpen())throw new N(`INTERNAL`,`Database is already open.`);if(t.byteLength!==32)throw new N(`INTERNAL`,`Invalid database key length.`);let e=H(t);n=new I.oo1.DB({filename:`/emotionbook.db`,vfs:F,flags:`c`});try{n.exec(`PRAGMA cipher = 'chacha20'`),n.exec(`PRAGMA key = 'raw:${e}'`)}catch(e){throw G(e).toLowerCase().includes(`encryption is not supported`)?new N(`CIPHER_MISSING`,`Encrypted SQLite VFS is unavailable.`):e}finally{t.fill(0)}try{n.selectValue(`SELECT count(*) FROM sqlite_master`)}catch(e){let t=K(e);throw t!==null&&(t&255)==26?new N(`WRONG_KEY`,`Database key does not match this store.`):e}n.exec(`PRAGMA foreign_keys = ON`);let r=j(n);return R=n,n=null,{schemaVersion:r}}finally{if(t.fill(0),n?.isOpen())try{n.close()}catch{}}}function fe(){Z(),Q(),L=null,P=null,F=null,X()}async function pe(){let e=P,t=null,n=!1;try{if(Z(),L)try{await L.removeVfs()}catch(e){n=!0,t=e,Q()}finally{L=null}if(e)try{await(await(await navigator.storage.getDirectory()).getDirectoryHandle(`sm`,{create:!1})).removeEntry(e,{recursive:!0})}catch(e){!D(e)&&!n&&(n=!0,t=e)}if(n)throw t}finally{P=null,F=null,X()}}async function me(e){switch(e.kind){case`start`:{let t=await ue(e.pid,e.accountHash,e.appVersion),n=t.salt.slice();return{result:{salt:n,created:t.created},transfer:[n.buffer]}}case`open`:return{result:de(e.key)};case`listYears`:{let e=$();return{result:e.transaction(()=>f(e))}}case`loadYear`:{let t=$();return{result:t.transaction(()=>p(t,e.year))}}case`loadAll`:{let e=$();return{result:e.transaction(()=>m(e))}}case`putRecord`:{let t=$();return{result:t.transaction(`IMMEDIATE`,()=>h(t,e.row,e.now))}}case`deleteRecord`:{let t=$();return{result:t.transaction(`IMMEDIATE`,()=>g(t,e.id,e.deletedAt,e.now))}}case`importRows`:{let t=$();return{result:t.transaction(`IMMEDIATE`,()=>_(t,e.rows,e.now))}}case`mergeRemote`:{let t=$();return{result:t.transaction(`IMMEDIATE`,()=>v(t,e.file,e.rows,e.tombstones,e.now))}}case`getDriveFiles`:{let e=$();return{result:e.transaction(()=>y(e))}}case`getDirtyMonths`:{let e=$();return{result:e.transaction(()=>ee(e))}}case`exportMonth`:{let t=$();return{result:t.transaction(()=>te(t,e.month,e.tombstoneCutoff))}}case`markMonthSynced`:{let t=$();return t.transaction(`IMMEDIATE`,()=>ne(t,e.month,e.fileId,e.md5,e.snapshotSeq)),{result:void 0}}case`clearDirty`:{let t=$();return t.transaction(`IMMEDIATE`,()=>b(t,e.month,e.snapshotSeq)),{result:void 0}}case`forgetDriveFile`:{let t=$();return t.transaction(`IMMEDIATE`,()=>x(t,e.name)),{result:void 0}}case`markLegacyTrashed`:{let t=$();return t.transaction(`IMMEDIATE`,()=>S(t,e.name)),{result:void 0}}case`getRecordMonths`:{let t=$();return{result:t.transaction(()=>re(t,e.ids))}}case`getSyncSummary`:{let e=$();return{result:e.transaction(()=>C(e))}}case`setKv`:{let t=$();return t.transaction(`IMMEDIATE`,()=>o(t,e.key,e.value)),{result:void 0}}case`close`:return fe(),{result:void 0};case`wipe`:return await pe(),{result:void 0}}}self.onmessage=e=>{let{id:t,request:n}=e.data;B=B.then(async()=>{try{let{result:e,transfer:r}=await me(n);V({id:t,ok:!0,result:e},r)}catch(e){V({id:t,ok:!1,error:oe(e)})}})};