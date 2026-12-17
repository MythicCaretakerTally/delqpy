// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DB_SCHEMA_FILE, DB_SCHEMA_VERSION } from "../src/config.ts";
import { openDatabase } from "../src/db/database.ts";
import { applySentimentReport, describeApply, reportToRow, rowToReport } from "../src/db/sentiment.ts";
import type { SentimentRow } from "../src/db/sentiment.ts";
import { blockedSymbols, isBlocked, stockStatements } from "../src/db/stocks.ts";
import { parseRankings, serializeRankings } from "../src/sentiment/rankings.ts";

type Loose = any;

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8");
const memory = () => openDatabase(":memory:", DB_SCHEMA_FILE);
const all = (db: DatabaseSync, sql: string, ...args: any[]): Loose[] => (db.prepare(sql).all(...args) as Loose[]).map((row) => ({ ...row }));
const one = (db: DatabaseSync, sql: string, ...args: any[]): Loose => ({ ...(db.prepare(sql).get(...args) as Loose) });
const NOW = new Date("2026-11-05T19:00:00Z");
const LATER = new Date("2026-11-05T19:30:00Z");

const signal = (ticker: string, rank: number, extra: Loose = {}) => ({ rank, ticker, kind: "regular", direction: "bullish", strength: 3, stage: "peaking", status: "reconfirmed", ...extra });
const report = (runId: string, signals: Loose[], extra: Loose = {}): string =>
  JSON.stringify({ schema_version: 1, as_of: "2026-11-05T14:00:00Z", run_id: runId, session: "regular", coverage: { passes: ["penny", "regular"], gaps: [] }, signals, observations: [], unranked: [], dropped: [], ...extra });
const runIds = (db: DatabaseSync, symbol: string): string[] => JSON.parse(one(db, "SELECT sentiment_runs AS r FROM stocks WHERE symbol = ?", symbol).r);

test("a new database is created from the schema file, and opening it again changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "db-test-"));
  const file = join(dir, "data-agent-db.sqlite");
  const db = openDatabase(file, DB_SCHEMA_FILE);
  assert.equal(one(db, "PRAGMA user_version").user_version, DB_SCHEMA_VERSION);
  assert.equal(one(db, "PRAGMA journal_mode").journal_mode, "wal");
  assert.deepEqual(all(db, "SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name").map((r) => r.name), ["sentiment", "sentiment_signals", "stocks", "unsupported_symbols", "world", "world_entries"]);
  assert.deepEqual(
    all(db, "PRAGMA table_info(stocks)").map((c) => c.name),
    ["symbol", "created_at", "updated_at", "sentiment_runs", "coinbase_supported", "associated_world_events", "company", "exchange", "sector", "industry", "country", "listing_tier", "listing_status", "etf", "world_checked_run", "world_checked_at"],
  );
  applySentimentReport(db, report("run-1", [signal("CORZ", 1)]), NOW);
  db.close();
  const again = openDatabase(file, DB_SCHEMA_FILE);
  assert.equal(one(again, "SELECT COUNT(*) AS n FROM stocks").n, 1);
  again.close();
  rmSync(dir, { recursive: true });
});

test("a database in a folder that does not exist yet is created together with its folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "db-test-"));
  const file = join(dir, "data-agent-db", "data-agent-db.sqlite");
  const db = openDatabase(file, DB_SCHEMA_FILE);
  assert.equal(one(db, "PRAGMA user_version").user_version, DB_SCHEMA_VERSION);
  db.close();
  assert.ok(existsSync(file));
  rmSync(dir, { recursive: true });
});

test("the schema file's own version is the version the code supports", () => {
  assert.match(readFileSync(DB_SCHEMA_FILE, "utf8"), new RegExp(`PRAGMA user_version = ${DB_SCHEMA_VERSION};`));
});

test("a database of a newer version and a file that is not a database are refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "db-test-"));
  const newer = join(dir, "newer.sqlite");
  const db = openDatabase(newer, DB_SCHEMA_FILE);
  db.exec("PRAGMA user_version = 99");
  db.close();
  assert.throws(() => openDatabase(newer, DB_SCHEMA_FILE), /schema version 99/);
  const junk = join(dir, "junk.sqlite");
  writeFileSync(junk, "this is not a database, it is text ".repeat(50));
  assert.throws(() => openDatabase(junk, DB_SCHEMA_FILE));
  rmSync(dir, { recursive: true });
});

