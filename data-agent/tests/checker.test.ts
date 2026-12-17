// free signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { CHECKER_TOOL, DB_SCHEMA_FILE } from "../src/config.ts";
import { createCheckerJob } from "../src/coinbase/checker.ts";
import type { ClaudeRun } from "../src/coinbase/claude.ts";
import { applyVerdicts, pendingSymbols } from "../src/coinbase/store.ts";
import { parseCheckStream, verdictOf } from "../src/coinbase/stream.ts";
import type { SymbolResult } from "../src/coinbase/stream.ts";
import { openDatabase } from "../src/db/database.ts";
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
const one = (db: DatabaseSync, sql: string, ...args: any[]): Loose => ({ ...(db.prepare(sql).get(...args) as Loose) });
const NOW = new Date("2026-11-06T15:00:00Z");

// ---- streams: the recorded real one, and small made-up ones

const recorded = readFileSync(new URL("./fixtures/check-stream.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean);
const recordedSymbols = recorded
  .flatMap((line) => (JSON.parse(line) as Loose).message?.content ?? [])
  .filter((block: Loose) => block.type === "tool_use")
  .map((block: Loose) => String(block.input.product_id).replace(/-USD$/, ""));

type Outcome = "ok" | "unsupported" | "unknown-product" | "rate" | "none";
const ERRORS: Record<string, string> = {
  unsupported: "coinbase_products_get failed: the requested product or currency is not supported for trading on this domain (request id: 3dbb6ec0-628f-4b84-ada1-73a3d1782c37)",
  "unknown-product": "coinbase_products_get failed: Product 3f85169591ed42883f5d926f2b3ab3845d3644e789fb26acab58c8a5dadefc3b not supported (request id: a12b6e5e-ba25-497d-b070-72ebbadb08fb)",
  rate: "coinbase_products_get failed: rate limit exceeded, try again later",
};
const expectedVerdict = (outcome: Outcome) => (outcome === "ok" ? true : outcome === "unsupported" || outcome === "unknown-product" ? false : null);

function streamFor(outcomes: Record<string, Outcome>, extra: { connected?: boolean; answer?: unknown; resultText?: string; isError?: boolean; cost?: number } = {}): string[] {
  const lines: Loose[] = [{ type: "system", subtype: "init", mcp_servers: [{ name: "coinbase", status: extra.connected === false ? "needs-auth" : "connected" }] }];
  for (const [symbol, outcome] of Object.entries(outcomes)) {
    lines.push({ type: "assistant", message: { content: [{ type: "tool_use", id: `id-${symbol}`, name: CHECKER_TOOL, input: { product_id: `${symbol}-USD`, product_type: "EQUITY" } }] } });
    if (outcome === "none") continue;
    const content = outcome === "ok" ? [{ type: "text", text: JSON.stringify({ product_id: `${symbol}-USD`, product_type: "EQUITY" }) }] : [{ type: "text", text: ERRORS[outcome] }];
    lines.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `id-${symbol}`, is_error: outcome !== "ok", content }] } });
  }
  const answer = extra.answer ?? Object.entries(outcomes).map(([symbol, outcome]) => ({ symbol, supported: expectedVerdict(outcome), evidence: "x" }));
  lines.push({ type: "result", subtype: extra.isError ? "error_during_execution" : "success", is_error: extra.isError === true, result: extra.resultText ?? JSON.stringify(answer), total_cost_usd: extra.cost ?? 0.007 });
  return lines.map((line) => JSON.stringify(line));
}
const claudeRun = (lines: string[], over: Partial<ClaudeRun> = {}): ClaudeRun => ({ lines, exitCode: 0, timedOut: false, aborted: false, spawnError: undefined, ...over });
const verdicts = (stream: ReturnType<typeof parseCheckStream>) => Object.fromEntries([...stream.results].map(([symbol, result]) => [symbol, result.verdict]));

// ---- the stream parser

