// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DB_SCHEMA_FILE, STOCK_EVENTS_MAX } from "../src/config.ts";
import { openDatabase } from "../src/db/database.ts";
import { applySentimentReport } from "../src/db/sentiment.ts";
import { applyWorldReport, describeWorldApply, reportToWorldRow, worldRowToReport } from "../src/db/world.ts";
import type { WorldRow } from "../src/db/world.ts";
import { parseTopics, serializeTopics } from "../src/world/topics.ts";

type Loose = any;

const fixtureText = readFileSync(new URL("./fixtures/world-run.json", import.meta.url), "utf8");
const memory = () => openDatabase(":memory:", DB_SCHEMA_FILE);
const all = (db: DatabaseSync, sql: string, ...args: any[]): Loose[] => (db.prepare(sql).all(...args) as Loose[]).map((row) => ({ ...row }));
const one = (db: DatabaseSync, sql: string, ...args: any[]): Loose => ({ ...(db.prepare(sql).get(...args) as Loose) });
const T1 = new Date("2026-11-06T14:00:00Z");
const T2 = new Date("2026-11-06T14:20:00Z");

const entry = (id: string, tickers: string[], o: Loose = {}): Loose => ({
  rank: 1, id, title: `Title of ${id}`, category: "listing_filing", affects: "penny",
  channel: { tickers, sectors: [], themes: [], regions: [], commodities: [] },
  status: "scheduled", verification: "confirmed_primary", materiality: 3, summary: "A summary.",
  impact: { text: null, direction: null, basis: null }, next_development: null, stage: null,
  expected_at: null, expected_precision: null, started_at: null, occurred_at: null, last_development_at: null,
  resolved_at: null, outcome: null, outcome_vs_expectation: null, flags: [], evidence: [], independent_sources: 1,
  already_moved: "unknown", notes: null, first_seen: "2026-11-06T13:00:00Z", last_seen: "2026-11-06T14:00:00Z",
  run_count: 1, change: "new", overdue: false, held: false, entered_resolved_at: null, ...o,
});
const report = (runId: string, sections: Loose = {}): string =>
  serializeTopics({
    schema_version: 1, as_of: "2026-11-06T14:00:00Z", run_id: runId, coverage: { passes: ["general", "penny"], gaps: [] },
    breaking: null, breaking_check: null, breaking_log: [], pending: [], current: [], resolved: [], unverified: [],
    observations: null, dropped: null, ...sections,
  });
const pointers = (db: DatabaseSync, symbol: string): { id: string; run: string }[] => JSON.parse(one(db, "SELECT associated_world_events AS w FROM stocks WHERE symbol = ?", symbol).w);
const ids = (db: DatabaseSync, symbol: string) => pointers(db, symbol).map((p) => p.id);

// ---- conversion

test("a real archived world run goes into a row and comes back byte for byte", () => {
  const parsed = parseTopics(fixtureText);
  assert.ok(parsed);
  assert.equal(serializeTopics(parsed), fixtureText, "the fixture is a file the service wrote");
  const row = reportToWorldRow(parsed);
  assert.equal(row.run_id, "2026-11-05_22-15-00");
  const back = worldRowToReport(row);
  assert.equal(serializeTopics(back), fixtureText);
  assert.deepEqual(Object.keys(back), Object.keys(parsed));
});

test("the sections are objects keyed by event id, each entry untouched, and a null breaking is stored as {}", () => {
  const parsed = parseTopics(fixtureText)!;
  const row = reportToWorldRow(parsed);
  const pending = JSON.parse(row.pending) as Loose;
  assert.deepEqual(Object.keys(pending), (parsed.pending as Loose[]).map((e) => e.id));
  assert.deepEqual(pending["tops-reverse-split-2026-11"], (parsed.pending as Loose[]).find((e) => e.id === "tops-reverse-split-2026-11"));
  assert.equal(row.breaking, "{}");
  assert.equal(parsed.breaking, null);
  assert.equal(worldRowToReport(row).breaking, null);
});