test("the conversion is lossless for every fixture: report to row and back gives the same report, in the same key order", () => {
  for (const name of ["medium", "high", "high2", "fast", "legacy"]) {
    const original = parseRankings(fixture(name))!;
    const back = rowToReport(reportToRow(original));
    assert.equal(JSON.stringify(back), JSON.stringify(original), name);
    assert.equal(serializeRankings(back), serializeRankings(original), name);
  }
});

test("the stored row goes through the database unchanged", () => {
  const db = memory();
  const original = parseRankings(fixture("high"))!;
  applySentimentReport(db, JSON.stringify(original), NOW);
  const stored = one(db, "SELECT * FROM sentiment") as SentimentRow;
  assert.equal(JSON.stringify(rowToReport(stored)), JSON.stringify(original));
  assert.deepEqual(Object.keys(JSON.parse(stored.signals)), (original.signals as Loose[]).map((s) => s.ticker));
});

test("null observations, unranked and dropped stay null, and a repeated ticker or a missing run id is refused", () => {
  const original = JSON.parse(report("run-1", [signal("CORZ", 1)], { observations: null, unranked: null, dropped: null }));
  const row = reportToRow(original);
  assert.deepEqual([row.observations, row.unranked, row.dropped], ["null", "null", "null"]);
  assert.deepEqual([rowToReport(row).observations, rowToReport(row).unranked, rowToReport(row).dropped], [null, null, null]);
  const db = memory();
  assert.doesNotThrow(() => applySentimentReport(db, JSON.stringify(original), NOW));
  assert.throws(() => reportToRow({ ...original, signals: [signal("APP", 1), signal("APP", 2)] }), /ticker APP appears twice/);
  assert.throws(() => reportToRow({ ...original, run_id: "" }), /no run_id/);
  assert.throws(() => reportToRow({ ...original, signals: [{ rank: 1 }] }), /has no ticker/);
});

test("a first report creates the run row and one stock row per ticker", () => {
  const db = memory();
  const result = applySentimentReport(db, report("run-1", [signal("CORZ", 1), signal("APP", 2)]), NOW);
  assert.deepEqual(result, { skipped: false, newStocks: 2, updatedStocks: 0, heldSkipped: 0, unsupportedSkipped: 0 });
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM sentiment").n, 1);
  assert.deepEqual(one(db, "SELECT * FROM stocks WHERE symbol = 'CORZ'"), { symbol: "CORZ", created_at: "2026-11-05T19:00:00Z", updated_at: "2026-11-05T19:00:00Z", sentiment_runs: '["run-1"]', coinbase_supported: null, associated_world_events: "[]", company: null, exchange: null, sector: null, industry: null, country: null, listing_tier: null, listing_status: null, etf: null, world_checked_run: null, world_checked_at: null });
});

test("a later report puts its run id first, creates new tickers, and leaves tickers it does not mention alone", () => {
  const db = memory();
  applySentimentReport(db, report("run-1", [signal("CORZ", 1), signal("APP", 2)]), NOW);
  const result = applySentimentReport(db, report("run-2", [signal("CORZ", 1), signal("TSLA", 2)], { as_of: "2026-11-05T14:20:00Z" }), LATER);
  assert.deepEqual(result, { skipped: false, newStocks: 1, updatedStocks: 1, heldSkipped: 0, unsupportedSkipped: 0 });
  assert.deepEqual(runIds(db, "CORZ"), ["run-2", "run-1"]);
  assert.deepEqual(runIds(db, "TSLA"), ["run-2"]);
  assert.deepEqual(runIds(db, "APP"), ["run-1"]);
  assert.equal(one(db, "SELECT updated_at AS u FROM stocks WHERE symbol = 'CORZ'").u, "2026-11-05T19:30:00Z");
  assert.equal(one(db, "SELECT updated_at AS u FROM stocks WHERE symbol = 'APP'").u, "2026-11-05T19:00:00Z");
  assert.equal(one(db, "SELECT created_at AS c FROM stocks WHERE symbol = 'CORZ'").c, "2026-11-05T19:00:00Z");
});