test("the recorded real stream gives the verdicts from the tool results, with a clean cross-check", () => {
  const parsed = parseCheckStream(recorded, recordedSymbols);
  assert.equal(parsed.connected, true);
  assert.equal(recordedSymbols.length, 20);
  const unsupported = [...parsed.results].filter(([, r]) => r.verdict === false).map(([symbol]) => symbol).sort();
  assert.deepEqual(unsupported, ["ELPW", "EZGO", "LABT", "SCAG"]);
  assert.equal([...parsed.results].filter(([, r]) => r.verdict === true).length, 16);
  assert.equal(parsed.results.get("NVDA")?.evidence, "ok");
  assert.match(parsed.results.get("SCAG")?.evidence ?? "", /Product 3f85.* not supported$/);
  assert.match(parsed.results.get("LABT")?.evidence ?? "", /not supported for trading on this domain$/);
  assert.doesNotMatch(parsed.results.get("LABT")?.evidence ?? "", /request id/);
  assert.deepEqual(parsed.disagreements, []);
  assert.equal(typeof parsed.costUsd, "number");
  assert.equal(parsed.failure, undefined);
});

test("both Coinbase wordings of 'not supported' mean unsupported, any other failure means unknown", () => {
  assert.deepEqual(verdictOf("X-USD", true, ERRORS.unsupported!), { verdict: false, evidence: "coinbase_products_get failed: the requested product or currency is not supported for trading on this domain" });
  assert.equal(verdictOf("X-USD", true, ERRORS["unknown-product"]!).verdict, false);
  assert.equal(verdictOf("X-USD", true, ERRORS.rate!).verdict, null);
  assert.equal(verdictOf("X-USD", true, "authentication failed: please sign in again").verdict, null);
  assert.equal(verdictOf("X-USD", false, JSON.stringify({ product_id: "X-USD" })).verdict, true);
  assert.equal(verdictOf("X-USD", false, JSON.stringify({ product_id: "OTHER-USD" })).verdict, null);
  assert.equal(verdictOf("X-USD", false, "not json at all").verdict, null);
});

test("a missing call, a missing result and a failed call are unknown and touch no other symbol", () => {
  const lines = streamFor({ AAA: "ok", BBB: "none", CCC: "rate", DDD: "unsupported" });
  const parsed = parseCheckStream(lines, ["AAA", "BBB", "CCC", "DDD", "EEE"]);
  assert.deepEqual(verdicts(parsed), { AAA: true, BBB: null, CCC: null, DDD: false, EEE: null });
  assert.equal(parsed.results.get("BBB")?.evidence, "no result");
  assert.equal(parsed.results.get("EEE")?.evidence, "no result");
  assert.match(parsed.results.get("CCC")?.evidence ?? "", /rate limit/);
});

test("results are matched to calls by id, so their order does not matter", () => {
  const lines = streamFor({ FFF: "ok", GGG: "unsupported" });
  const events = lines.map((line) => JSON.parse(line) as Loose);
  const reordered = [events[0], events[1], events[3], events[2], events[4]].map((event) => JSON.stringify(event));
  assert.deepEqual(verdicts(parseCheckStream(reordered, ["FFF", "GGG"])), { FFF: true, GGG: false });
});

test("a symbol asked twice is supported if any answer was a success", () => {
  const first = streamFor({ HHH: "rate" });
  const second = streamFor({ HHH: "ok" }).map((line) => line.replaceAll("id-HHH", "id-HHH-2"));
  const lines = [...first.slice(0, 3), ...second.slice(1, 3), first[3]!];
  assert.equal(parseCheckStream(lines, ["HHH"]).results.get("HHH")?.verdict, true);
});

test("a connector that is not connected, and a stream with no init event, are reported", () => {
  assert.equal(parseCheckStream(streamFor({ AAA: "none" }, { connected: false }), ["AAA"]).connected, false);
  assert.equal(parseCheckStream(streamFor({ AAA: "ok" }).slice(1), ["AAA"]).connected, undefined);
});

test("the model's own answer is only a cross-check: disagreements are listed, the tool results stay", () => {
  const wrong = streamFor({ AAA: "ok", BBB: "unsupported" }, { answer: [{ symbol: "AAA", supported: true }, { symbol: "BBB", supported: true }] });
  const parsed = parseCheckStream(wrong, ["AAA", "BBB"]);
  assert.deepEqual(verdicts(parsed), { AAA: true, BBB: false });
  assert.deepEqual(parsed.disagreements, ["BBB: the model said true, the tool results say false"]);
  const missing = parseCheckStream(streamFor({ AAA: "ok", BBB: "ok" }, { answer: [{ symbol: "AAA", supported: true }] }), ["AAA", "BBB"]);
  assert.deepEqual(missing.disagreements, ["BBB: the model's answer has no entry"]);
  const prose = parseCheckStream(streamFor({ AAA: "ok" }, { resultText: "All good, AAA is supported." }), ["AAA"]);
  assert.deepEqual(prose.disagreements, ["the model's final answer is not a JSON array"]);
  assert.equal(prose.results.get("AAA")?.verdict, true);
});

