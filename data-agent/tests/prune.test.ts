// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { DB_SCHEMA_FILE, UNSUPPORTED_RECHECK_MS } from "../src/config.ts";
import { applyVerdicts } from "../src/coinbase/store.ts";
import { openDatabase } from "../src/db/database.ts";
import { pruneUnsupported, runPrune } from "../src/db/prune.ts";
import { applySentimentReport } from "../src/db/sentiment.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

type Loose = any;

let sink: Sink;
before(async () => {
  sink = await startSink();
});
after(() => sink.close());

const memory = () => openDatabase(":memory:", DB_SCHEMA_FILE);
const all = (db: DatabaseSync, sql: string, ...args: any[]): Loose[] => (db.prepare(sql).all(...args) as Loose[]).map((row) => ({ ...row }));
const symbols = (db: DatabaseSync) => all(db, "SELECT symbol FROM unsupported_symbols ORDER BY symbol").map((row) => row.symbol);
const add = (db: DatabaseSync, symbol: string, checkedAt: string) => db.prepare("INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES (?, ?, 'not supported')").run(symbol, checkedAt);
const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

const NOW = new Date("2026-11-05T19:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

// ---- the deletion

test("the window is 7 days", () => {
  assert.equal(UNSUPPORTED_RECHECK_MS, 7 * DAY);
});

test("a row exactly 7 days old is deleted, a row one second younger is kept", () => {
  const db = memory();
  add(db, "EXACT", iso(NOW.getTime() - 7 * DAY));
  add(db, "SHORT", iso(NOW.getTime() - 7 * DAY + 1000));
  add(db, "OLDER", iso(NOW.getTime() - 40 * DAY));
  add(db, "FRESH", iso(NOW.getTime() - 60_000));
  assert.deepEqual(pruneUnsupported(db, NOW), ["EXACT", "OLDER"]);
  assert.deepEqual(symbols(db), ["FRESH", "SHORT"]);
});

test("nothing old means nothing deleted, and an empty table is fine", () => {
  const db = memory();
  assert.deepEqual(pruneUnsupported(db, NOW), []);
  add(db, "FRESH", iso(NOW.getTime() - DAY));
  assert.deepEqual(pruneUnsupported(db, NOW), []);
  assert.deepEqual(symbols(db), ["FRESH"]);
});

test("a row whose time cannot be read is deleted too, because it could never block anything", () => {
  const db = memory();
  add(db, "BROKEN", "not a time");
  add(db, "FRESH", iso(NOW.getTime() - DAY));
  assert.deepEqual(pruneUnsupported(db, NOW), ["BROKEN"]);
  assert.deepEqual(symbols(db), ["FRESH"]);
});

test("if a delete fails part way, no row is deleted", () => {
  const db = memory();
  add(db, "AAA", iso(NOW.getTime() - 9 * DAY));
  add(db, "BBB", iso(NOW.getTime() - 9 * DAY));
  db.exec("CREATE TRIGGER stop_bbb BEFORE DELETE ON unsupported_symbols WHEN OLD.symbol = 'BBB' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => pruneUnsupported(db, NOW), /boom/);
  assert.deepEqual(symbols(db), ["AAA", "BBB"]);
});

test("a symbol the checker found unsupported again was refreshed, so the cleanup keeps it", () => {
  const db = memory();
  add(db, "LABT", iso(NOW.getTime() - 9 * DAY));
  db.prepare("INSERT INTO stocks (symbol, created_at, updated_at) VALUES ('LABT', '2026-11-05T18:59:00Z', '2026-11-05T18:59:00Z')").run();
  applyVerdicts(db, new Map([["LABT", { verdict: false, evidence: "still not supported" }]]), NOW);
  assert.deepEqual(pruneUnsupported(db, NOW), []);
  assert.deepEqual(all(db, "SELECT symbol, checked_at, reason FROM unsupported_symbols"), [{ symbol: "LABT", checked_at: "2026-11-05T19:00:00Z", reason: "still not supported" }]);
});

test("a deleted symbol is treated as new when a report mentions it again", () => {
  const db = memory();
  add(db, "LABT", iso(NOW.getTime() - 9 * DAY));
  pruneUnsupported(db, NOW);
  const result = applySentimentReport(db, JSON.stringify({
    schema_version: 1, as_of: "2026-11-05T19:00:00Z", run_id: "run-1", session: "regular", coverage: { passes: [], gaps: [] },
    signals: [{ rank: 1, ticker: "LABT", kind: "penny", direction: "bullish", strength: 3, stage: "peaking", status: "reconfirmed" }], observations: [], unranked: [], dropped: [],
  }), NOW);
  assert.equal(result.newStocks, 1);
  assert.equal(result.unsupportedSkipped, 0);
  assert.deepEqual(all(db, "SELECT symbol, coinbase_supported AS c FROM stocks"), [{ symbol: "LABT", c: null }]);
});

// ---- the run the scheduler starts (when it is due is tested with the other schedule rules)

const logsSince = (n: number) => sink.logs().slice(n);
const errorsSince = (n: number) => sink.errors().slice(n);

test("a run deletes the old rows and reports what it deleted", () => {
  const db = memory();
  add(db, "OLDA", iso(NOW.getTime() - 9 * DAY));
  add(db, "OLDB", iso(NOW.getTime() - 30 * DAY));
  add(db, "FRESH", iso(NOW.getTime() - DAY));
  const before = sink.logs().length;
  assert.equal(runPrune(db, NOW), "done");
  assert.deepEqual(symbols(db), ["FRESH"]);
  return sink.settle().then(() => assert.deepEqual(logsSince(before), ["unsupported list pruned: 2 entries 7 days old or older (OLDA, OLDB)"]));
});

test("a run that deletes nothing is silent", async () => {
  const db = memory();
  add(db, "FRESH", iso(NOW.getTime() - DAY));
  const before = sink.logs().length;
  assert.equal(runPrune(db, NOW), "done");
  await sink.settle();
  assert.deepEqual(logsSince(before), []);
});

test("a failed run is a pushError and reports failed, so the scheduler retries it", async () => {
  const db = memory();
  add(db, "OLDA", iso(NOW.getTime() - 9 * DAY));
  db.exec("CREATE TRIGGER stop_all BEFORE DELETE ON unsupported_symbols BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  const before = sink.errors().length;
  assert.equal(runPrune(db, NOW), "failed");
  await sink.settle();
  assert.equal(errorsSince(before).length, 1);
  assert.match(errorsSince(before)[0] ?? "", /unsupported list cleanup failed, it will be tried again: .*disk is full/);
  assert.deepEqual(symbols(db), ["OLDA"]);
});