test("a stock keeps only its newest 6 run ids", () => {
  const db = memory();
  for (let i = 1; i <= 8; i++) applySentimentReport(db, report(`run-${i}`, [signal("CORZ", 1)]), NOW);
  assert.deepEqual(runIds(db, "CORZ"), ["run-8", "run-7", "run-6", "run-5", "run-4", "run-3"]);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM sentiment").n, 8);
});

test("the same report twice changes nothing", () => {
  const db = memory();
  const text = report("run-1", [signal("CORZ", 1)]);
  applySentimentReport(db, text, NOW);
  const again = applySentimentReport(db, text, LATER);
  assert.deepEqual(again, { skipped: true, newStocks: 0, updatedStocks: 0, heldSkipped: 0, unsupportedSkipped: 0 });
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM sentiment").n, 1);
  assert.deepEqual(runIds(db, "CORZ"), ["run-1"]);
  assert.equal(one(db, "SELECT updated_at AS u FROM stocks").u, "2026-11-05T19:00:00Z");
});

test("a held signal stays in the run row only: it creates no stock and adds no run id", () => {
  const db = memory();
  applySentimentReport(db, report("run-1", [signal("CORZ", 1)]), NOW);
  const result = applySentimentReport(db, report("run-2", [signal("APP", 1), signal("CORZ", 2, { status: "held", stage: "cooling" }), signal("OLD", 3, { status: "held" })]), LATER);
  assert.deepEqual(result, { skipped: false, newStocks: 1, updatedStocks: 0, heldSkipped: 2, unsupportedSkipped: 0 });
  assert.deepEqual(runIds(db, "CORZ"), ["run-1"]);
  assert.equal(one(db, "SELECT updated_at AS u FROM stocks WHERE symbol = 'CORZ'").u, "2026-11-05T19:00:00Z");
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM stocks WHERE symbol = 'OLD'").n, 0);
  const stored = JSON.parse(one(db, "SELECT signals FROM sentiment WHERE run_id = 'run-2'").signals);
  assert.deepEqual(Object.keys(stored).sort(), ["APP", "CORZ", "OLD"]);
  assert.equal(stored.OLD.status, "held");
});

test("unranked and dropped tickers create no stock but are kept in the run row", () => {
  const db = memory();
  applySentimentReport(db, report("run-1", [signal("CORZ", 1)], { unranked: [{ ticker: "ZZZ", note: "n" }], dropped: [{ ticker: "YYY", reason: "faded" }] }), NOW);
  assert.deepEqual(all(db, "SELECT symbol FROM stocks").map((r) => r.symbol), ["CORZ"]);
  const row = one(db, "SELECT unranked, dropped FROM sentiment");
  assert.deepEqual([JSON.parse(row.unranked)[0].ticker, JSON.parse(row.dropped)[0].reason], ["ZZZ", "faded"]);
});

test("a failure part-way through rolls back the whole report", () => {
  const db = memory();
  db.exec("CREATE TRIGGER boom BEFORE INSERT ON stocks WHEN NEW.symbol = 'BOOM' BEGIN SELECT RAISE(ABORT, 'boom'); END;");
  assert.throws(() => applySentimentReport(db, report("run-1", [signal("OK", 1), signal("BOOM", 2), signal("LATE", 3)]), NOW), /boom/);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM sentiment").n, 0);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM stocks").n, 0);
  db.exec("DROP TRIGGER boom");
  assert.doesNotThrow(() => applySentimentReport(db, report("run-1", [signal("OK", 1), signal("BOOM", 2)]), NOW));
});

test("a report that is not JSON, or has a bad session, is refused and leaves the database as it was", () => {
  const db = memory();
  assert.throws(() => applySentimentReport(db, "not json", NOW), /not a JSON object/);
  assert.throws(() => applySentimentReport(db, report("run-1", [signal("CORZ", 1)], { session: "lunch" }), NOW));
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM stocks").n, 0);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM sentiment").n, 0);
});

