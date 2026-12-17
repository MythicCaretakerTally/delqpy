// free signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { CLEANUP_DEFAULTS, runCleanup, staleSentimentStocks, TASKS, worldOnlyStocks } from "../src/db/cleanup.ts";
import type { CleanupOptions, CleanupTask } from "../src/db/cleanup.ts";
import { addSentiment, addStock, addWorld, all, event, memory } from "./helpers/association.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

let sink: Sink;
before(async () => {
  sink = await startSink();
});
after(() => sink.close());

const NOW = new Date("2026-11-10T16:00:00Z");
const LIVE: CleanupOptions = { dryRun: false, worldRuns: 10, sentimentRuns: 60, maxDeletes: 20 };
const DRY: CleanupOptions = { ...LIVE, dryRun: true };
const pad = (n: number) => String(n).padStart(2, "0");
type Sections = Partial<Record<"breaking" | "current" | "pending" | "resolved" | "unverified", string[]>>;

// World runs w01 (oldest) to wNN (newest), one hour apart. `content` says which event ids are in which section of which run (by number).
function worldRuns(db: DatabaseSync, count: number, content: Record<number, Sections> = {}): void {
  for (let n = 1; n <= count; n++) {
    const sections = Object.fromEntries(Object.entries(content[n] ?? {}).map(([section, ids]) => [section, Object.fromEntries(ids.map((id) => [id, event(id)]))]));
    addWorld(db, `w${pad(n)}`, `2026-11-09T${pad(n)}:00:00Z`, sections);
  }
}
// A world-only stock: no sentiment, pointing at these events.
const worldOnly = (db: DatabaseSync, symbol: string, ...ids: string[]) => addStock(db, symbol, { runs: [], pointers: ids.map((id) => ({ id, run: "w01" })) });
const symbols = (db: DatabaseSync) => all(db, "SELECT symbol FROM stocks ORDER BY symbol").map((row) => row.symbol);
const logsAfter = async (before: number) => {
  await sink.settle();
  return sink.logs().slice(before);
};
const errorsAfter = async (before: number) => {
  await sink.settle();
  return sink.errors().slice(before);
};

// ---- the rule

test("the defaults are the planned ones", () => {
  assert.deepEqual(CLEANUP_DEFAULTS, { dryRun: false, worldRuns: 10, sentimentRuns: 60, maxDeletes: 20 });
  assert.deepEqual(TASKS.map((task) => task.name), ["stock", "sentiment"]);
});

test("a world-only stock goes when none of its events is in the 10 newest runs: the 10th newest keeps it, the 11th does not", () => {
  const db = memory();
  worldRuns(db, 12, { 12: { current: ["e-new"] }, 3: { current: ["e-tenth"] }, 2: { current: ["e-eleventh"] } });
  worldOnly(db, "NEWEST", "e-new");
  worldOnly(db, "TENTH", "e-tenth");
  worldOnly(db, "ELEVENTH", "e-eleventh");
  worldOnly(db, "NEVER", "e-in-no-run");
  const result = worldOnlyStocks(db, LIVE);
  assert.deepEqual(result, { symbols: ["ELEVENTH", "NEVER"], waiting: 0 });
  assert.deepEqual(symbols(db), ["NEWEST", "TENTH"]);
});

test("an event in any section of a recent run counts as a mention, including unverified and resolved", () => {
  const db = memory();
  worldRuns(db, 10, { 10: { unverified: ["e-unverified"], breaking: ["e-breaking"] }, 5: { resolved: ["e-resolved"], pending: ["e-pending"], current: ["e-current"] } });
  for (const id of ["e-unverified", "e-breaking", "e-resolved", "e-pending", "e-current"]) worldOnly(db, id.replace("e-", "").toUpperCase(), id);
  worldOnly(db, "STALE", "e-old");
  assert.deepEqual(worldOnlyStocks(db, LIVE).symbols, ["STALE"]);
  assert.deepEqual(symbols(db), ["BREAKING", "CURRENT", "PENDING", "RESOLVED", "UNVERIFIED"]);
});

