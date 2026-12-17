import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { DB_SCHEMA_FILE } from "../src/config.ts";
import { openDatabase } from "../src/db/database.ts";
import { rowToReport } from "../src/db/sentiment.ts";
import type { SentimentRow } from "../src/db/sentiment.ts";
import type { SessionInput, SessionOutcome } from "../src/opencode.ts";
import { serializeRankings } from "../src/sentiment/rankings.ts";
import { recoverSnapshot, runSentimentCycle, waitForUploads } from "../src/sentiment/run.ts";
import type { CycleDeps } from "../src/sentiment/run.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

type Loose = any;

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8");
const START = new Date("2026-11-05T14:00:00Z");
const RUN_ID = "2026-11-05_14-00-00";
const DATA = "data/stock_market_sentiment_researcher/2026-11-05/14-00-00";
const SESSIONS = "session_exports/stock_market_sentiment_researcher/2026-11-05/14-00-00";

let sink: Sink;
before(async () => {
  sink = await startSink();
});
after(() => sink.close());

const mainExport = (children: string[]) =>
  JSON.stringify({ info: { id: "ses_test" }, messages: [{ parts: children.map((id) => ({ type: "tool", tool: "task", state: { metadata: { sessionId: id } } })) }] });

interface Scenario {
  previous?: string;
  agentWrites?: (runId: string) => string | undefined;
  outcome?: Partial<SessionOutcome>;
  throws?: string;
  children?: string[];
  failExport?: string[];
  failUpload?: (key: string) => boolean;
  failRecovery?: boolean;
  signal?: AbortSignal;
  db?: DatabaseSync;
}

function setup(scenario: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), "sentiment-test-"));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir);
  const rankings = join(agentDir, "sentiment-rankings.json");
  if (scenario.previous !== undefined) writeFileSync(rankings, scenario.previous);
  writeFileSync(join(agentDir, "source-ledger.json"), JSON.stringify({ sources: [1, 2, 3] }));
  writeFileSync(join(agentDir, "lessons-learned.json"), JSON.stringify([{ text: "a" }, { text: "b" }]));
  const calls = { kickoff: "", stopped: 0, uploaded: new Map<string, string>(), recovered: new Map<string, string>(), deleted: [] as string[], exported: [] as string[] };
  const deps: CycleDeps = {
    now: () => START,
    agentDir,
    schemaFile: join(process.cwd(), "schemas/sentiment-rankings.schema.json"),
    timers: { wrapUpAfterMs: 1, abortAfterMs: 2, pollMs: 1, startTimeoutMs: 1, settleMs: 1 },
    startServer: async () => ({ baseUrl: "", authorization: "", stop: async () => void calls.stopped++ }),
    runSession: async (_server, input: SessionInput): Promise<SessionOutcome> => {
      calls.kickoff = input.kickoff;
      if (scenario.throws) throw new Error(scenario.throws);
      const text = scenario.agentWrites?.(RUN_ID);
      if (text !== undefined) writeFileSync(rankings, text);
      return { sessionId: "ses_test", how: "finished", wrapUpSent: false, error: undefined, ...scenario.outcome };
    },
    exportSession: async (id) => {
      calls.exported.push(id);
      if (scenario.failExport?.includes(id)) throw new Error(`export of ${id} failed`);
      return id === "ses_test" ? mainExport(scenario.children ?? []) : JSON.stringify({ info: { id } });
    },
    deleteSession: async (id) => void calls.deleted.push(id),
    upload: async (key, text) => {
      if (scenario.failUpload?.(key)) return { ok: false, error: "HTTP 500 (after 5 attempts)" };
      calls.uploaded.set(key, text);
      return { ok: true };
    },
    db: scenario.db,
    saveRecovery: async (key, text) => {
      if (scenario.failRecovery) throw new Error("disk full");
      calls.recovered.set(key, text);
      return `/recovery/${key}`;
    },
  };
  return { dir, agentDir, rankings, deps, calls, text: () => readFileSync(rankings, "utf8") };
}