test("breaking entries keep their stored order and come back as a list", () => {
  const text = report("run-1", { breaking: [entry("b-second", ["AAA"], { rank: 2 }), entry("b-first", ["BBB"], { rank: 1 })] });
  const back = worldRowToReport(reportToWorldRow(parseTopics(text)!));
  assert.deepEqual((back.breaking as Loose[]).map((e) => e.id), ["b-second", "b-first"]);
  assert.equal(serializeTopics(back), text);
});

test("a report without a run id, or with a repeated event id in one section, is refused", () => {
  const parsed = parseTopics(fixtureText)!;
  assert.throws(() => reportToWorldRow({ ...parsed, run_id: "" }), /no run_id/);
  assert.throws(() => reportToWorldRow({ ...parsed, pending: [entry("same", []), entry("same", [])] }), /appears twice/);
  assert.throws(() => reportToWorldRow({ ...parsed, pending: [{ ...entry("x", []), id: undefined }] as Loose }), /no id/);
});

// ---- the writer

test("the real run is stored whole, and its ticker events create stocks with pointers", () => {
  const db = memory();
  const result = applyWorldReport(db, fixtureText, T1);
  assert.equal(result.skipped, false);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM world").n, 1);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM world_entries").n, 21);
  const stored = one(db, "SELECT * FROM world") as WorldRow;
  assert.equal(serializeTopics(worldRowToReport(stored)), fixtureText);
  const symbols = all(db, "SELECT symbol FROM stocks ORDER BY symbol").map((r) => r.symbol);
  assert.deepEqual(symbols, ["AIIO", "BBIO", "CDT", "JSPR", "LABT", "NEXR", "NWGL", "ONCO", "QCOM", "SNDK", "TOPS"]);
  assert.deepEqual(one(db, "SELECT sentiment_runs AS s, coinbase_supported AS c FROM stocks WHERE symbol = 'TOPS'"), { s: "[]", c: null });
  assert.deepEqual(pointers(db, "TOPS"), [{ id: "tops-reverse-split-2026-11", run: "2026-11-05_22-15-00" }]);
  assert.deepEqual(ids(db, "CDT"), ["nov-6-small-cap-reverse-splits"]);
  assert.deepEqual(ids(db, "AIIO"), ["nov-6-small-cap-reverse-splits"]);
  assert.equal(result.newStocks, 11);
  assert.equal(result.pointersUpdated, 11);
  assert.equal(describeWorldApply(result), "db: world run stored, 11 stock pointers updated, 11 new stocks");
});

test("events without tickers create no stock and no pointer, but are in the run row", () => {
  const db = memory();
  const result = applyWorldReport(db, report("run-1", { current: [entry("fomc-december-2026-meeting", [], { affects: "both" })] }), T1);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM stocks").n, 0);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM world_entries WHERE id = 'fomc-december-2026-meeting'").n, 1);
  assert.deepEqual({ ...result }, { skipped: false, newStocks: 0, pointersUpdated: 0, unsupportedSkipped: 0 });
});

test("a stock that already exists gets the pointer and keeps its sentiment runs", () => {
  const db = memory();
  applySentimentReport(db, JSON.stringify({
    schema_version: 1, as_of: "2026-11-06T13:00:00Z", run_id: "s-1", session: "regular", coverage: { passes: [], gaps: [] },
    signals: [{ rank: 1, ticker: "TOPS", kind: "penny", direction: "bullish", strength: 3, stage: "peaking", status: "reconfirmed" }], observations: [], unranked: [], dropped: [],
  }), new Date("2026-11-06T13:00:00Z"));
  const result = applyWorldReport(db, report("w-1", { pending: [entry("tops-split", ["TOPS"])] }), T1);
  assert.equal(result.newStocks, 0);
  assert.deepEqual(one(db, "SELECT sentiment_runs AS s, associated_world_events AS w, created_at, updated_at FROM stocks"), {
    s: '["s-1"]', w: JSON.stringify([{ id: "tops-split", run: "w-1" }]), created_at: "2026-11-06T13:00:00Z", updated_at: "2026-11-06T14:00:00Z",
  });
});