test("one fresh pointer keeps the row, all stale pointers delete it", () => {
  const db = memory();
  worldRuns(db, 10, { 10: { current: ["e-fresh"] } });
  worldOnly(db, "MIXED", "e-old-1", "e-fresh", "e-old-2");
  worldOnly(db, "ALLSTALE", "e-old-1", "e-old-2");
  assert.deepEqual(worldOnlyStocks(db, LIVE).symbols, ["ALLSTALE"]);
  assert.deepEqual(symbols(db), ["MIXED"]);
});

test("a stock with any sentiment is never touched, however stale its events, and neither is a stock with no pointers", () => {
  const db = memory();
  worldRuns(db, 10);
  addStock(db, "SENTIMENT", { runs: ["s1"], pointers: [{ id: "e-old", run: "w01" }] });
  addStock(db, "NOTHING", { runs: [], pointers: [] });
  worldOnly(db, "GONE", "e-old");
  assert.deepEqual(worldOnlyStocks(db, LIVE).symbols, ["GONE"]);
  assert.deepEqual(symbols(db), ["NOTHING", "SENTIMENT"]);
});

test("with fewer stored runs than the window nothing is deleted", () => {
  const db = memory();
  worldRuns(db, 9);
  worldOnly(db, "STALE", "e-old");
  assert.deepEqual(worldOnlyStocks(db, LIVE), { symbols: [], waiting: 0 });
  assert.deepEqual(worldOnlyStocks(memory(), LIVE), { symbols: [], waiting: 0 }, "an empty database too");
  assert.deepEqual(symbols(db), ["STALE"]);
});

test("the rule counts runs: one more run moves the window, with no clock involved", () => {
  const db = memory();
  worldRuns(db, 10, { 1: { current: ["e-oldest"] } });
  worldOnly(db, "OLDEST", "e-oldest");
  assert.deepEqual(worldOnlyStocks(db, DRY).symbols, [], "the oldest of the 10 newest runs");
  assert.deepEqual(worldOnlyStocks(db, DRY).symbols, [], "asked again with no new run: the same answer");
  addWorld(db, "w11", "2026-11-09T11:00:00Z", {});
  assert.deepEqual(worldOnlyStocks(db, DRY).symbols, ["OLDEST"], "w01 is now the 11th newest");
});

test("a pointer list that cannot be read is left alone", () => {
  const db = memory();
  worldRuns(db, 10);
  addStock(db, "ODD1", { runs: [], pointers: [{ run: "w01" }] });
  addStock(db, "ODD2", { runs: [], pointers: [{ id: 7, run: "w01" }] });
  worldOnly(db, "STALE", "e-old");
  assert.deepEqual(worldOnlyStocks(db, LIVE).symbols, ["STALE"]);
  assert.deepEqual(symbols(db), ["ODD1", "ODD2"]);
});

// ---- the limit, the re-check, atomicity

test("at most 20 rows go per run, the first 20 alphabetically, and the rest are reported as waiting and go next time", () => {
  const db = memory();
  worldRuns(db, 10);
  const names = Array.from({ length: 25 }, (_, i) => `S${pad(i + 1)}`);
  for (const name of [...names].reverse()) worldOnly(db, name, "e-old");
  const first = worldOnlyStocks(db, LIVE);
  assert.deepEqual(first.symbols, names.slice(0, 20));
  assert.equal(first.waiting, 5);
  assert.deepEqual(symbols(db), names.slice(20));
  assert.deepEqual(worldOnlyStocks(db, LIVE), { symbols: names.slice(20), waiting: 0 });
  assert.deepEqual(symbols(db), []);
  assert.deepEqual(worldOnlyStocks(db, { ...LIVE, maxDeletes: 2 }), { symbols: [], waiting: 0 });
});

