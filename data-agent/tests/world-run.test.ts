import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { runCycle, waitForUploads } from "../src/cycle.ts";
import type { CycleDeps } from "../src/cycle.ts";
import { DB_SCHEMA_FILE } from "../src/config.ts";
import { openDatabase } from "../src/db/database.ts";
import type { SessionInput, SessionOutcome } from "../src/opencode.ts";
import { sentimentDef } from "../src/sentiment/run.ts";
import { recoverWorld, worldDef } from "../src/world/run.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

type Loose = any;

const START = new Date("2026-11-05T14:00:00Z");
const RUN_ID = "2026-11-05_14-00-00";
const DATA = "data/generalized_world_event_researcher/2026-11-05/14-00-00";
const SESSIONS = "session_exports/generalized_world_event_researcher/2026-11-05/14-00-00";

let sink: Sink;
before(async () => {
  sink = await startSink();
});
after(() => sink.close());

const entry = (o: Loose = {}): Loose => ({
  rank: 1, id: "fed-decision", title: "Fed rate decision", category: "monetary_policy", affects: "both",
  channel: { tickers: [], sectors: ["banks"], themes: [], regions: [], commodities: [] },
  status: "scheduled", verification: "confirmed_primary", materiality: 3, summary: "The Fed decides on rates.",
  impact: { text: null, direction: null, basis: null }, next_development: null, stage: null,
  expected_at: null, expected_precision: null, started_at: null, occurred_at: null, last_development_at: null,
  resolved_at: null, outcome: null, outcome_vs_expectation: null, flags: [], evidence: [], independent_sources: null,
  already_moved: "unknown", notes: null, first_seen: null, last_seen: null, run_count: null, change: null,
  overdue: null, held: null, entered_resolved_at: null, ...o,
});
const file = (runId: string, o: Loose = {}): string =>
  JSON.stringify({
    schema_version: 1, as_of: "2026-11-05T14:00:00Z", run_id: runId, coverage: { passes: ["general", "penny"], gaps: [] },
    breaking: null, breaking_check: null, breaking_log: [], pending: [entry()], current: [], resolved: [], unverified: [],
    observations: null, dropped: null, ...o,
  });

interface Scenario {
  previous?: string;
  agentWrites?: (runId: string) => string | undefined;
  outcome?: Partial<SessionOutcome>;
  db?: DatabaseSync;
}

function setup(scenario: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), "world-test-"));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir);
  const topics = join(agentDir, "trending-topics.json");
  if (scenario.previous !== undefined) writeFileSync(topics, scenario.previous);
  writeFileSync(join(agentDir, "source-ledger.json"), JSON.stringify({ sources: [1, 2, 3] }));
  writeFileSync(join(agentDir, "lessons-learned.json"), JSON.stringify([{ text: "a" }]));
  const calls = { kickoff: "", input: undefined as SessionInput | undefined, uploaded: new Map<string, string>(), deleted: [] as string[] };
  const deps: CycleDeps = {
    now: () => START,
    agentDir,
    schemaFile: join(process.cwd(), "schemas/trending-topics.schema.json"),
    timers: { wrapUpAfterMs: 1, abortAfterMs: 2, pollMs: 1, startTimeoutMs: 1, settleMs: 1 },
    startServer: async () => ({ baseUrl: "", authorization: "", stop: async () => undefined }),
    runSession: async (_server, input: SessionInput): Promise<SessionOutcome> => {
      calls.kickoff = input.kickoff;
      calls.input = input;
      const text = scenario.agentWrites?.(RUN_ID);
      if (text !== undefined) writeFileSync(topics, text);
      return { sessionId: "ses_test", how: "finished", wrapUpSent: false, error: undefined, ...scenario.outcome };
    },
    exportSession: async (id) => JSON.stringify({ info: { id }, messages: [] }),
    deleteSession: async (id) => void calls.deleted.push(id),
    upload: async (key, text) => {
      calls.uploaded.set(key, text);
      return { ok: true };
    },
    saveRecovery: async (key) => `/recovery/${key}`,
    db: scenario.db,
  };
  return { dir, agentDir, topics, deps, calls, text: () => readFileSync(topics, "utf8") };
}

const run = async (scenario: Scenario) => {
  const env = setup(scenario);
  await runCycle(worldDef, new AbortController().signal, env.deps);
  await waitForUploads();
  await sink.settle();
  return env;
};
const errorsFor = (word: string) => sink.errors().filter((line) => line.includes(word));