test("a stock created by a world event is later taken over by sentiment without losing its pointers", () => {
  const db = memory();
  applyWorldReport(db, report("w-1", { pending: [entry("tops-split", ["TOPS"])] }), T1);
  applySentimentReport(db, JSON.stringify({
    schema_version: 1, as_of: "2026-11-06T14:30:00Z", run_id: "s-1", session: "regular", coverage: { passes: [], gaps: [] },
    signals: [{ rank: 1, ticker: "TOPS", kind: "penny", direction: "bullish", strength: 3, stage: "peaking", status: "reconfirmed" }], observations: [], unranked: [], dropped: [],
  }), new Date("2026-11-06T14:30:00Z"));
  assert.deepEqual(one(db, "SELECT sentiment_runs AS s, associated_world_events AS w FROM stocks"), { s: '["s-1"]', w: JSON.stringify([{ id: "tops-split", run: "w-1" }]) });
});

test("a new or changed event moves to the front with the new run and is never listed twice", () => {
  const db = memory();
  applyWorldReport(db, report("w-1", { pending: [entry("event-a", ["TOPS"]), entry("event-b", ["TOPS"], { rank: 2 })] }), T1);
  assert.deepEqual(pointers(db, "TOPS"), [{ id: "event-a", run: "w-1" }, { id: "event-b", run: "w-1" }]);
  applyWorldReport(db, report("w-2", { pending: [entry("event-a", ["TOPS"], { change: "unchanged" }), entry("event-b", ["TOPS"], { rank: 2, change: "changed" })] }), T2);
  assert.deepEqual(pointers(db, "TOPS"), [{ id: "event-b", run: "w-2" }, { id: "event-a", run: "w-1" }]);
});

test("several events of one run for one ticker keep the report's order, ahead of older pointers", () => {
  const db = memory();
  applyWorldReport(db, report("w-1", { pending: [entry("old-one", ["TOPS"])] }), T1);
  applyWorldReport(db, report("w-2", { pending: [entry("new-one", ["TOPS"]), entry("new-two", ["TOPS"], { rank: 2 }), entry("old-one", ["TOPS"], { rank: 3, change: "unchanged" })] }), T2);
  assert.deepEqual(ids(db, "TOPS"), ["new-one", "new-two", "old-one"]);
});

test("a stock points at no more than 6 distinct events: the oldest pointer is dropped, the event stays in its run", () => {
  const db = memory();
  for (let i = 1; i <= 8; i++) {
    applyWorldReport(db, report(`w-${i}`, { pending: [entry(`event-${i}`, ["TOPS"])] }), new Date(T1.getTime() + i * 60_000));
  }
  assert.equal(STOCK_EVENTS_MAX, 6);
  assert.deepEqual(ids(db, "TOPS"), ["event-8", "event-7", "event-6", "event-5", "event-4", "event-3"]);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM world_entries WHERE id = 'event-1'").n, 1);
});

test("an unchanged event that already has a pointer changes nothing, not even updated_at", () => {
  const db = memory();
  applyWorldReport(db, report("w-1", { pending: [entry("event-a", ["TOPS"])] }), T1);
  const before = one(db, "SELECT associated_world_events AS w, updated_at FROM stocks");
  const result = applyWorldReport(db, report("w-2", { pending: [entry("event-a", ["TOPS"], { change: "unchanged" })] }), T2);
  assert.deepEqual(one(db, "SELECT associated_world_events AS w, updated_at FROM stocks"), before);
  assert.equal(result.pointersUpdated, 0);
});