test("a row that gained sentiment, or whose pointers changed, between the read and the delete survives", () => {
  const db = memory();
  worldRuns(db, 10, { 10: { current: ["e-new"] } });
  worldOnly(db, "PLAIN", "e-old");
  worldOnly(db, "RACER", "e-old");
  worldOnly(db, "CHANGED", "e-old");
  const real = db.prepare.bind(db);
  (db as Loose).prepare = (sql: string) => {
    if (sql.startsWith("SELECT sentiment_runs AS runs")) {
      real("UPDATE stocks SET sentiment_runs = json_array('s9') WHERE symbol = 'RACER'").run();
      real("UPDATE stocks SET associated_world_events = ? WHERE symbol = 'CHANGED'").run(JSON.stringify([{ id: "e-new", run: "w10" }]));
    }
    return real(sql);
  };
  const result = worldOnlyStocks(db, LIVE);
  assert.deepEqual(result.symbols, ["PLAIN"]);
  assert.deepEqual(symbols(db), ["CHANGED", "RACER"]);
});

test("if a delete fails part way, no row is deleted and the connection still works", () => {
  const db = memory();
  worldRuns(db, 10);
  worldOnly(db, "AAA", "e-old");
  worldOnly(db, "BBB", "e-old");
  worldOnly(db, "CCC", "e-old");
  db.exec("CREATE TRIGGER boom BEFORE DELETE ON stocks WHEN OLD.symbol = 'BBB' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => worldOnlyStocks(db, LIVE), /boom/);
  assert.deepEqual(symbols(db), ["AAA", "BBB", "CCC"]);
  db.exec("DROP TRIGGER boom");
  assert.deepEqual(worldOnlyStocks(db, LIVE).symbols, ["AAA", "BBB", "CCC"]);
});

test("a dry run reports the same list and deletes nothing", () => {
  const db = memory();
  worldRuns(db, 10, { 10: { current: ["e-new"] } });
  worldOnly(db, "FRESH", "e-new");
  worldOnly(db, "STALE", "e-old");
  assert.deepEqual(worldOnlyStocks(db, DRY), { symbols: ["STALE"], waiting: 0 });
  assert.deepEqual(symbols(db), ["FRESH", "STALE"]);
  assert.deepEqual(worldOnlyStocks(db, LIVE).symbols, ["STALE"]);
});

// ---- the run and its log lines

test("a run that deletes logs one line listing every symbol, and the stocks are gone", async () => {
  const db = memory();
  worldRuns(db, 10);
  worldOnly(db, "BBB", "e-old");
  worldOnly(db, "AAA", "e-old");
  await sink.settle();
  const before = sink.logs().length;
  assert.equal(runCleanup(db, NOW), "done");
  assert.deepEqual(await logsAfter(before), ["stock cleanup: deleted 2 world-only stocks, none of their events in the last 10 world runs (AAA, BBB)"]);
  assert.deepEqual(symbols(db), []);
});

test("one stock is written in the singular, and rows over the limit are mentioned", async () => {
  const db = memory();
  worldRuns(db, 10);
  worldOnly(db, "ONLY", "e-old");
  await sink.settle();
  let before = sink.logs().length;
  runCleanup(db, NOW);
  assert.deepEqual(await logsAfter(before), ["stock cleanup: deleted 1 world-only stock, none of their events in the last 10 world runs (ONLY)"]);

  const many = memory();
  worldRuns(many, 10);
  for (const name of ["A1", "A2", "A3"]) worldOnly(many, name, "e-old");
  before = sink.logs().length;
  runCleanup(many, NOW, { maxDeletes: 2 });
  assert.deepEqual(await logsAfter(before), ["stock cleanup: deleted 2 world-only stocks, none of their events in the last 10 world runs (A1, A2) | 1 more wait for the next run"]);
});

test("a dry run says 'would delete' and deletes nothing; a run with nothing to delete says nothing", async () => {
  const db = memory();
  worldRuns(db, 10);
  worldOnly(db, "STALE", "e-old");
  await sink.settle();
  let before = sink.logs().length;
  assert.equal(runCleanup(db, NOW, { dryRun: true }), "done");
  assert.deepEqual(await logsAfter(before), ["stock cleanup (dry run): would delete 1 world-only stock, none of their events in the last 10 world runs (STALE)"]);
  assert.deepEqual(symbols(db), ["STALE"]);
  runCleanup(db, NOW);
  await sink.settle();
  before = sink.logs().length;
  assert.equal(runCleanup(db, NOW), "done");
  assert.deepEqual(await logsAfter(before), []);
});

test("a task that throws is one error line and 'failed', and the other tasks still run", async () => {
  const db = memory();
  let ranSecond = 0;
  const tasks: CleanupTask[] = [
    { name: "first", run: () => { throw new Error("it broke"); }, line: () => "never" },
    { name: "second", run: () => { ranSecond++; return { symbols: ["X"], waiting: 0 }; }, line: (result) => `second did ${result.symbols.join(",")}` },
  ];
  await sink.settle();
  const logsBefore = sink.logs().length;
  const errorsBefore = sink.errors().length;
  assert.equal(runCleanup(db, NOW, {}, tasks), "failed");
  assert.equal(ranSecond, 1);
  assert.deepEqual(await logsAfter(logsBefore), ["second did X"]);
  const errors = await errorsAfter(errorsBefore);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /first cleanup failed, it will be tried again: Error: it broke/);
});

