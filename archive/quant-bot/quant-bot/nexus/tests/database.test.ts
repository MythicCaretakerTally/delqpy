// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { openDatabase, SCHEMA_VERSION } from "../src/db/database.ts";
import { createReportStore, type IncomingReport } from "../src/db/reports.ts";

const root = mkdtempSync(path.join(tmpdir(), "nexus-db-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
const freshFile = (): string => path.join(root, `case-${++counter}`, "data", "nexus.db");

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function report(seq: number, overrides: Partial<IncomingReport> = {}): IncomingReport {
  const body = overrides.body ?? `report ${seq}`;
  return {
    seq,
    source: "world",
    idempotencyKey: `world/2026-11-04T10-00-${String(seq % 60).padStart(2, "0")}`,
    reportTime: "2026-11-04T10:00:00Z",
    receivedAt: "2026-11-04T10:00:01Z",
    sha256: sha(body),
    body,
    ...overrides,
  };
}

function memoryStore() {
  const db = openDatabase(":memory:");
  return { db, store: createReportStore(db) };
}

describe("database: opening", () => {
  it("creates the folder, the file and the schema, with write-ahead logging and full durability", () => {
    const file = freshFile();
    const db = openDatabase(file);
    assert.ok(existsSync(file));
    assert.equal((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
    assert.equal((db.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous, 2);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
    const columns = (db.prepare("PRAGMA table_info(reports)").all() as { name: string }[]).map((column) => column.name);
    assert.deepEqual(columns, ["id", "epoch", "seq", "source", "idempotency_key", "report_time", "received_at", "sha256", "body", "stored_at"]);
    db.close();
  });

  it("reopening keeps the data and does not recreate the schema", () => {
    const file = freshFile();
    const first = openDatabase(file);
    createReportStore(first).insertMany("e1", [report(1)]);
    first.close();

    const second = openDatabase(file);
    assert.equal(createReportStore(second).count(), 1);
    second.close();
  });

  it("refuses a database written by a newer version, and leaves it unchanged", () => {
    const file = freshFile();
    openDatabase(file).close();
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA user_version = 99");
    raw.close();

    assert.throws(() => openDatabase(file), /schema version 99 is newer than this nexus understands \(1\)/);
    const check = new DatabaseSync(file);
    assert.equal((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 99);
    check.close();
  });

  it("refuses a file that is not a database", () => {
    const file = freshFile();
    openDatabase(file).close();
    writeFileSync(file, "this is not a sqlite database, just text that is long enough to look like a file".repeat(200));
    assert.throws(() => openDatabase(file), /not a database|malformed|integrity/i);
  });

  it("refuses a real database whose pages are damaged, and says so", () => {
    const file = freshFile();
    const db = openDatabase(file);
    const store = createReportStore(db);
    store.insertMany("e", Array.from({ length: 300 }, (_, index) => report(index + 1, { body: `body ${index} `.repeat(200) })));
    const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'reports_source_id'").get() as { rootpage: number };
    db.close();

    const fd = openSync(file, "r+");
    writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, (rootpage - 1) * 4096);
    closeSync(fd);

    assert.throws(() => openDatabase(file), /integrity check failed|malformed|corrupt/i);
  });

  it("fails with a printable message, naming the code, when the folder cannot be created", () => {
    assert.throws(() => openDatabase("/dev/null/data/nexus.db"), /ENOTDIR/);
  });

  it("an in-memory database works", () => {
    const { db } = memoryStore();
    db.close();
  });
});

describe("report store: what is stored", () => {
  it("stores every field exactly as received, and newest first by default", () => {
    const { store } = memoryStore();
    const first = report(1, { source: "sentiment", receivedAt: "2026-11-04T10:00:05Z" });
    store.insertMany("epoch-1", [first, report(2)]);

    const [newest, oldest] = store.latest();
    assert.equal(newest!.seq, 2);
    assert.deepEqual(
      { ...oldest!, id: 0, storedAt: "" },
      { ...first, id: 0, epoch: "epoch-1", storedAt: "" },
    );
    assert.match(oldest!.storedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.ok(newest!.id > oldest!.id);
  });

  it("keeps the whole body byte-exact: emoji, CRLF, a BOM, controls, a NUL, and 64 KB", () => {
    const { store } = memoryStore();
    const bodies = [
      "héllo — 世界 🚀 ☃",
      "line1\r\nline2\r\n",
      "﻿starts with a BOM",
      `esc${String.fromCharCode(0x1b)}[31mred${String.fromCharCode(0x85, 0x2028, 0x7f)}`,
      `before${String.fromCharCode(0)}after`,
      "x".repeat(64 * 1024),
      "  padded  \n",
    ];
    store.insertMany("e", bodies.map((body, index) => report(index + 1, { body })));
    const stored = store.latest({ limit: 100 }).reverse();
    assert.deepEqual(stored.map((row) => row.body), bodies);
    for (const row of stored) assert.equal(sha(row.body), row.sha256);
  });

  it("orders newest first overall and per source, and respects the limit", () => {
    const { store } = memoryStore();
    store.insertMany("e", [
      report(1, { source: "world" }),
      report(2, { source: "sentiment" }),
      report(3, { source: "world" }),
      report(4, { source: "grok-sentiment" }),
      report(5, { source: "sentiment" }),
    ]);
    assert.deepEqual(store.latest().map((row) => row.seq), [5, 4, 3, 2, 1]);
    assert.deepEqual(store.latest({ source: "world" }).map((row) => row.seq), [3, 1]);
    assert.deepEqual(store.latest({ source: "sentiment" }).map((row) => row.seq), [5, 2]);
    assert.deepEqual(store.latest({ source: "grok-sentiment" }).map((row) => row.seq), [4]);
    assert.deepEqual(store.latest({ limit: 2 }).map((row) => row.seq), [5, 4]);
    assert.deepEqual(store.latest({ source: "none" }), []);
  });

  it("counts overall and per source", () => {
    const { store } = memoryStore();
    store.insertMany("e", [report(1), report(2, { source: "sentiment" }), report(3)]);
    assert.equal(store.count(), 3);
    assert.equal(store.count("world"), 2);
    assert.equal(store.count("sentiment"), 1);
    assert.equal(store.count("grok-sentiment"), 0);
  });

  it("an empty batch stores nothing", () => {
    const { store } = memoryStore();
    assert.deepEqual(store.insertMany("e", []), { inserted: 0, duplicates: 0, conflicts: [] });
    assert.equal(store.count(), 0);
  });
});

describe("report store: duplicates and epochs", () => {
  it("a report already stored (same epoch and seq) is ignored and the stored copy is left alone", () => {
    const { store } = memoryStore();
    store.insertMany("e", [report(1), report(2)]);
    const result = store.insertMany("e", [report(1), report(2), report(3)]);
    assert.deepEqual(result, { inserted: 1, duplicates: 2, conflicts: [] });
    assert.equal(store.count(), 3);
  });

  it("the same position with a different hash is reported as a conflict, and the stored copy is kept", () => {
    const { store } = memoryStore();
    store.insertMany("e", [report(1, { body: "original" })]);
    const result = store.insertMany("e", [report(1, { body: "different" }), report(2)]);
    assert.deepEqual(result, { inserted: 1, duplicates: 1, conflicts: [1] });
    assert.equal(store.latest({ source: "world" }).find((row) => row.seq === 1)!.body, "original");
  });

  it("after a log reset (a new epoch) the restarted sequence numbers are stored too, not silently dropped", () => {
    const { store } = memoryStore();
    store.insertMany("old-epoch", [report(1, { body: "old one" }), report(2, { body: "old two" })]);
    const result = store.insertMany("new-epoch", [report(1, { body: "new one" })]);
    assert.deepEqual(result, { inserted: 1, duplicates: 0, conflicts: [] });
    assert.deepEqual(store.latest().map((row) => [row.epoch, row.seq, row.body]), [
      ["new-epoch", 1, "new one"],
      ["old-epoch", 2, "old two"],
      ["old-epoch", 1, "old one"],
    ]);
  });
});

describe("report store: all or nothing", () => {
  it("a batch that fails halfway stores none of it, and the store still works afterwards", () => {
    const { store } = memoryStore();
    store.insertMany("e", [report(1)]);
    const broken = report(4);
    (broken as { body: unknown }).body = null;

    assert.throws(() => store.insertMany("e", [report(2), report(3), broken, report(5)]));
    assert.equal(store.count(), 1);

    assert.deepEqual(store.insertMany("e", [report(2), report(3)]), { inserted: 2, duplicates: 0, conflicts: [] });
    assert.equal(store.count(), 3);
  });

  it("a full batch of 100 reports of 64 KB is stored in one go", () => {
    const { store } = memoryStore();
    const batch = Array.from({ length: 100 }, (_, index) => report(index + 1, { body: String(index).padStart(5, "0").repeat(13_000).slice(0, 64 * 1024) }));
    const started = Date.now();
    const result = store.insertMany("e", batch);
    assert.equal(result.inserted, 100);
    assert.ok(Date.now() - started < 10_000);
    assert.equal(store.count(), 100);
  });
});