const run = async (scenario: Scenario) => {
  const env = setup(scenario);
  await runSentimentCycle(scenario.signal ?? new AbortController().signal, env.deps);
  await waitForUploads();
  await sink.settle();
  return env;
};
const withRun = (name: string, runId = RUN_ID) => JSON.stringify({ ...JSON.parse(fixture(name)), run_id: runId });
const errorsFor = (word: string) => sink.errors().filter((line) => line.includes(word));

test("a finished run is cleaned and saved, and its 3 files and its session go to R2 in their folders", async () => {
  const before = sink.logs().length;
  const env = await run({ previous: fixture("high"), agentWrites: () => withRun("fast"), children: ["ses_child_a", "ses_child_b"] });
  const saved = JSON.parse(env.text());
  assert.equal(saved.run_id, RUN_ID);
  assert.equal(saved.signals.length, 13);
  assert.ok(!existsSync(`${env.rankings}.prev`));
  assert.match(env.calls.kickoff, /Run id: 2026-11-05_14-00-00/);
  assert.match(env.calls.kickoff, /US market session: pre_market/);
  assert.match(env.calls.kickoff, /Source ledger: 3 of 30 sources. Lessons: 2 of 10./);
  assert.equal(env.calls.stopped, 1);
  assert.deepEqual([...env.calls.uploaded.keys()].sort(), [
    `${DATA}/lessons-learned.json`,
    `${DATA}/sentiment-rankings.json`,
    `${DATA}/source-ledger.json`,
    `${SESSIONS}/session.json`,
    `${SESSIONS}/subagent-1.json`,
    `${SESSIONS}/subagent-2.json`,
  ]);
  assert.equal(env.calls.uploaded.get(`${DATA}/sentiment-rankings.json`), env.text());
  assert.equal(env.calls.uploaded.get(`${DATA}/source-ledger.json`), JSON.stringify({ sources: [1, 2, 3] }));
  assert.deepEqual(env.calls.exported, ["ses_test", "ses_child_a", "ses_child_b"]);
  assert.deepEqual(env.calls.deleted, ["ses_test"]);
  assert.equal(env.calls.recovered.size, 0);
  assert.ok(sink.logs().slice(before).some((line) => line.includes(`sentiment run ${RUN_ID} saved: 13 signals`)));
  assert.ok(sink.logs().slice(before).some((line) => line.includes(`archived run ${RUN_ID}: 6 of 6 files in R2`)));
});

test("a discarded run uploads the agent's own file (not the restored one), and the previous snapshot comes back", async () => {
  const previous = fixture("high");
  const broken = withRun("fast").slice(0, 300);
  const env = await run({ previous, agentWrites: () => broken });
  assert.equal(env.text(), previous);
  assert.equal(env.calls.uploaded.get(`${DATA}/sentiment-rankings.json`), broken);
  assert.ok(errorsFor("not valid JSON").some((line) => line.includes("discarded") && line.includes("previous snapshot kept")));
  assert.deepEqual(env.calls.deleted, ["ses_test"]);
});

test("a run that wrote nothing new is discarded; its files are still archived", async () => {
  const previous = fixture("high");
  const env = await run({ previous, agentWrites: () => undefined });
  assert.equal(env.text(), previous);
  assert.ok(errorsFor("so nothing new was written").length >= 1);
  assert.equal(env.calls.uploaded.get(`${DATA}/sentiment-rankings.json`), previous);
});

test("the first ever run, with no previous file, saves the new one; a discarded first run leaves no file and uploads no rankings", async () => {
  const first = await run({ agentWrites: () => withRun("medium") });
  assert.equal(JSON.parse(first.text()).signals.length, 6);
  assert.match(first.calls.kickoff, /none, this is the first run/);
  const failed = await run({ agentWrites: () => "not json" });
  assert.ok(!existsSync(failed.rankings));
  assert.equal(failed.calls.uploaded.get(`${DATA}/sentiment-rankings.json`), "not json");
  const silent = await run({ agentWrites: () => undefined });
  assert.ok(!silent.calls.uploaded.has(`${DATA}/sentiment-rankings.json`));
  assert.ok(silent.calls.uploaded.has(`${DATA}/source-ledger.json`));
});