test("a run whose final event is an error keeps its text as the failure", () => {
  const parsed = parseCheckStream(streamFor({ AAA: "none" }, { isError: true, resultText: "Invalid API key. Please run /login" }), ["AAA"]);
  assert.equal(parsed.failure, "Invalid API key. Please run /login");
  assert.deepEqual(parsed.disagreements, []);
});

// ---- the database side

const addStock = (db: DatabaseSync, symbol: string, createdAt: string) => db.prepare("INSERT INTO stocks (symbol, created_at, updated_at) VALUES (?, ?, ?)").run(symbol, createdAt, createdAt);
const result = (verdict: boolean | null, evidence = "x"): SymbolResult => ({ verdict, evidence });

test("pendingSymbols returns the unchecked stocks oldest first, up to the limit, without the skipped ones", () => {
  const db = memory();
  addStock(db, "CCC", "2026-11-05T10:00:00Z");
  addStock(db, "AAA", "2026-11-05T12:00:00Z");
  addStock(db, "BBB", "2026-11-05T12:00:00Z");
  addStock(db, "DDD", "2026-11-05T09:00:00Z");
  db.exec("UPDATE stocks SET coinbase_supported = 1 WHERE symbol = 'DDD'");
  assert.deepEqual(pendingSymbols(db, 10), ["CCC", "AAA", "BBB"]);
  assert.deepEqual(pendingSymbols(db, 2), ["CCC", "AAA"]);
  assert.deepEqual(pendingSymbols(db, 10, new Set(["CCC"])), ["AAA", "BBB"]);
});

test("applyVerdicts: supported is flagged, unsupported is blacklisted and its stock row deleted, unknown changes nothing", () => {
  const db = memory();
  for (const symbol of ["OKK", "NOO", "UNK"]) addStock(db, symbol, "2026-11-05T10:00:00Z");
  const applied = applyVerdicts(db, new Map([["OKK", result(true, "ok")], ["NOO", result(false, "not supported here")], ["UNK", result(null, "rate limit")]]), NOW);
  assert.deepEqual(applied, { supported: ["OKK"], unsupported: ["NOO"], unknown: ["UNK"] });
  assert.deepEqual(all(db, "SELECT symbol, coinbase_supported AS c, updated_at FROM stocks ORDER BY symbol"), [
    { symbol: "OKK", c: 1, updated_at: "2026-11-06T15:00:00Z" },
    { symbol: "UNK", c: null, updated_at: "2026-11-05T10:00:00Z" },
  ]);
  assert.deepEqual(all(db, "SELECT * FROM unsupported_symbols"), [{ symbol: "NOO", checked_at: "2026-11-06T15:00:00Z", reason: "not supported here" }]);
});

test("applyVerdicts only touches stocks that are still unchecked", () => {
  const db = memory();
  addStock(db, "DONE", "2026-11-05T10:00:00Z");
  db.exec("UPDATE stocks SET coinbase_supported = 1");
  const applied = applyVerdicts(db, new Map([["DONE", result(false)], ["GONE", result(false)]]), NOW);
  assert.deepEqual(applied, { supported: [], unsupported: [], unknown: [] });
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM stocks").n, 1);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM unsupported_symbols").n, 0);
});

test("a symbol found supported again on a re-check leaves the blacklist; one still unsupported has its entry refreshed", () => {
  const db = memory();
  db.prepare("INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES ('BACK', '2026-09-01T00:00:00Z', 'old'), ('STILL', '2026-09-01T00:00:00Z', 'old')").run();
  addStock(db, "BACK", "2026-11-06T10:00:00Z");
  addStock(db, "STILL", "2026-11-06T10:00:00Z");
  applyVerdicts(db, new Map([["BACK", result(true, "ok")], ["STILL", result(false, "still not supported")]]), NOW);
  assert.deepEqual(all(db, "SELECT * FROM unsupported_symbols"), [{ symbol: "STILL", checked_at: "2026-11-06T15:00:00Z", reason: "still not supported" }]);
  assert.deepEqual(all(db, "SELECT symbol FROM stocks").map((r) => r.symbol), ["BACK"]);
});