test("an unchanged event without a pointer only fills a free slot at the end and never pushes another out", () => {
  const db = memory();
  applyWorldReport(db, report("w-1", { pending: [entry("event-a", ["TOPS"])] }), T1);
  applyWorldReport(db, report("w-2", { pending: [entry("event-b", ["TOPS"], { change: "unchanged" })] }), T2);
  assert.deepEqual(pointers(db, "TOPS"), [{ id: "event-a", run: "w-1" }, { id: "event-b", run: "w-2" }]);

  const full = memory();
  for (let i = 1; i <= 6; i++) applyWorldReport(full, report(`w-${i}`, { pending: [entry(`event-${i}`, ["TOPS"])] }), new Date(T1.getTime() + i * 60_000));
  const before = ids(full, "TOPS");
  applyWorldReport(full, report("w-7", { pending: [entry("event-late", ["TOPS"], { change: "unchanged" })] }), T2);
  assert.deepEqual(ids(full, "TOPS"), before);
});

test("held and unverified events create nothing on stocks, resolved and breaking events do", () => {
  const db = memory();
  const result = applyWorldReport(db, report("w-1", {
    pending: [entry("held-one", ["HELD"], { held: true, change: "changed" })],
    resolved: [entry("resolved-one", ["RESO"], { status: "confirmed", outcome: "It happened.", resolved_at: "2026-11-06T13:50:00Z" })],
    unverified: [entry("unverified-one", ["UNVE"], { verification: "claimed_unverified" })],
    breaking: [entry("breaking-one", ["BRKG"])],
  }), T1);
  assert.deepEqual(all(db, "SELECT symbol FROM stocks ORDER BY symbol").map((r) => r.symbol), ["BRKG", "RESO"]);
  assert.equal(result.newStocks, 2);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM world_entries").n, 4);
  assert.deepEqual(all(db, "SELECT section, id FROM world_entries ORDER BY section").map((r) => `${r.section}:${r.id}`), ["breaking:breaking-one", "pending:held-one", "resolved:resolved-one", "unverified:unverified-one"]);
});

test("an event in breaking and in a section with the same id gets one pointer", () => {
  const db = memory();
  const result = applyWorldReport(db, report("w-1", { breaking: [entry("same-event", ["TOPS"])], current: [entry("same-event", ["TOPS"], { change: "unchanged" })] }), T1);
  assert.deepEqual(pointers(db, "TOPS"), [{ id: "same-event", run: "w-1" }]);
  assert.equal(result.pointersUpdated, 1);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM world_entries WHERE id = 'same-event'").n, 2);
});

test("an event that names several tickers reaches each of them, dotted ones too", () => {
  const db = memory();
  const result = applyWorldReport(db, report("w-1", { pending: [entry("many-tickers", ["AAA", "BRK.B", "CCC"])] }), T1);
  assert.deepEqual(all(db, "SELECT symbol FROM stocks ORDER BY symbol").map((r) => r.symbol), ["AAA", "BRK.B", "CCC"]);
  for (const symbol of ["AAA", "BRK.B", "CCC"]) assert.deepEqual(ids(db, symbol), ["many-tickers"]);
  assert.equal(result.newStocks, 3);
});

test("a ticker on the unsupported list gets no stock, a stale entry lets it be created again", () => {
  const db = memory();
  db.prepare("INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES ('LABT', '2026-11-05T18:00:00Z', 'not supported'), ('OLDX', '2026-09-01T00:00:00Z', 'not supported')").run();
  const result = applyWorldReport(db, report("w-1", { pending: [entry("labt-event", ["LABT", "OKAY", "OLDX"])] }), T1);
  assert.deepEqual(all(db, "SELECT symbol, coinbase_supported AS c FROM stocks ORDER BY symbol"), [{ symbol: "OKAY", c: null }, { symbol: "OLDX", c: null }]);
  assert.equal(result.unsupportedSkipped, 1);
  assert.equal(describeWorldApply(result), "db: world run stored, 2 stock pointers updated, 2 new stocks, 1 unsupported skipped");
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM world_entries WHERE id = 'labt-event'").n, 1);
});

