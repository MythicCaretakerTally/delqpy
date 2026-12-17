import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 1;

const SCHEMA_V1 = `
  CREATE TABLE reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    epoch TEXT NOT NULL,
    seq INTEGER NOT NULL,
    source TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    report_time TEXT NOT NULL,
    received_at TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    body TEXT NOT NULL,
    stored_at TEXT NOT NULL,
    UNIQUE (epoch, seq)
  );
  CREATE INDEX reports_source_id ON reports (source, id);
`;

function migrate(db: DatabaseSync): void {
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (version > SCHEMA_VERSION) {
    throw new Error(`database schema version ${version} is newer than this nexus understands (${SCHEMA_VERSION})`);
  }
  if (version < 1) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(SCHEMA_V1);
      db.exec("PRAGMA user_version = 1");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

// Opens (and if needed creates) the database. Throws an Error with a printable message if it cannot be used.
export function openDatabase(file: string): DatabaseSync {
  let db: DatabaseSync | undefined;
  try {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA busy_timeout = 5000");
    const { quick_check: result } = db.prepare("PRAGMA quick_check").get() as { quick_check: string };
    if (result !== "ok") throw new Error(`integrity check failed: ${result}`);
    migrate(db);
    return db;
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Already unusable.
    }
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(`${error instanceof Error ? error.message : "unknown error"}${code ? ` (${code})` : ""}`);
  }
}