test("the log note says what was stored", () => {
  assert.equal(describeApply({ skipped: false, newStocks: 2, updatedStocks: 12, heldSkipped: 0, unsupportedSkipped: 0 }), "db: 2 new stocks, 12 updated");
  assert.equal(describeApply({ skipped: false, newStocks: 0, updatedStocks: 3, heldSkipped: 1, unsupportedSkipped: 0 }), "db: 0 new stocks, 3 updated, 1 held skipped");
  assert.equal(describeApply({ skipped: false, newStocks: 1, updatedStocks: 3, heldSkipped: 0, unsupportedSkipped: 2 }), "db: 1 new stocks, 3 updated, 2 unsupported skipped");
  assert.equal(describeApply({ skipped: true, newStocks: 0, updatedStocks: 0, heldSkipped: 0, unsupportedSkipped: 0 }), "db: run already stored");
});

const columns = (db: DatabaseSync, table: string) => all(db, `PRAGMA table_info(${table})`).map((c) => `${c.name} ${c.type} notnull=${c.notnull} pk=${c.pk} default=${c.dflt_value}`);

test("a new stock starts unchecked with Coinbase, and a stock already stored keeps its flag", () => {
  const db = memory();
  applySentimentReport(db, report("run-1", [signal("CORZ", 1)]), NOW);
  assert.equal(one(db, "SELECT coinbase_supported AS c FROM stocks WHERE symbol = 'CORZ'").c, null);
  db.exec("UPDATE stocks SET coinbase_supported = 1");
  applySentimentReport(db, report("run-2", [signal("CORZ", 1)]), LATER);
  assert.equal(one(db, "SELECT coinbase_supported AS c FROM stocks WHERE symbol = 'CORZ'").c, 1);
  assert.throws(() => db.exec("UPDATE stocks SET coinbase_supported = 0"), /CHECK/);
});

test("a symbol on the unsupported list gets no stock row, but its signal stays in the run row", () => {
  const db = memory();
  db.prepare("INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES ('LABT', '2026-11-05T18:00:00Z', 'not supported')").run();
  const result = applySentimentReport(db, report("run-1", [signal("LABT", 1), signal("CORZ", 2)]), NOW);
  assert.deepEqual(all(db, "SELECT symbol FROM stocks").map((r) => r.symbol), ["CORZ"]);
  assert.deepEqual({ ...result }, { skipped: false, newStocks: 1, updatedStocks: 0, heldSkipped: 0, unsupportedSkipped: 1 });
  assert.deepEqual(Object.keys(JSON.parse(one(db, "SELECT signals AS s FROM sentiment").s)), ["LABT", "CORZ"]);
  assert.equal(describeApply(result), "db: 1 new stocks, 0 updated, 1 unsupported skipped");
});

test("an unsupported entry 7 days old or older lets the stock be created again, unchecked; a younger one still blocks it", () => {
  const db = memory();
  db.prepare("INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES ('LABT', '2026-10-29T19:00:00Z', 'exactly 7 days old'), ('SCAG', '2026-10-29T19:00:01Z', 'one second short of 7 days'), ('OLDX', '2026-10-05T18:59:59Z', 'a month old')").run();
  const result = applySentimentReport(db, report("run-1", [signal("LABT", 1), signal("SCAG", 2), signal("OLDX", 3)]), NOW);
  assert.deepEqual(all(db, "SELECT symbol, coinbase_supported AS c FROM stocks ORDER BY symbol"), [{ symbol: "LABT", c: null }, { symbol: "OLDX", c: null }]);
  assert.equal(result.newStocks, 2);
  assert.equal(result.unsupportedSkipped, 1);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM unsupported_symbols").n, 3, "the writer never deletes blacklist rows");
});

test("a held signal for an unsupported symbol counts as held, not as unsupported", () => {
  const db = memory();
  db.prepare("INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES ('LABT', '2026-11-05T18:00:00Z', 'not supported')").run();
  const result = applySentimentReport(db, report("run-1", [signal("LABT", 1, { status: "held" })]), NOW);
  assert.equal(result.heldSkipped, 1);
  assert.equal(result.unsupportedSkipped, 0);
});