test("a cut-short run keeps the prior tickers it never reached as held", async () => {
  const previous = JSON.parse(fixture("high"));
  for (const signal of previous.signals) signal.status = "reconfirmed";
  const env = await run({ previous: JSON.stringify(previous), agentWrites: () => withRun("medium"), outcome: { how: "aborted", wrapUpSent: true } });
  const saved = JSON.parse(env.text());
  assert.ok(saved.signals.some((signal: Loose) => signal.status === "held"));
  assert.ok(sink.logs().some((line) => line.includes("wrap-up sent, aborted")));
});

test("a cut-short run with no signals is discarded and the previous snapshot stays", async () => {
  const previous = fixture("high");
  const env = await run({ previous, agentWrites: () => JSON.stringify({ ...JSON.parse(withRun("medium")), signals: [] }), outcome: { how: "aborted", wrapUpSent: true } });
  assert.equal(env.text(), previous);
  assert.ok(errorsFor("the run was cut short and wrote no signals").length >= 1);
});

test("a failing session is reported, the server is stopped, nothing is archived", async () => {
  const previous = fixture("high");
  const env = await run({ previous, throws: "opencode server exited with code 1" });
  assert.equal(env.text(), previous);
  assert.equal(env.calls.stopped, 1);
  assert.equal(env.calls.exported.length, 0);
  assert.equal(env.calls.uploaded.size, 0);
  assert.ok(errorsFor("failed: Error: opencode server exited with code 1").length >= 1);
});

test("an assistant error is added to the discard message", async () => {
  await run({ previous: fixture("high"), agentWrites: () => undefined, outcome: { error: "ProviderAuthError: bad key" } });
  assert.ok(errorsFor("Agent error: ProviderAuthError: bad key").length >= 1);
});

test("a file R2 refuses goes to recovery under the same path, the error says so, and the session is still deleted", async () => {
  const env = await run({ previous: fixture("high"), agentWrites: () => withRun("fast"), failUpload: (key) => key.endsWith("session.json") || key.endsWith("source-ledger.json") });
  assert.deepEqual([...env.calls.recovered.keys()].sort(), [`${DATA}/source-ledger.json`, `${SESSIONS}/session.json`]);
  assert.ok(env.calls.uploaded.has(`${DATA}/sentiment-rankings.json`));
  assert.deepEqual(env.calls.deleted, ["ses_test"]);
  assert.ok(
    errorsFor("R2 upload failed for 2 of 4 files").some(
      (line) => line.includes("HTTP 500 (after 5 attempts)") && line.includes(`/recovery/${DATA}/source-ledger.json`) && line.includes(`/recovery/${SESSIONS}/session.json`),
    ),
  );
  assert.ok(sink.logs().some((line) => line.includes("2 of 4 files in R2, 2 in recovery")));
});

test("if R2 and recovery both fail, the session is kept and the error says nothing was saved", async () => {
  const env = await run({ previous: fixture("high"), agentWrites: () => withRun("fast"), failUpload: () => true, failRecovery: true });
  assert.deepEqual(env.calls.deleted, []);
  assert.ok(errorsFor("NOT saved anywhere (recovery write failed: Error: disk full)").length >= 1);
  assert.ok(errorsFor("opencode session ses_test of run").some((line) => line.includes("was kept") && line.includes("could not be saved anywhere")));
});

test("if an export fails, the session is kept even though everything else was uploaded", async () => {
  const env = await run({ previous: fixture("high"), agentWrites: () => withRun("fast"), children: ["ses_child_a", "ses_child_b"], failExport: ["ses_child_b"] });
  assert.deepEqual(env.calls.deleted, []);
  assert.ok(env.calls.uploaded.has(`${SESSIONS}/subagent-1.json`));
  assert.ok(!env.calls.uploaded.has(`${SESSIONS}/subagent-2.json`));
  assert.ok(errorsFor("session export failed (sub-agent session ses_child_b)").length >= 1);
  assert.ok(errorsFor("was kept: an export failed").length >= 1);
});