// ---- the second task: stocks the sentiment researcher stopped reporting

// Sentiment runs s001 (oldest) to sNNN (newest), one minute apart, with no signals: only their order matters to the cleanup.
function sentimentRuns(db: DatabaseSync, count: number): void {
  for (let n = 1; n <= count; n++) addSentiment(db, `s${String(n).padStart(3, "0")}`, `${new Date(Date.UTC(2026, 10, 9, 0, n)).toISOString().slice(0, 19)}Z`, {});
}
// A stock sentiment reported in these runs (newest first), pointing at these events.
const reported = (db: DatabaseSync, symbol: string, runs: string[], ...ids: string[]) => addStock(db, symbol, { runs, pointers: ids.map((id) => ({ id, run: "w01" })) });
// 70 sentiment runs (the 60 newest are s011 to s070) and 10 world runs with e-live in the newest.
function both(db: DatabaseSync): void {
  sentimentRuns(db, 70);
  worldRuns(db, 10, { 10: { current: ["e-live"] } });
}

test("a stock goes when none of its runs is among the 60 newest sentiment runs: the 60th newest keeps it, the 61st does not", () => {
  const db = memory();
  both(db);
  reported(db, "SIXTIETH", ["s011"]);
  reported(db, "SIXTYFIRST", ["s010"]);
  reported(db, "ANYONE", ["s009", "s069", "s001"]);
  reported(db, "NEWEST", ["s070", "s069"]);
  reported(db, "ALLOLD", ["s009", "s001"]);
  assert.deepEqual(staleSentimentStocks(db, LIVE), { symbols: ["ALLOLD", "SIXTYFIRST"], waiting: 0 });
  assert.deepEqual(symbols(db), ["ANYONE", "NEWEST", "SIXTIETH"]);
});

test("a live world event keeps a stale sentiment stock; stale, missing or no event pointers do not", () => {
  const db = memory();
  both(db);
  reported(db, "LIVE", ["s001"], "e-old", "e-live");
  reported(db, "STALEPTR", ["s001"], "e-old");
  reported(db, "MISSINGPTR", ["s001"], "e-in-no-run");
  reported(db, "NOPTR", ["s001"]);
  assert.deepEqual(staleSentimentStocks(db, LIVE).symbols, ["MISSINGPTR", "NOPTR", "STALEPTR"]);
  assert.deepEqual(symbols(db), ["LIVE"]);
  const sections = memory();
  sentimentRuns(sections, 70);
  worldRuns(sections, 10, { 10: { unverified: ["e-u"] }, 4: { resolved: ["e-r"], pending: ["e-p"] } });
  for (const id of ["e-u", "e-r", "e-p"]) reported(sections, id.toUpperCase(), ["s001"], id);
  assert.deepEqual(staleSentimentStocks(sections, LIVE).symbols, [], "an event in any section of a recent world run counts");
});