for (const from of [1, 2, 3, 4]) {
  test(`a version ${from} database is upgraded in place to the same tables, columns and view as a new one, keeping its data`, () => {
    const dir = mkdtempSync(join(tmpdir(), "db-test-"));
    const file = join(dir, "data-agent-db.sqlite");
    const old = new DatabaseSync(file);
    old.exec(readFileSync(new URL(`./fixtures/schema-v${from}.sql`, import.meta.url), "utf8"));
    assert.equal(one(old, "PRAGMA user_version").user_version, from);
    old.prepare("INSERT INTO stocks (symbol, created_at, updated_at, sentiment_runs) VALUES ('CORZ', '2026-11-05T14:00:00Z', '2026-11-05T14:00:00Z', json_array('run-1'))").run();
    if (from >= 2) old.exec("UPDATE stocks SET coinbase_supported = 1; INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES ('LABT', '2026-11-05T14:00:00Z', 'not supported')");
    old.close();

    const upgraded = openDatabase(file, DB_SCHEMA_FILE);
    const fresh = memory();
    assert.equal(one(upgraded, "PRAGMA user_version").user_version, DB_SCHEMA_VERSION);
    for (const table of ["stocks", "sentiment", "unsupported_symbols", "world"]) assert.deepEqual(columns(upgraded, table), columns(fresh, table));
    const objects = (db: DatabaseSync) => all(db, "SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name").map((r) => r.name);
    assert.deepEqual(objects(upgraded), objects(fresh));
    assert.deepEqual(one(upgraded, "SELECT symbol, sentiment_runs AS r, coinbase_supported AS c, associated_world_events AS w FROM stocks"), { symbol: "CORZ", r: '["run-1"]', c: from >= 2 ? 1 : null, w: "[]" });
    if (from >= 2) assert.equal(one(upgraded, "SELECT COUNT(*) AS n FROM unsupported_symbols").n, 1);
    assert.deepEqual(one(upgraded, "SELECT company, exchange, sector, industry, country, listing_tier, listing_status, etf FROM stocks"), { company: null, exchange: null, sector: null, industry: null, country: null, listing_tier: null, listing_status: null, etf: null });
    assert.deepEqual(one(upgraded, "SELECT world_checked_run, world_checked_at FROM stocks"), { world_checked_run: null, world_checked_at: null });
    assert.throws(() => upgraded.exec("UPDATE stocks SET etf = 2"), /CHECK/);
    assert.throws(() => upgraded.exec("UPDATE stocks SET coinbase_supported = 0"), /CHECK/);
    assert.throws(() => upgraded.exec("UPDATE stocks SET associated_world_events = '{}'"), /CHECK/);
    assert.equal(all(upgraded, "SELECT * FROM world_entries").length, 0);
    upgraded.close();
    const again = openDatabase(file, DB_SCHEMA_FILE);
    assert.equal(one(again, "SELECT COUNT(*) AS n FROM stocks").n, 1);
    again.close();
    rmSync(dir, { recursive: true });
  });
}

test("an agent can follow the trail from a stock to its signals with plain queries", () => {
  const db = memory();
  applySentimentReport(db, report("run-1", [signal("APP", 1, { direction: "bullish", strength: 3 })], { as_of: "2026-11-05T14:00:00Z" }), NOW);
  applySentimentReport(db, report("run-2", [signal("APP", 1, { direction: "contested", strength: 4 }), signal("TSLA", 2)], { as_of: "2026-11-05T14:20:00Z" }), NOW);
  const trail = all(db, `SELECT p.value AS run_id, s.as_of, s.signals ->> '$.APP.direction' AS direction, s.signals ->> '$.APP.strength' AS strength
    FROM stocks st, json_each(st.sentiment_runs) p JOIN sentiment s ON s.run_id = p.value WHERE st.symbol = 'APP' ORDER BY s.as_of DESC`);
  assert.deepEqual(trail, [{ run_id: "run-2", as_of: "2026-11-05T14:20:00Z", direction: "contested", strength: 4 }, { run_id: "run-1", as_of: "2026-11-05T14:00:00Z", direction: "bullish", strength: 3 }]);
  assert.equal(JSON.parse(one(db, "SELECT signals -> '$.TSLA' AS s FROM sentiment WHERE run_id = 'run-2'").s).ticker, "TSLA");
  assert.deepEqual(all(db, "SELECT run_id, ticker FROM sentiment_signals WHERE ticker = 'APP' ORDER BY as_of").map((r) => r.run_id), ["run-1", "run-2"]);
  assert.equal(one(db, "SELECT json_group_array(key) AS t FROM sentiment, json_each(signals) WHERE run_id = 'run-2'").t, '["APP","TSLA"]');
});