test("if saving fails part way, nothing from that batch is kept", () => {
  const db = memory();
  addStock(db, "FIRST", "2026-11-05T10:00:00Z");
  addStock(db, "BAD", "2026-11-05T10:00:00Z");
  db.exec("CREATE TRIGGER stop_bad BEFORE DELETE ON stocks WHEN OLD.symbol = 'BAD' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => applyVerdicts(db, new Map([["FIRST", result(true, "ok")], ["BAD", result(false, "no")]]), NOW), /boom/);
  assert.equal(one(db, "SELECT coinbase_supported AS c FROM stocks WHERE symbol = 'FIRST'").c, null);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM unsupported_symbols").n, 0);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM stocks").n, 2);
});

// ---- the job

const MINUTE = 60_000;
const START = Date.parse("2026-11-06T15:00:00Z");

function jobSetup(symbols: string[], options: Loose = {}) {
  const db = memory();
  symbols.forEach((symbol, index) => addStock(db, symbol, `2026-11-05T10:${String(index).padStart(2, "0")}:00Z`));
  const calls: string[][] = [];
  const uploads: { key: string; text: string }[] = [];
  const recovered: { key: string; text: string }[] = [];
  const state = {
    clock: START,
    next: (asked: string[]): Promise<ClaudeRun> | ClaudeRun => claudeRun(streamFor(Object.fromEntries(asked.map((s) => [s, "ok" as Outcome])))),
    upload: (async () => ({ ok: true })) as (key: string, text: string, signal?: AbortSignal) => Promise<{ ok: true } | { ok: false; error: string }>,
    recoveryFails: false,
  };
  const job = createCheckerJob({
    db,
    now: () => new Date(state.clock),
    runCheck: async (asked) => {
      calls.push(asked);
      return state.next(asked);
    },
    upload: async (key, text, signal) => {
      uploads.push({ key, text });
      return state.upload(key, text, signal);
    },
    saveRecovery: async (key, text) => {
      if (state.recoveryFails) throw new Error("disk full");
      recovered.push({ key, text });
      return `/recovery/${key}`;
    },
    options: { pollMs: 30_000, ...options },
  });
  const tick = async (advanceMs = 0) => {
    state.clock += advanceMs;
    job.tick(new Date(state.clock));
    await job.wait();
    await sink.settle();
  };
  return { db, calls, uploads, recovered, state, job, tick };
}
const errorsWith = (word: string) => sink.errors().filter((line) => line.includes(word));

test("the job takes the oldest 20 unchecked stocks first, then the rest on the next poll", async () => {
  const symbols = Array.from({ length: 25 }, (_, i) => `A${String.fromCharCode(65 + i)}J`);
  const { db, calls, tick } = jobSetup(symbols);
  await tick();
  assert.deepEqual(calls[0], symbols.slice(0, 20));
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM stocks WHERE coinbase_supported = 1").n, 20);
  await tick(10_000);
  assert.equal(calls.length, 1);
  await tick(30_000);
  assert.deepEqual(calls[1], symbols.slice(20));
  await tick(60_000);
  assert.equal(calls.length, 2);
});

test("it logs one line with the counts and applies supported and unsupported results", async () => {
  const { db, state, tick } = jobSetup(["OKA", "BADA", "RATA"]);
  state.next = () => claudeRun(streamFor({ OKA: "ok", BADA: "unsupported", RATA: "rate" }, { cost: 0.0071 }));
  const before = sink.logs().length;
  await tick();
  assert.deepEqual(all(db, "SELECT symbol, coinbase_supported AS c FROM stocks ORDER BY symbol"), [{ symbol: "OKA", c: 1 }, { symbol: "RATA", c: null }]);
  assert.deepEqual(all(db, "SELECT symbol FROM unsupported_symbols").map((r) => r.symbol), ["BADA"]);
  assert.ok(sink.logs().slice(before).some((line) => /^coinbase check: 1 supported, 1 unsupported \(BADA\), 1 unknown \(RATA\) \| \$0\.007 \| \d+ s$/.test(line)));
});

test("only one Claude session runs at a time", async () => {
  const { calls, state, job } = jobSetup(["ONEA", "ONEB"]);
  let release: (run: ClaudeRun) => void = () => undefined;
  state.next = () => new Promise<ClaudeRun>((resolve) => (release = resolve));
  job.tick(new Date(state.clock));
  state.clock += 60_000;
  job.tick(new Date(state.clock));
  assert.equal(calls.length, 1);
  release(claudeRun(streamFor({ ONEA: "ok", ONEB: "ok" })));
  await job.wait();
  await sink.settle();
  assert.equal(calls.length, 1);
});