test("a finished world run is checked and saved, and its files and session go to R2 under the world folders", async () => {
  const before = sink.logs().length;
  const env = await run({ agentWrites: (id) => file(id) });
  const saved = JSON.parse(env.text());
  assert.equal(saved.run_id, RUN_ID);
  assert.equal(saved.pending[0].change, "new");
  assert.ok(!existsSync(`${env.topics}.prev`));
  assert.equal(env.calls.input?.agent, "generalized-world-event-researcher");
  assert.equal(env.calls.input?.model.modelID, "gpt-5.6-luna");
  assert.equal(env.calls.input?.variant, "high");
  assert.match(env.calls.input?.title ?? "", /^world 2026-11-05_14-00-00$/);
  assert.match(env.calls.kickoff, /Run id: 2026-11-05_14-00-00/);
  assert.match(env.calls.kickoff, /Source ledger: 3 of 30 sources. Lessons: 1 of 10./);
  assert.deepEqual([...env.calls.uploaded.keys()].sort(), [`${DATA}/lessons-learned.json`, `${DATA}/source-ledger.json`, `${DATA}/trending-topics.json`, `${SESSIONS}/session.json`]);
  assert.equal(env.calls.uploaded.get(`${DATA}/trending-topics.json`), env.text());
  assert.deepEqual(env.calls.deleted, ["ses_test"]);
  assert.ok(sink.logs().slice(before).some((line) => line.includes(`world run ${RUN_ID} saved: 1 pending, 0 current`)));
});

test("a discarded world run restores the previous snapshot and archives the agent's own file", async () => {
  const previous = file("2026-11-05_10-00-00");
  const broken = '{"schema_version": 1';
  const env = await run({ previous, agentWrites: () => broken });
  assert.equal(env.text(), previous);
  assert.equal(env.calls.uploaded.get(`${DATA}/trending-topics.json`), broken);
  assert.ok(errorsFor("world run").some((line) => line.includes("discarded") && line.includes("not valid JSON") && line.includes("previous snapshot kept")));
});

test("a cut-short world run keeps the pending entries it never reached as held", async () => {
  const previous = file("2026-11-05_10-00-00", { pending: [entry({ id: "alpha-event" }), entry({ id: "beta-event", rank: 2 })] });
  const env = await run({ previous, agentWrites: (id) => file(id, { pending: [entry({ id: "alpha-event" })] }), outcome: { how: "aborted", wrapUpSent: true } });
  const saved = JSON.parse(env.text());
  assert.deepEqual(saved.pending.map((item: Loose) => [item.id, item.held]), [["alpha-event", false], ["beta-event", true]]);
  assert.ok(sink.logs().some((line) => line.includes("wrap-up sent, aborted")));
});

const justNow = (minutesAgo: number) => `${new Date(Date.now() - minutesAgo * 60_000).toISOString().slice(0, 19)}Z`;
const live = (o: Loose = {}) => entry({ id: "boj-surprise", title: "BOJ surprise", status: "confirmed", occurred_at: justNow(10), independent_sources: 1, ...o });

test("a breaking event is flagged once: the log in the saved file stops the next run from flagging it again", async () => {
  const first = await run({ agentWrites: (id) => file(id, { breaking: [live()], pending: [] }) });
  const saved = JSON.parse(first.text());
  assert.deepEqual(saved.breaking.map((item: Loose) => item.id), ["boj-surprise"]);
  assert.equal(saved.breaking_log.length, 1);
  assert.ok(sink.logs().some((line) => line.includes("breaking 1")));

  const second = await run({ previous: first.text(), agentWrites: (id) => file(id, { breaking: [live({ occurred_at: justNow(5) })], pending: [] }) });
  const again = JSON.parse(second.text());
  assert.equal(again.breaking, null);
  assert.equal(again.breaking_log.length, 1);
  assert.match(second.calls.kickoff, /already flagged in the last 24 hours[^\n]*\n- boj-surprise \| flagged .* \| BOJ surprise/);
  assert.ok(sink.logs().some((line) => line.includes("not flagged: boj-surprise: already flagged")));
});

test("a leftover .prev at startup means a run died: the last good world file is restored", async () => {
  const env = setup({ previous: "half written" });
  writeFileSync(`${env.topics}.prev`, file("2026-11-05_10-00-00"));
  const before = sink.errors().length;
  await recoverWorld(env.agentDir);
  await sink.settle();
  assert.equal(JSON.parse(env.text()).run_id, "2026-11-05_10-00-00");
  assert.ok(!existsSync(`${env.topics}.prev`));
  assert.ok(sink.errors().slice(before).some((line) => line.includes("a previous world run did not finish: its last good trending-topics.json was restored")));
});