test("a ticker with a dot must be quoted in the path: unquoted it silently finds nothing", () => {
  const db = memory();
  applySentimentReport(db, report("run-1", [signal("BRK.B", 1)]), NOW);
  assert.equal(one(db, `SELECT signals -> '$."BRK.B"' ->> '$.direction' AS d FROM sentiment`).d, "bullish");
  assert.equal(one(db, "SELECT signals ->> '$.BRK.B' AS d FROM sentiment").d, null);
});

test("the database refuses a list of more than 6 run ids and values that are not JSON of the right kind", () => {
  const db = memory();
  applySentimentReport(db, report("run-1", [signal("CORZ", 1)]), NOW);
  assert.throws(() => db.exec(`UPDATE stocks SET sentiment_runs = '["1","2","3","4","5","6","7"]'`));
  assert.throws(() => db.exec(`UPDATE stocks SET sentiment_runs = '{"a":1}'`));
  assert.throws(() => db.exec(`UPDATE stocks SET sentiment_runs = 'nope'`));
});

// ---- the blocked list the sentiment researcher is told about: the same rows the gate refuses

const addUnsupported = (db: DatabaseSync, symbol: string, checkedAt: string) => db.prepare("INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES (?, ?, 'not supported')").run(symbol, checkedAt);

test("isBlocked: younger than 7 days blocks, exactly 7 days does not, a time that cannot be read does not", () => {
  assert.equal(isBlocked("2026-10-29T19:00:01Z", NOW), true);
  assert.equal(isBlocked("2026-10-29T19:00:00Z", NOW), false);
  assert.equal(isBlocked("2026-11-05T19:00:00Z", NOW), true);
  assert.equal(isBlocked("not a time", NOW), false);
});

test("the gate and the blocked list agree on every row", () => {
  const db = memory();
  for (const [symbol, checkedAt] of [["NEW1", "2026-11-05T18:59:00Z"], ["EDGE", "2026-10-29T19:00:00Z"], ["SHRT", "2026-10-29T19:00:01Z"], ["OLDX", "2026-10-05T18:59:59Z"], ["BAD", "not a time"]] as const) addUnsupported(db, symbol, checkedAt);
  const gate = stockStatements(db).gate;
  const byGate = ["NEW1", "EDGE", "SHRT", "OLDX", "BAD"].filter((symbol) => gate(symbol, NOW) === "blocked").sort();
  assert.deepEqual(byGate, ["NEW1", "SHRT"]);
  assert.deepEqual(blockedSymbols(db, NOW, 300), { symbols: byGate, total: 2 });
});

test("the blocked list is sorted alphabetically, and over the cap it keeps the newest and still gives the true total", () => {
  const db = memory();
  addUnsupported(db, "ZZZ", "2026-11-05T18:00:00Z");
  addUnsupported(db, "AAA", "2026-11-05T17:00:00Z");
  addUnsupported(db, "MMM", "2026-11-05T18:30:00Z");
  addUnsupported(db, "CCC", "2026-11-02T10:00:00Z");
  assert.deepEqual(blockedSymbols(db, NOW, 300), { symbols: ["AAA", "CCC", "MMM", "ZZZ"], total: 4 });
  assert.deepEqual(blockedSymbols(db, NOW, 2), { symbols: ["MMM", "ZZZ"], total: 4 });
  assert.deepEqual(blockedSymbols(db, NOW, 0), { symbols: [], total: 4 });
});

test("an empty blacklist gives an empty list", () => {
  assert.deepEqual(blockedSymbols(memory(), NOW, 300), { symbols: [], total: 0 });
});