test("an unknown symbol is retried after 5 minutes, then 30, and after the last attempt the job gives up on it once", async () => {
  const { calls, state, tick } = jobSetup(["WAITA", "FINEA"], { maxAttempts: 3 });
  state.next = (asked) => claudeRun(streamFor(Object.fromEntries(asked.map((s) => [s, s === "WAITA" ? ("rate" as Outcome) : ("ok" as Outcome)]))));
  await tick();
  assert.deepEqual(calls[0], ["WAITA", "FINEA"]);
  await tick(4 * MINUTE);
  assert.equal(calls.length, 1);
  await tick(MINUTE);
  assert.deepEqual(calls[1], ["WAITA"]);
  await tick(29 * MINUTE);
  assert.equal(calls.length, 2);
  await tick(MINUTE);
  assert.deepEqual(calls[2], ["WAITA"]);
  assert.equal(errorsWith("gave up on 1 symbols").length, 1);
  assert.match(errorsWith("gave up on 1 symbols")[0] ?? "", /WAITA: coinbase_products_get failed: rate limit exceeded/);
  await tick(24 * 60 * MINUTE);
  assert.equal(calls.length, 3);
});

test("a connector that is not signed in pauses the job for 15 minutes and changes nothing", async () => {
  const { db, calls, state, tick } = jobSetup(["AUTHA"]);
  state.next = () => claudeRun(streamFor({ AUTHA: "none" }, { connected: false }), { exitCode: 0 });
  await tick();
  assert.equal(calls.length, 1);
  const message = errorsWith("coinbase check paused for 15 min")[0] ?? "";
  assert.match(message, /the Coinbase connector is not connected/);
  assert.match(message, /claude mcp login coinbase/);
  assert.equal(one(db, "SELECT coinbase_supported AS c FROM stocks").c, null);
  await tick(14 * MINUTE);
  assert.equal(calls.length, 1);
  await tick(MINUTE + 1000);
  assert.equal(calls.length, 2);
});

test("a final error that talks about a login also pauses the job", async () => {
  const { calls, state, tick } = jobSetup(["LOGINA"]);
  state.next = () => claudeRun(streamFor({ LOGINA: "none" }, { isError: true, resultText: "OAuth token expired. Please run /login" }), { exitCode: 1 });
  await tick();
  assert.equal(errorsWith("coinbase check paused").some((line) => line.includes("OAuth token expired")), true);
  await tick(10 * MINUTE);
  assert.equal(calls.length, 1);
});

test("a run that is stopped for taking too long still keeps the results it got", async () => {
  const { db, state, tick } = jobSetup(["SLOWA", "SLOWB"]);
  state.next = () => claudeRun(streamFor({ SLOWA: "ok", SLOWB: "none" }), { timedOut: true, exitCode: null });
  await tick();
  assert.equal(errorsWith("the run was stopped after").length >= 1, true);
  assert.deepEqual(all(db, "SELECT symbol, coinbase_supported AS c FROM stocks ORDER BY symbol"), [{ symbol: "SLOWA", c: 1 }, { symbol: "SLOWB", c: null }]);
});

test("a crash in the runner, or a program that cannot start, is an error and the symbols are retried later", async () => {
  const { db, calls, state, tick } = jobSetup(["CRASHA"]);
  state.next = () => {
    throw new Error("spawn exploded");
  };
  await tick();
  assert.equal(errorsWith("the check crashed: Error: spawn exploded").length, 1);
  assert.equal(one(db, "SELECT coinbase_supported AS c FROM stocks").c, null);
  state.next = () => claudeRun([], { exitCode: null, spawnError: "spawn /nowhere/claude ENOENT" });
  await tick(5 * MINUTE);
  assert.equal(calls.length, 2);
  assert.equal(errorsWith("claude could not be started: spawn /nowhere/claude ENOENT").length, 1);
});

test("when the model's answer differs from the tool results, the tool results are used and an error is sent", async () => {
  const { db, state, tick } = jobSetup(["DISAA"]);
  state.next = () => claudeRun(streamFor({ DISAA: "unsupported" }, { answer: [{ symbol: "DISAA", supported: true, evidence: "x" }] }));
  await tick();
  assert.equal(errorsWith("DISAA: the model said true, the tool results say false").length, 1);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM stocks").n, 0);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM unsupported_symbols").n, 1);
});

test("a run stopped by the shutdown signal changes nothing and sends nothing", async () => {
  const { db, state, tick } = jobSetup(["STOPA"]);
  const before = sink.errors().length;
  state.next = () => claudeRun([], { exitCode: null, aborted: true });
  await tick();
  assert.equal(sink.errors().length, before);
  assert.equal(one(db, "SELECT coinbase_supported AS c FROM stocks").c, null);
});