test("a world-only stock and a recently reported stock are not touched by this task", () => {
  const db = memory();
  both(db);
  worldOnly(db, "WORLDONLY", "e-old");
  reported(db, "RECENT", ["s070"], "e-old");
  reported(db, "STALE", ["s001"], "e-old");
  assert.deepEqual(staleSentimentStocks(db, LIVE).symbols, ["STALE"]);
  assert.deepEqual(symbols(db), ["RECENT", "WORLDONLY"]);
});

test("with fewer than 60 sentiment runs, fewer than 10 world runs, or none, nothing is deleted", () => {
  const fewSentiment = memory();
  sentimentRuns(fewSentiment, 59);
  worldRuns(fewSentiment, 10);
  reported(fewSentiment, "OLD", ["s001"]);
  assert.deepEqual(staleSentimentStocks(fewSentiment, LIVE), { symbols: [], waiting: 0 });
  const fewWorld = memory();
  sentimentRuns(fewWorld, 70);
  worldRuns(fewWorld, 9);
  reported(fewWorld, "OLD", ["s001"]);
  assert.deepEqual(staleSentimentStocks(fewWorld, LIVE), { symbols: [], waiting: 0 });
  assert.deepEqual(staleSentimentStocks(memory(), LIVE), { symbols: [], waiting: 0 });
  assert.deepEqual([symbols(fewSentiment), symbols(fewWorld)], [["OLD"], ["OLD"]]);
});

test("a row whose run list or pointer list cannot be read is left alone", () => {
  const db = memory();
  both(db);
  addStock(db, "BADRUNS", { runs: [7 as unknown as string], pointers: [] });
  addStock(db, "BADPTR", { runs: ["s001"], pointers: [{ run: "w01" }] });
  reported(db, "STALE", ["s001"]);
  assert.deepEqual(staleSentimentStocks(db, LIVE).symbols, ["STALE"]);
  assert.deepEqual(symbols(db), ["BADPTR", "BADRUNS"]);
});

test("at most 20 stale sentiment stocks go per run, the first 20 alphabetically, and the rest are reported as waiting", () => {
  const db = memory();
  both(db);
  const names = Array.from({ length: 23 }, (_, i) => `T${pad(i + 1)}`);
  for (const name of [...names].reverse()) reported(db, name, ["s001"]);
  const first = staleSentimentStocks(db, LIVE);
  assert.deepEqual(first.symbols, names.slice(0, 20));
  assert.equal(first.waiting, 3);
  assert.deepEqual(staleSentimentStocks(db, LIVE), { symbols: names.slice(20), waiting: 0 });
  assert.deepEqual(symbols(db), []);
});

test("a stock that sentiment reports, or whose pointers change, between the read and the delete survives", () => {
  const db = memory();
  both(db);
  reported(db, "PLAIN", ["s001"]);
  reported(db, "RACER", ["s001"]);
  reported(db, "CHANGED", ["s001"], "e-old");
  const real = db.prepare.bind(db);
  (db as Loose).prepare = (sql: string) => {
    if (sql.startsWith("SELECT sentiment_runs AS runs")) {
      real("UPDATE stocks SET sentiment_runs = json_array('s070', 's001') WHERE symbol = 'RACER'").run();
      real("UPDATE stocks SET associated_world_events = ? WHERE symbol = 'CHANGED'").run(JSON.stringify([{ id: "e-live", run: "w10" }]));
    }
    return real(sql);
  };
  assert.deepEqual(staleSentimentStocks(db, LIVE).symbols, ["PLAIN"]);
  assert.deepEqual(symbols(db), ["CHANGED", "RACER"]);
});