test("a failing main export keeps the session and still uploads the 3 files", async () => {
  const env = await run({ previous: fixture("high"), agentWrites: () => withRun("fast"), failExport: ["ses_test"] });
  assert.deepEqual(env.calls.deleted, []);
  assert.deepEqual([...env.calls.uploaded.keys()].sort(), [`${DATA}/lessons-learned.json`, `${DATA}/sentiment-rankings.json`, `${DATA}/source-ledger.json`]);
});

test("a shutdown restores the snapshot and sends everything to recovery without raising an error", async () => {
  const previous = fixture("high");
  const stop = new AbortController();
  const errorsBefore = sink.errors().length;
  const env = setup({ previous, agentWrites: () => withRun("fast"), outcome: { how: "interrupted" }, signal: stop.signal });
  stop.abort();
  await runSentimentCycle(stop.signal, env.deps);
  await waitForUploads();
  await sink.settle();
  assert.equal(env.text(), previous);
  assert.equal(env.calls.uploaded.size, 0);
  assert.equal([...env.calls.recovered.keys()].filter((key) => key.startsWith(DATA)).length, 3);
  assert.deepEqual(env.calls.deleted, ["ses_test"]);
  assert.equal(sink.errors().length, errorsBefore);
  assert.ok(sink.logs().some((line) => line.includes("interrupted by shutdown")));
});

test("the next run is not held up by slow uploads, and uploads read copies, not the live files", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const env = setup({ previous: fixture("high"), agentWrites: () => withRun("fast") });
  const uploaded = new Map<string, string>();
  env.deps.upload = async (key, text) => {
    await gate;
    uploaded.set(key, text);
    return { ok: true };
  };
  const started = Date.now();
  await runSentimentCycle(new AbortController().signal, env.deps);
  assert.ok(Date.now() - started < 1_000, "the cycle waited for the uploads");
  const savedRankings = env.text();
  writeFileSync(env.rankings, "the next run is already rewriting this file");
  writeFileSync(join(env.agentDir, "source-ledger.json"), "next run ledger");
  release();
  await waitForUploads();
  await sink.settle();
  assert.equal(uploaded.get(`${DATA}/sentiment-rankings.json`), savedRankings);
  assert.equal(uploaded.get(`${DATA}/source-ledger.json`), JSON.stringify({ sources: [1, 2, 3] }));
  assert.equal(uploaded.size, 4);
});

test("a leftover .prev from a crashed run is restored at startup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sentiment-recover-"));
  writeFileSync(join(dir, "sentiment-rankings.json"), "half written");
  writeFileSync(join(dir, "sentiment-rankings.json.prev"), fixture("high"));
  await recoverSnapshot(dir);
  await sink.settle();
  assert.equal(readFileSync(join(dir, "sentiment-rankings.json"), "utf8"), fixture("high"));
  assert.ok(!existsSync(join(dir, "sentiment-rankings.json.prev")));
  assert.ok(errorsFor("did not finish").length >= 1);
  rmSync(dir, { recursive: true });
});

