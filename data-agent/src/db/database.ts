// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_SCHEMA_VERSION } from "../config.ts";

// Upgrades, keyed by the version they start from. data-agent-db/schema.sql is the one schema and always describes the newest version:
// a database that went through these steps must end up with the same tables and columns as a new one.
const MIGRATIONS: Record<number, string> = {
  1: `ALTER TABLE stocks ADD COLUMN coinbase_supported INTEGER CHECK (coinbase_supported = 1);
CREATE TABLE unsupported_symbols (
  symbol     TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  reason     TEXT NOT NULL
) STRICT;`,
  2: `ALTER TABLE stocks ADD COLUMN associated_world_events TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(associated_world_events) AND json_type(associated_world_events) = 'array' AND json_array_length(associated_world_events) <= 6);
CREATE TABLE world (
  run_id         TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  as_of          TEXT NOT NULL,
  coverage       TEXT NOT NULL CHECK (json_valid(coverage)),
  breaking       TEXT NOT NULL CHECK (json_valid(breaking) AND json_type(breaking) = 'object'),
  breaking_check TEXT NOT NULL CHECK (json_valid(breaking_check) AND json_type(breaking_check) IN ('array', 'null')),
  breaking_log   TEXT NOT NULL CHECK (json_valid(breaking_log) AND json_type(breaking_log) = 'array'),
  pending        TEXT NOT NULL CHECK (json_valid(pending) AND json_type(pending) = 'object'),
  current        TEXT NOT NULL CHECK (json_valid(current) AND json_type(current) = 'object'),
  resolved       TEXT NOT NULL CHECK (json_valid(resolved) AND json_type(resolved) = 'object'),
  unverified     TEXT NOT NULL CHECK (json_valid(unverified) AND json_type(unverified) = 'object'),
  observations   TEXT NOT NULL CHECK (json_valid(observations) AND json_type(observations) IN ('array', 'null')),
  dropped        TEXT NOT NULL CHECK (json_valid(dropped) AND json_type(dropped) IN ('array', 'null'))
) STRICT;
CREATE VIEW world_entries AS
SELECT w.run_id, w.as_of, 'breaking' AS section, j.key AS id, j.value AS entry FROM world w, json_each(w.breaking) j
UNION ALL
SELECT w.run_id, w.as_of, 'pending', j.key, j.value FROM world w, json_each(w.pending) j
UNION ALL
SELECT w.run_id, w.as_of, 'current', j.key, j.value FROM world w, json_each(w.current) j
UNION ALL
SELECT w.run_id, w.as_of, 'resolved', j.key, j.value FROM world w, json_each(w.resolved) j
UNION ALL
SELECT w.run_id, w.as_of, 'unverified', j.key, j.value FROM world w, json_each(w.unverified) j;`,
  3: `ALTER TABLE stocks ADD COLUMN company TEXT;
ALTER TABLE stocks ADD COLUMN exchange TEXT;
ALTER TABLE stocks ADD COLUMN sector TEXT;
ALTER TABLE stocks ADD COLUMN industry TEXT;
ALTER TABLE stocks ADD COLUMN country TEXT;
ALTER TABLE stocks ADD COLUMN listing_tier TEXT;
ALTER TABLE stocks ADD COLUMN listing_status TEXT;
ALTER TABLE stocks ADD COLUMN etf INTEGER CHECK (etf IN (0, 1));`,
  4: `ALTER TABLE stocks ADD COLUMN world_checked_run TEXT;
ALTER TABLE stocks ADD COLUMN world_checked_at TEXT;`,
};

function inTransaction(db: DatabaseSync, sql: string): void {
  db.exec("BEGIN");
  try {
    db.exec(sql);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// Opens the database, creating its folder and the database from the schema file when they are new. Throws a readable error when it cannot be used.
// An older database is upgraded step by step, each step in one transaction.
export function openDatabase(file: string, schemaFile: string): DatabaseSync {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA busy_timeout = 5000");
    const check = db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
    if (check?.quick_check !== "ok") throw new Error(`the database failed its integrity check: ${String(check?.quick_check)}`);
    let version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (version === 0) {
      inTransaction(db, readFileSync(schemaFile, "utf8"));
    } else if (version > DB_SCHEMA_VERSION) {
      throw new Error(`the database has schema version ${version}, this code supports version ${DB_SCHEMA_VERSION}`);
    }
    while (version > 0 && version < DB_SCHEMA_VERSION) {
      const step = MIGRATIONS[version];
      if (!step) throw new Error(`the database has schema version ${version} and there is no upgrade from it to version ${DB_SCHEMA_VERSION}`);
      inTransaction(db, `${step}\nPRAGMA user_version = ${version + 1};`);
      version++;
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