test("if a delete fails part way, no stale sentiment stock is deleted", () => {
  const db = memory();
  both(db);
  for (const name of ["AAA", "BBB", "CCC"]) reported(db, name, ["s001"]);
  db.exec("CREATE TRIGGER boom BEFORE DELETE ON stocks WHEN OLD.symbol = 'BBB' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => staleSentimentStocks(db, LIVE), /boom/);
  assert.deepEqual(symbols(db), ["AAA", "BBB", "CCC"]);
  db.exec("DROP TRIGGER boom");
  assert.deepEqual(staleSentimentStocks(db, LIVE).symbols, ["AAA", "BBB", "CCC"]);
});

test("the second task counts runs: asked twice it answers the same, and one more sentiment run moves the window by one", () => {
  const db = memory();
  both(db);
  reported(db, "EDGE", ["s011"]);
  assert.deepEqual(staleSentimentStocks(db, DRY).symbols, []);
  assert.deepEqual(staleSentimentStocks(db, DRY).symbols, [], "no new run, same answer");
  addSentiment(db, "s071", "2026-11-09T01:11:00Z", {});
  assert.deepEqual(staleSentimentStocks(db, DRY).symbols, ["EDGE"], "s011 is now the 61st newest");
  assert.deepEqual(symbols(db), ["EDGE"], "a dry run deletes nothing");
});

test("one cleanup run deletes a world-only stock and a stale sentiment stock, with two Slack lines in order", async () => {
  const db = memory();
  both(db);
  worldOnly(db, "WORLDGONE", "e-old");
  reported(db, "SENTGONE", ["s001"]);
  reported(db, "KEEP", ["s070"]);
  await sink.settle();
  const before = sink.logs().length;
  assert.equal(runCleanup(db, NOW), "done");
  assert.deepEqual(await logsAfter(before), [
    "stock cleanup: deleted 1 world-only stock, none of their events in the last 10 world runs (WORLDGONE)",
    "sentiment cleanup: deleted 1 stale sentiment stock, not in the last 60 sentiment runs and none of their events in the last 10 world runs (SENTGONE)",
  ]);
  assert.deepEqual(symbols(db), ["KEEP"]);
});

test("the sentiment line says 'would delete' in a dry run, mentions rows over the limit, and is absent when nothing is stale", async () => {
  const db = memory();
  both(db);
  for (const name of ["A1", "A2", "A3"]) reported(db, name, ["s001"]);
  await sink.settle();
  let before = sink.logs().length;
  runCleanup(db, NOW, { dryRun: true, maxDeletes: 2 });
  assert.deepEqual(await logsAfter(before), ["sentiment cleanup (dry run): would delete 2 stale sentiment stocks, not in the last 60 sentiment runs and none of their events in the last 10 world runs (A1, A2) | 1 more wait for the next run"]);
  assert.deepEqual(symbols(db), ["A1", "A2", "A3"]);
  runCleanup(db, NOW);
  await sink.settle();
  before = sink.logs().length;
  runCleanup(db, NOW);
  assert.deepEqual(await logsAfter(before), []);
});

test("a first task that throws does not stop the sentiment task", async () => {
  const db = memory();
  both(db);
  reported(db, "SENTGONE", ["s001"]);
  const tasks: CleanupTask[] = [{ name: "first", run: () => { throw new Error("it broke"); }, line: () => "never" }, TASKS[1]!];
  await sink.settle();
  const errorsBefore = sink.errors().length;
  assert.equal(runCleanup(db, NOW, {}, tasks), "failed");
  assert.deepEqual(symbols(db), [], "the second task still ran");
  assert.equal((await errorsAfter(errorsBefore)).length, 1);
});

type Loose = any;