const memoryDb = () => openDatabase(":memory:", DB_SCHEMA_FILE);
const count = (db: DatabaseSync, table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

test("a saved run is also written to the database: the stored row is the saved file, and the log line says what was stored", async () => {
  const db = memoryDb();
  const before = sink.logs().length;
  const env = await run({ previous: fixture("high"), agentWrites: () => withRun("fast"), db });
  const saved = JSON.parse(env.text());
  assert.equal(count(db, "sentiment"), 1);
  assert.equal(count(db, "stocks"), saved.signals.length);
  const row = db.prepare("SELECT * FROM sentiment").get() as unknown as SentimentRow;
  assert.equal(serializeRankings(rowToReport(row)), env.text());
  assert.ok(sink.logs().slice(before).some((line) => line.includes(`sentiment run ${RUN_ID} saved:`) && line.includes(`| db: ${saved.signals.length} new stocks, 0 updated |`)));
});

test("a discarded run writes nothing to the database", async () => {
  const db = memoryDb();
  await run({ previous: fixture("high"), agentWrites: () => withRun("fast").slice(0, 300), db });
  assert.equal(count(db, "sentiment"), 0);
  assert.equal(count(db, "stocks"), 0);
});

test("a database failure is reported, and the run is still saved and archived", async () => {
  const db = memoryDb();
  db.close();
  const env = await run({ previous: fixture("high"), agentWrites: () => withRun("fast"), db });
  assert.equal(JSON.parse(env.text()).run_id, RUN_ID);
  assert.ok(env.calls.uploaded.has(`${DATA}/sentiment-rankings.json`));
  assert.ok(errorsFor("saved, but the database write failed").length >= 1);
});

test("a cut-short run's carried-over tickers stay in the run row but do not touch the stock rows", async () => {
  const db = memoryDb();
  const previous = JSON.parse(fixture("high"));
  for (const signal of previous.signals) signal.status = "reconfirmed";
  const env = await run({ previous: JSON.stringify(previous), agentWrites: () => withRun("medium"), outcome: { how: "aborted", wrapUpSent: true }, db });
  const saved = JSON.parse(env.text());
  const held = saved.signals.filter((signal: Loose) => signal.status === "held").map((signal: Loose) => signal.ticker);
  assert.ok(held.length > 0);
  assert.equal(count(db, "stocks"), saved.signals.length - held.length);
  const stored = JSON.parse((db.prepare("SELECT signals FROM sentiment").get() as { signals: string }).signals);
  assert.ok(held.every((ticker: string) => ticker in stored));
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM stocks WHERE symbol IN (${held.map(() => "?").join(",")})`).get(...held) as { n: number }).n, 0);
});

// ---- the blocked tickers in the first message

const kickoffLine = (text: string) => text.split("\n").filter((line) => line.startsWith("Tickers our traders cannot buy"));

test("the kickoff lists the tickers that are blocked now, and leaves out a row that is 7 days old", async () => {
  const db = memoryDb();
  db.prepare("INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES ('LABT', '2026-11-05T13:00:00Z', 'x'), ('AEHL', '2026-11-04T13:00:00Z', 'x'), ('OLDX', '2026-10-29T14:00:00Z', 'exactly 7 days old')").run();
  const env = await run({ previous: fixture("high"), agentWrites: () => withRun("fast"), db });
  assert.deepEqual(kickoffLine(env.calls.kickoff), ["Tickers our traders cannot buy (2): AEHL, LABT. Do not research, rank or list them. If one is in your previous snapshot, drop it with reason out_of_scope."]);
});

test("with no database the kickoff says the list could not be read, nothing is reported, and the run goes on", async () => {
  const before = sink.errors().length;
  const env = await run({ previous: fixture("high"), agentWrites: () => withRun("fast") });
  assert.deepEqual(kickoffLine(env.calls.kickoff), ["Tickers our traders cannot buy: could not be read, research as usual."]);
  assert.equal(sink.errors().slice(before).filter((line) => line.includes("blocked list")).length, 0);
  assert.equal(JSON.parse(env.text()).run_id, RUN_ID);
});

test("a list that cannot be read is one pushError, and the run still happens and is saved", async () => {
  const db = memoryDb();
  db.close();
  const before = sink.errors().length;
  const env = await run({ previous: fixture("high"), agentWrites: () => withRun("fast"), db });
  assert.deepEqual(kickoffLine(env.calls.kickoff), ["Tickers our traders cannot buy: could not be read, research as usual."]);
  assert.equal(sink.errors().slice(before).filter((line) => line.includes("blocked list could not be read for the sentiment run")).length, 1);
  assert.equal(JSON.parse(env.text()).run_id, RUN_ID);
});