test("the same run twice changes nothing", () => {
  const db = memory();
  applyWorldReport(db, fixtureText, T1);
  const before = all(db, "SELECT * FROM stocks ORDER BY symbol");
  const again = applyWorldReport(db, fixtureText, T2);
  assert.deepEqual({ ...again }, { skipped: true, newStocks: 0, pointersUpdated: 0, unsupportedSkipped: 0 });
  assert.equal(describeWorldApply(again), "db: world run already stored");
  assert.deepEqual(all(db, "SELECT * FROM stocks ORDER BY symbol"), before);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM world").n, 1);
});

test("a failure part way rolls back the run row and every stock change", () => {
  const db = memory();
  db.exec("CREATE TRIGGER stop_zzz BEFORE INSERT ON stocks WHEN NEW.symbol = 'ZZZ' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => applyWorldReport(db, report("w-1", { pending: [entry("first", ["AAA"]), entry("second", ["ZZZ"], { rank: 2 })] }), T1), /boom/);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM world").n, 0);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM stocks").n, 0);
});

test("a report that is not JSON is refused and leaves the database as it was", () => {
  const db = memory();
  assert.throws(() => applyWorldReport(db, "not json", T1), /not a JSON object/);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM world").n, 0);
});

// ---- reading

test("an agent can follow a stock to an event: stock, pointer, run row, entry", () => {
  const db = memory();
  applyWorldReport(db, fixtureText, T1);
  const pointer = pointers(db, "TOPS")[0]!;
  const viaPath = one(db, `SELECT pending -> '$."${pointer.id}"' ->> '$.title' AS title FROM world WHERE run_id = ?`, pointer.run);
  const viaView = one(db, "SELECT section, entry ->> '$.title' AS title FROM world_entries WHERE run_id = ? AND id = ?", pointer.run, pointer.id);
  assert.equal(viaView.title, "TOPS 1:10 reverse split");
  assert.equal(viaView.section, "pending");
  assert.equal(viaPath.title, viaView.title);
});

test("an event id with hyphens works in a plain JSON path, and the view finds it in any section", () => {
  const db = memory();
  applyWorldReport(db, report("w-1", { pending: [entry("tops-reverse-split-2026-11", ["TOPS"])], resolved: [entry("done-event-2026-11", ["DONE"], { status: "confirmed", outcome: "x", resolved_at: "2026-11-06T13:00:00Z" })] }), T1);
  assert.equal(one(db, "SELECT pending -> '$.tops-reverse-split-2026-11' ->> '$.id' AS id FROM world").id, "tops-reverse-split-2026-11");
  assert.equal(one(db, `SELECT pending -> '$."tops-reverse-split-2026-11"' ->> '$.id' AS id FROM world`).id, "tops-reverse-split-2026-11");
  assert.deepEqual(all(db, "SELECT section, id FROM world_entries ORDER BY section").map((r) => `${r.section}:${r.id}`), ["pending:tops-reverse-split-2026-11", "resolved:done-event-2026-11"]);
});

test("the database refuses more than 6 pointers and a value that is not a list", () => {
  const db = memory();
  applyWorldReport(db, report("w-1", { pending: [entry("event-a", ["TOPS"])] }), T1);
  assert.throws(() => db.exec(`UPDATE stocks SET associated_world_events = '${JSON.stringify(Array.from({ length: 7 }, (_, i) => ({ id: `e${i}`, run: "w-1" })))}'`), /CHECK/);
  assert.throws(() => db.exec("UPDATE stocks SET associated_world_events = '{}'"), /CHECK/);
  assert.throws(() => db.exec("UPDATE stocks SET associated_world_events = 'nope'"), /CHECK/);
});
