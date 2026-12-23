import type { Sqlite3Db } from './sqlite3mc';

export const MIGRATIONS: readonly string[] = [
  `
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
  `,
];

export const CURRENT_SCHEMA_VERSION = MIGRATIONS.length;

export function migrate(db: Sqlite3Db): number {
  const currentVersion = Number(db.selectValue('PRAGMA user_version') ?? 0);
  if (currentVersion >= MIGRATIONS.length) {
    return currentVersion;
  }

  db.transaction('IMMEDIATE', () => {
    for (let version = currentVersion; version < MIGRATIONS.length; version++) {
      db.exec(MIGRATIONS[version]);
    }
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
  });

  return MIGRATIONS.length;
}