test("the two researchers can run at the same time without touching each other's files, keys or sessions", async () => {
  const world = setup({ agentWrites: (id) => file(id) });
  const sentimentDir = join(world.dir, "sentiment");
  mkdirSync(sentimentDir);
  const sentimentFile = join(sentimentDir, "sentiment-rankings.json");
  writeFileSync(join(sentimentDir, "source-ledger.json"), "{}");
  writeFileSync(join(sentimentDir, "lessons-learned.json"), "[]");
  const uploaded = new Map<string, string>();
  const sentimentDeleted: string[] = [];
  const fast = JSON.parse(readFileSync(new URL("./fixtures/fast.json", import.meta.url), "utf8"));
  const sentimentDeps: CycleDeps = {
    ...world.deps,
    agentDir: sentimentDir,
    schemaFile: join(process.cwd(), "schemas/sentiment-rankings.schema.json"),
    runSession: async (): Promise<SessionOutcome> => {
      writeFileSync(sentimentFile, JSON.stringify({ ...fast, run_id: RUN_ID }));
      return { sessionId: "ses_sentiment", how: "finished", wrapUpSent: false, error: undefined };
    },
    upload: async (key, text) => {
      uploaded.set(key, text);
      return { ok: true };
    },
    deleteSession: async (id) => void sentimentDeleted.push(id),
  };
  await Promise.all([runCycle(worldDef, new AbortController().signal, world.deps), runCycle(sentimentDef, new AbortController().signal, sentimentDeps)]);
  await waitForUploads();
  await sink.settle();
  assert.equal(JSON.parse(world.text()).pending[0].id, "fed-decision");
  assert.ok(JSON.parse(readFileSync(sentimentFile, "utf8")).signals.length > 0);
  assert.ok([...world.calls.uploaded.keys()].every((key) => key.includes("/generalized_world_event_researcher/")));
  assert.ok([...uploaded.keys()].every((key) => key.includes("/stock_market_sentiment_researcher/")));
  assert.deepEqual(world.calls.deleted, ["ses_test"]);
  assert.deepEqual(sentimentDeleted, ["ses_sentiment"]);
});

const ticked = (o: Loose = {}) => entry({ id: "tops-reverse-split-2026-11", channel: { tickers: ["TOPS"], sectors: ["shipping"], themes: [], regions: [], commodities: [] }, affects: "penny", ...o });
const dbCount = (db: DatabaseSync, sql: string) => (db.prepare(sql).get() as { n: number }).n;

test("a saved world run is written to the database and the log line says what was stored", async () => {
  const db = openDatabase(":memory:", DB_SCHEMA_FILE);
  const before = sink.logs().length;
  const env = await run({ agentWrites: (id) => file(id, { pending: [entry(), ticked({ rank: 2 })] }), db });
  assert.equal(JSON.parse(env.text()).run_id, RUN_ID);
  assert.equal(dbCount(db, "SELECT COUNT(*) AS n FROM world"), 1);
  assert.equal(dbCount(db, "SELECT COUNT(*) AS n FROM world_entries WHERE section = 'pending'"), 2);
  assert.deepEqual({ ...(db.prepare("SELECT symbol, sentiment_runs AS s, coinbase_supported AS c, associated_world_events AS w FROM stocks").get() as Loose) }, {
    symbol: "TOPS", s: "[]", c: null, w: JSON.stringify([{ id: "tops-reverse-split-2026-11", run: RUN_ID }]),
  });
  assert.ok(sink.logs().slice(before).some((line) => line.includes(`world run ${RUN_ID} saved:`) && line.includes("| db: world run stored, 1 stock pointers updated, 1 new stocks")));
  assert.equal(dbCount(db, "SELECT COUNT(*) AS n FROM sentiment"), 0);
});

test("a discarded world run writes nothing to the database", async () => {
  const db = openDatabase(":memory:", DB_SCHEMA_FILE);
  await run({ agentWrites: () => "this is not json", db });
  assert.equal(dbCount(db, "SELECT COUNT(*) AS n FROM world"), 0);
  assert.equal(dbCount(db, "SELECT COUNT(*) AS n FROM stocks"), 0);
});

test("a database write that fails is a pushError, while the run is still saved and archived", async () => {
  const db = openDatabase(":memory:", DB_SCHEMA_FILE);
  db.exec("CREATE TRIGGER no_world BEFORE INSERT ON world BEGIN SELECT RAISE(ABORT, 'database is full'); END");
  const env = await run({ agentWrites: (id) => file(id), db });
  assert.equal(JSON.parse(env.text()).run_id, RUN_ID);
  assert.ok(errorsFor("saved, but the database write failed").some((line) => line.includes("database is full")));
  assert.ok(env.calls.uploaded.has(`${DATA}/trending-topics.json`));
  assert.equal(dbCount(db, "SELECT COUNT(*) AS n FROM world"), 0);
});

test("without a database the world cycle behaves as before", async () => {
  const env = await run({ agentWrites: (id) => file(id) });
  assert.equal(JSON.parse(env.text()).run_id, RUN_ID);
  assert.ok(env.calls.uploaded.has(`${DATA}/trending-topics.json`));
});

test("the world researcher is not told about the blacklist and never reads it", async () => {
  const db = openDatabase(":memory:", DB_SCHEMA_FILE);
  db.prepare("INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES ('LABT', '2026-11-05T13:00:00Z', 'x')").run();
  const before = sink.errors().length;
  const env = await run({ agentWrites: (id) => file(id), db });
  assert.doesNotMatch(env.calls.kickoff, /cannot buy|LABT/);
  const closed = openDatabase(":memory:", DB_SCHEMA_FILE);
  closed.close();
  const second = await run({ agentWrites: (id) => file(id), db: closed });
  assert.doesNotMatch(second.calls.kickoff, /cannot buy/);
  assert.equal(sink.errors().slice(before).filter((line) => line.includes("blocked list")).length, 0);
});