// ---- the session export to R2

const exportKey = "session_exports/coinbase_symbol_checker/2026-11-06/15-00-00.jsonl";

test("each session's raw stream is uploaded to session_exports/coinbase_symbol_checker/<date>/<start time>.jsonl", async () => {
  const { uploads, recovered, state, tick } = jobSetup(["EXPA", "EXPB"]);
  const stream = streamFor({ EXPA: "ok", EXPB: "unsupported" });
  state.next = () => claudeRun(stream);
  const before = sink.logs().length;
  await tick();
  assert.deepEqual(uploads.map((u) => u.key), [exportKey]);
  assert.equal(uploads[0]?.text, `${stream.join("\n")}\n`);
  assert.deepEqual(recovered, []);
  assert.ok(sink.logs().slice(before).some((line) => /^coinbase check session exported: session_exports\/coinbase_symbol_checker\/2026-11-06\/15-00-00\.jsonl \| \d+ KB$/.test(line)));
});

test("the upload does not hold up the check: the results are saved while the upload is still going", async () => {
  const { db, uploads, state, job } = jobSetup(["SLOWUP"]);
  let finish: () => void = () => undefined;
  state.upload = () => new Promise((resolve) => (finish = () => resolve({ ok: true })));
  job.tick(new Date(state.clock));
  for (let i = 0; i < 200 && one(db, "SELECT coinbase_supported AS c FROM stocks").c !== 1; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(one(db, "SELECT coinbase_supported AS c FROM stocks").c, 1);
  assert.equal(uploads.length, 1);
  let waited = false;
  const waiting = job.wait().then(() => (waited = true));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(waited, false, "wait() must also wait for the upload");
  finish();
  await waiting;
  assert.equal(waited, true);
  await sink.settle();
});

test("an upload R2 does not take is saved to recovery with the key as its path, and reported", async () => {
  const { uploads, recovered, state, tick } = jobSetup(["FAILA"]);
  const stream = streamFor({ FAILA: "ok" });
  state.next = () => claudeRun(stream);
  state.upload = async () => ({ ok: false, error: "HTTP 500" });
  await tick();
  assert.equal(uploads.length, 1);
  assert.deepEqual(recovered, [{ key: exportKey, text: `${stream.join("\n")}\n` }]);
  assert.ok(errorsWith("coinbase check session export failed").some((line) => line.includes("HTTP 500") && line.includes(`Saved to recovery: /recovery/${exportKey}`)));
});

test("if recovery cannot be written either, the report says the session is not saved anywhere", async () => {
  const { state, tick } = jobSetup(["LOSTA"]);
  state.upload = async () => ({ ok: false, error: "network down" });
  state.recoveryFails = true;
  await tick();
  assert.ok(errorsWith("NOT saved anywhere").some((line) => line.includes("network down") && line.includes("disk full")));
});

test("an upload that throws is treated like a failed upload", async () => {
  const { recovered, state, tick } = jobSetup(["THROWA"]);
  state.upload = async () => {
    throw new Error("socket hang up");
  };
  await tick();
  assert.equal(recovered.length, 1);
  assert.ok(errorsWith("coinbase check session export failed").some((line) => line.includes("socket hang up")));
});

test("a run that failed or found nothing is still exported, but a run with no output or a shutdown abort is not", async () => {
  const failing = jobSetup(["FAILB"]);
  failing.state.next = () => claudeRun(streamFor({ FAILB: "none" }, { isError: true, resultText: "boom" }), { exitCode: 1 });
  await failing.tick();
  assert.equal(failing.uploads.length, 1);
  const silent = jobSetup(["NOOUT"]);
  silent.state.next = () => claudeRun([], { exitCode: null, spawnError: "ENOENT" });
  await silent.tick();
  assert.equal(silent.uploads.length, 0);
  const stopped = jobSetup(["ABORTB"]);
  stopped.state.next = () => claudeRun(streamFor({ ABORTB: "ok" }), { aborted: true });
  await stopped.tick();
  assert.equal(stopped.uploads.length, 0);
});

test("with nothing to check the job does not start anything, and wait() resolves", async () => {
  const { calls, job, tick } = jobSetup([]);
  await tick();
  await tick(60_000);
  assert.equal(calls.length, 0);
  await job.wait();
});
