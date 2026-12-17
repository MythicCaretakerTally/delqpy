// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createAssociationJob } from "../src/association/job.ts";
import type { AssociationOptions } from "../src/association/job.ts";
import type { SessionInput, SessionOutcome } from "../src/opencode.ts";
import type { UploadResult } from "../src/storage/common.ts";
import { addSentiment, addStock, addWorld, all, event, HOUR, memory, one, signal } from "./helpers/association.ts";
import type { StockOptions } from "./helpers/association.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

type Loose = any;

let sink: Sink;
before(async () => {
  sink = await startSink();
});
after(() => sink.close());

const START = Date.parse("2026-11-09T15:30:00Z");
const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
};
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const KEY_DATA = "data/stock_world_event_associator/2026-11-09/15-30-00/associations.json";
const KEY_SESSION = "session_exports/stock_world_event_associator/2026-11-09/15-30-00/session.json";

// A job with fake opencode, R2 and clock. The database has one sentiment run (s1, two hours old) holding a signal for every symbol given, those
// stocks (verified, profiled, never checked), and a world run w1 with two current events. Each fake session takes 12 seconds.
async function jobSetup(config: { symbols?: string[]; world?: "events" | "unverified-only" | "none"; options?: Partial<AssociationOptions> } = {}) {
  const db = memory();
  const symbols = config.symbols ?? [];
  const state = {
    clock: START,
    reply: ((batch: string[]) => JSON.stringify(Object.fromEntries(batch.map((symbol) => [symbol, []])))) as (batch: string[], kickoff: string) => string,
    cost: 0.002,
    startFails: false,
    uploadOk: true,
    recoveryFails: false,
    how: "finished" as SessionOutcome["how"],
    gate: undefined as ReturnType<typeof deferred> | undefined,
  };
  const sessions: { input: SessionInput; symbols: string[] }[] = [];
  const exportsById = new Map<string, string>();
  const uploads: { key: string; text: string }[] = [];
  const recovered: { key: string; text: string }[] = [];
  const deleted: string[] = [];
  let starts = 0;
  let stops = 0;

  const signals = Object.fromEntries(symbols.map((symbol) => [symbol, signal("regular", `Catalyst of ${symbol}`)]));
  addSentiment(db, "s1", iso(START - 2 * HOUR), signals);
  for (const symbol of symbols) addStock(db, symbol);
  const addWorldRun = (kind: "events" | "unverified-only" = "events") =>
    addWorld(db, "w1", iso(START - HOUR), kind === "events" ? { current: { "e-midterm": event("e-midterm"), "e-hormuz": event("e-hormuz") } } : { unverified: { u1: event("u1") } });
  if ((config.world ?? "events") !== "none") addWorldRun(config.world === "unverified-only" ? "unverified-only" : "events");
  // A stock that appears later, with its signal in s1.
  const addReady = (symbol: string, stock: StockOptions = {}) => {
    const row = one(db, "SELECT signals FROM sentiment WHERE run_id = 's1'");
    db.prepare("UPDATE sentiment SET signals = ? WHERE run_id = 's1'").run(JSON.stringify({ ...JSON.parse(row.signals), [symbol]: signal("regular", `Catalyst of ${symbol}`) }));
    addStock(db, symbol, stock);
  };

  const job = createAssociationJob({
    db,
    now: () => new Date(state.clock),
    startServer: async () => {
      if (state.startFails) throw new Error("the opencode server did not start");
      starts++;
      return { baseUrl: "http://127.0.0.1:1", authorization: "none", stop: async () => void stops++ };
    },
    runSession: async (_server, input) => {
      const id = `ses_${sessions.length + 1}`;
      const batch = input.kickoff.split("\n").filter((line) => line.startsWith('{"symbol":"')).map((line) => /"symbol":"([^"]+)"/.exec(line)![1] as string);
      sessions.push({ input, symbols: batch });
      exportsById.set(
        id,
        JSON.stringify({
          info: { id },
          messages: [
            { info: { role: "user" }, parts: [{ type: "text", text: input.kickoff }] },
            {
              info: { role: "assistant", cost: state.cost, variant: "high", modelID: "claude-haiku-5-5", tokens: { input: 4, output: 100, reasoning: 0, cache: { read: 0, write: 9000 } } },
              parts: [{ type: "text", text: state.reply(batch, input.kickoff) }],
            },
          ],
        }),
      );
      const gate = state.gate;
      state.gate = undefined;
      if (gate) await gate.promise;
      state.clock += 12_000;
      return { sessionId: id, how: state.how, wrapUpSent: false, error: undefined };
    },
    exportSession: async (id) => exportsById.get(id) ?? "{}",
    deleteSession: async (id) => void deleted.push(id),
    upload: async (key, text): Promise<UploadResult> => {
      uploads.push({ key, text });
      return state.uploadOk ? { ok: true } : { ok: false, error: "R2 said no" };
    },
    saveRecovery: async (key, text) => {
      if (state.recoveryFails) throw new Error("disk full");
      recovered.push({ key, text });
      return `/recovery/${key}`;
    },
    options: { pollMs: 30_000, retryWaitsMs: [60_000, 120_000], maxAttempts: 3, ...config.options },
  });

  await sink.settle();
  const baseLogs = sink.logs().length;
  const baseErrors = sink.errors().length;
  const tick = async (advanceMs = 0) => {
    state.clock += advanceMs;
    job.tick(new Date(state.clock));
    await job.wait();
    await sink.settle();
  };
  const pass = async (advanceMs = 0) => {
    state.clock += advanceMs;
    await job.runPass();
    await job.wait();
    await sink.settle();
  };
  return {
    db,
    job,
    state,
    sessions,
    uploads,
    recovered,
    deleted,
    tick,
    pass,
    addReady,
    addWorldRun,
    starts: () => starts,
    stops: () => stops,
    logs: () => sink.logs().slice(baseLogs),
    errors: () => sink.errors().slice(baseErrors),
  };
}

const stock = (db: ReturnType<typeof memory>, symbol: string) => one(db, "SELECT associated_world_events AS w, world_checked_run AS r, world_checked_at AS t, updated_at FROM stocks WHERE symbol = ?", symbol);

// ---- the poll: a new stock

test("a poll tick asks a new stock, writes the links and the marker, archives the run and deletes the session", async () => {
  const s = await jobSetup({ symbols: ["DJT"] });
  s.state.reply = () => JSON.stringify({ DJT: [{ event: "e-midterm", why: "Its catalyst is the election result." }] });
  await s.tick();
  assert.equal(s.sessions.length, 1);
  const input = s.sessions[0]!.input;
  assert.equal(input.agent, "stock-world-event-associator");
  assert.deepEqual(input.model, { providerID: "opencode-go", modelID: "claude-haiku-5-5" });
  assert.equal(input.variant, "high");
  assert.equal(input.title, "association 2026-11-09_15-30-00");
  assert.equal(input.wrapUp, "Reply now with the JSON object only.");
  assert.ok(input.kickoff.startsWith("Time now: 2026-11-09T15:30:00Z (Monday).\nBatch: 1 stock, 2 world events. At most 5 events per stock.\nThe events come from world run w1 "));
  assert.ok(input.kickoff.includes("\nEVENTS (2)\n") && input.kickoff.includes("\nSTOCKS (1)\n") && input.kickoff.includes('"symbol":"DJT"'));

  const row = stock(s.db, "DJT");
  assert.deepEqual(JSON.parse(row.w), [{ id: "e-midterm", run: "w1", why: "Its catalyst is the election result." }]);
  assert.deepEqual([row.r, row.t], ["w1", "2026-11-09T15:30:12Z"]);
  assert.equal(s.stops(), 1);
  assert.deepEqual(s.deleted, ["ses_1"]);
  assert.deepEqual(s.uploads.map((u) => u.key).sort(), [KEY_DATA, KEY_SESSION]);
  const record = JSON.parse(s.uploads.find((u) => u.key === KEY_DATA)!.text);
  assert.equal(record.run_id, "2026-11-09_15-30-00");
  assert.equal(record.mode, "poll");
  assert.equal(record.world_run.run_id, "w1");
  assert.deepEqual(record.symbols, ["DJT"]);
  assert.deepEqual(record.results, [{ symbol: "DJT", links: [{ event: "e-midterm", why: "Its catalyst is the election result." }], rejected: [] }]);
  assert.equal(record.written.linked, 1);
  assert.equal(record.usage.cost_usd, 0.002);
  assert.equal(record.variant, "high");
  assert.ok(JSON.parse(s.uploads.find((u) => u.key === KEY_SESSION)!.text).messages.length === 2);
  assert.ok(s.logs().includes("association batch 2026-11-09_15-30-00: 1 linked, 0 none | 1 link | world run w1 | $0.002 | 12 s"), s.logs().join("\n"));
  assert.ok(s.logs().includes("archived run 2026-11-09_15-30-00: 2 of 2 files in R2"));
  assert.deepEqual(s.errors(), []);
});

test("an answer of [] is recorded, and the stock is not asked again by the poll", async () => {
  const s = await jobSetup({ symbols: ["MU"] });
  await s.tick();
  assert.equal(s.sessions.length, 1);
  const row = stock(s.db, "MU");
  assert.equal(row.w, "[]");
  assert.deepEqual([row.r, row.t], ["w1", "2026-11-09T15:30:12Z"]);
  assert.ok(s.logs().some((line) => line.includes("0 linked, 1 none | 0 links")));
  await s.tick(30_000);
  await s.tick(3_600_000);
  assert.equal(s.sessions.length, 1, "no second session");
});

test("the poll looks at most every 30 seconds", async () => {
  const s = await jobSetup({ symbols: [] });
  await s.tick();
  s.addReady("LATE");
  await s.tick(10_000);
  assert.equal(s.sessions.length, 0, "10 seconds after the last look");
  await s.tick(20_000);
  assert.equal(s.sessions.length, 1);
  assert.deepEqual(s.sessions[0]!.symbols, ["LATE"]);
});

test("with no world run yet nothing is asked and the wait is logged once; the next world run starts the work", async () => {
  const s = await jobSetup({ symbols: ["DJT"], world: "none" });
  await s.tick();
  await s.tick(60_000);
  assert.equal(s.sessions.length, 0);
  assert.equal(s.logs().filter((line) => line.includes("association waits: the database has no world run yet")).length, 1);
  s.addWorldRun();
  await s.tick(60_000);
  assert.equal(s.sessions.length, 1);
});

test("a world run with no live events marks the stocks without asking the agent", async () => {
  const s = await jobSetup({ symbols: ["DJT"], world: "unverified-only" });
  await s.tick();
  assert.equal(s.sessions.length, 0);
  assert.equal(s.starts(), 0);
  assert.equal(stock(s.db, "DJT").r, "w1");
  assert.ok(s.logs().some((line) => line.includes("0 linked, 1 none")));
  assert.deepEqual(s.uploads, [], "nothing to archive");
});

// ---- the pass

test("a pass asks the never-checked stocks and the stocks checked long ago against an older world run, once, and a second pass finds nothing due", async () => {
  const s = await jobSetup({ symbols: [] });
  s.addReady("NEW");
  s.addReady("OLD", { checkedRun: "w0", checkedAt: iso(START - 3 * HOUR) });
  s.addReady("RECENT", { checkedRun: "w0", checkedAt: iso(START - 30 * 60_000) });
  s.addReady("SAME", { checkedRun: "w1", checkedAt: iso(START - 5 * HOUR) });
  await s.pass();
  assert.equal(s.sessions.length, 1);
  assert.deepEqual(s.sessions[0]!.symbols, ["NEW", "OLD"], "never checked first");
  assert.equal(JSON.parse(s.uploads.find((u) => u.key === KEY_DATA)!.text).mode, "pass");
  assert.deepEqual([stock(s.db, "RECENT").r, stock(s.db, "SAME").r], ["w0", "w1"], "untouched");
  assert.ok(s.logs().includes("association pass 10:30 ET: 2 stocks in 1 batch, 0 linked, 2 none, 0 failed | $0.002 | 1 min"), s.logs().join("\n"));
  await s.pass();
  assert.equal(s.sessions.length, 1);
  assert.ok(s.logs().includes("association pass 10:30 ET: nothing due"));
});

test("a pass asks nothing when every stock was checked against the newest world run", async () => {
  const s = await jobSetup({ symbols: [] });
  s.addReady("A1", { checkedRun: "w1", checkedAt: iso(START - 6 * HOUR) });
  s.addReady("B2", { checkedRun: "w1", checkedAt: iso(START - 9 * HOUR) });
  await s.pass();
  assert.equal(s.sessions.length, 0);
  assert.ok(s.logs().includes("association pass 10:30 ET: nothing due"));
});

test("a pass works through the stocks in batches of 5 and stops at the batch limit", async () => {
  const names = Array.from({ length: 12 }, (_, i) => `S${String(i + 1).padStart(2, "0")}`);
  const s = await jobSetup({ symbols: names });
  await s.pass();
  assert.deepEqual(s.sessions.map((session) => session.symbols), [names.slice(0, 5), names.slice(5, 10), names.slice(10)]);
  assert.equal(one(s.db, "SELECT COUNT(*) AS n FROM stocks WHERE world_checked_run IS NOT NULL").n, 12);
  assert.ok(s.logs().includes("association pass 10:30 ET: 12 stocks in 3 batches, 0 linked, 12 none, 0 failed | $0.006 | 1 min"), s.logs().join("\n"));

  const limited = await jobSetup({ symbols: names, options: { passMaxBatches: 2 } });
  await limited.pass();
  assert.equal(limited.sessions.length, 2);
  assert.equal(one(limited.db, "SELECT COUNT(*) AS n FROM stocks WHERE world_checked_run IS NOT NULL").n, 10, "the last two wait for the next pass or poll");
});

test("only one batch runs at a time: a pass waits for a poll batch in flight, and the poll does nothing during a pass", async () => {
  const s = await jobSetup({ symbols: ["XRAY"] });
  s.state.gate = deferred();
  const release = s.state.gate.release;
  s.job.tick(new Date(s.state.clock));
  await flush();
  assert.equal(s.sessions.length, 1, "the poll batch is running");
  s.addReady("YANKEE");
  const pass = s.job.runPass();
  await flush();
  assert.equal(s.sessions.length, 1, "the pass is waiting for it");
  s.job.tick(new Date(s.state.clock + 120_000));
  await flush();
  assert.equal(s.sessions.length, 1, "the poll skips while something runs");
  release();
  await pass;
  await s.job.wait();
  await sink.settle();
  assert.deepEqual(s.sessions.map((session) => session.symbols), [["XRAY"], ["YANKEE"]]);
  assert.equal(one(s.db, "SELECT COUNT(*) AS n FROM stocks WHERE world_checked_run IS NOT NULL").n, 2);
});

// ---- failures

test("an unreadable reply saves nothing, backs the stock off with growing waits, and parks it after the last attempt", async () => {
  const s = await jobSetup({ symbols: ["ZED"] });
  s.state.reply = () => "not json at all";
  await s.tick();
  assert.equal(s.sessions.length, 1);
  assert.equal(stock(s.db, "ZED").r, null, "no marker");
  assert.ok(s.errors().some((line) => /association batch 2026-11-09_15-30-00: 1 of 1 stocks not saved \(ZED\): the reply is not valid JSON.*\(retry in 1 min\)/.test(line)), s.errors().join("\n"));
  await s.tick(30_000);
  assert.equal(s.sessions.length, 1, "still backing off");
  await s.tick(31_000);
  assert.equal(s.sessions.length, 2, "second attempt");
  assert.ok(s.errors().some((line) => line.includes("(retry in 2 min)")));
  await s.tick(125_000);
  assert.equal(s.sessions.length, 3, "third and last attempt");
  assert.ok(s.errors().some((line) => line.includes("association gave up on ZED until the service restarts (3 failed attempts each)")));
  await s.tick(3_600_000);
  assert.equal(s.sessions.length, 3, "parked");
  assert.equal(stock(s.db, "ZED").r, null);
});

test("a reply that misses one stock saves the others and retries the missing one", async () => {
  const s = await jobSetup({ symbols: ["A1", "B2"] });
  s.state.reply = () => JSON.stringify({ A1: [{ event: "e-hormuz", why: "Oil shipping." }] });
  await s.tick();
  assert.deepEqual(JSON.parse(stock(s.db, "A1").w), [{ id: "e-hormuz", run: "w1", why: "Oil shipping." }]);
  assert.equal(stock(s.db, "A1").r, "w1");
  assert.equal(stock(s.db, "B2").r, null);
  assert.ok(s.logs().some((line) => line.includes("1 linked, 0 none, 1 failed")));
  assert.ok(s.errors().some((line) => line.includes("1 of 2 stocks not saved (B2): the reply has no key for it (retry in 1 min)")));
  s.state.reply = (batch) => JSON.stringify(Object.fromEntries(batch.map((symbol) => [symbol, []])));
  await s.tick(61_000);
  assert.deepEqual(s.sessions[1]!.symbols, ["B2"], "only the missing stock is asked again");
  assert.equal(stock(s.db, "B2").r, "w1");
});

test("a session that cannot start is a failure for the batch, and there is nothing to archive", async () => {
  const s = await jobSetup({ symbols: ["DJT"] });
  s.state.startFails = true;
  await s.tick();
  assert.equal(stock(s.db, "DJT").r, null);
  assert.ok(s.errors().some((line) => line.includes("not saved (DJT): Error: the opencode server did not start")), s.errors().join("\n"));
  assert.deepEqual(s.uploads, []);
  assert.deepEqual(s.deleted, []);
  assert.equal(s.stops(), 0);
});

test("a shutdown during a batch saves nothing, counts no failure, and still archives; the stock is asked again later", async () => {
  const s = await jobSetup({ symbols: ["DJT"] });
  s.state.how = "interrupted";
  await s.tick();
  assert.equal(stock(s.db, "DJT").r, null);
  assert.ok(s.logs().some((line) => line.includes("association batch 2026-11-09_15-30-00 interrupted by shutdown, nothing saved")));
  assert.deepEqual(s.errors().filter((line) => line.includes("not saved")), []);
  assert.deepEqual(s.uploads.map((u) => u.key).sort(), [KEY_DATA, KEY_SESSION]);
  assert.deepEqual(s.deleted, ["ses_1"]);
  s.state.how = "finished";
  await s.tick(30_000);
  assert.equal(s.sessions.length, 2, "no wait was imposed");
  assert.equal(stock(s.db, "DJT").r, "w1");
});

test("a database failure while writing is a failure for the batch, and the stock is saved on the retry", async () => {
  const s = await jobSetup({ symbols: ["DJT"] });
  s.db.exec("CREATE TRIGGER boom BEFORE UPDATE ON stocks BEGIN SELECT RAISE(ABORT, 'boom'); END");
  s.state.reply = () => JSON.stringify({ DJT: [{ event: "e-midterm", why: "Election." }] });
  await s.tick();
  assert.ok(s.errors().some((line) => line.includes("not saved (DJT): the database write failed")), s.errors().join("\n"));
  assert.equal(stock(s.db, "DJT").r, null);
  s.db.exec("DROP TRIGGER boom");
  await s.tick(61_000);
  assert.equal(stock(s.db, "DJT").r, "w1");
  assert.equal(JSON.parse(stock(s.db, "DJT").w).length, 1);
});

test("unusable items are reported, and the good ones in the same answer are saved", async () => {
  const s = await jobSetup({ symbols: ["DJT"] });
  s.state.reply = () => JSON.stringify({ DJT: [{ event: "e-midterm", why: "Election." }, { event: "zzz", why: "No such event." }], TSLA: [] });
  await s.tick();
  assert.deepEqual(JSON.parse(stock(s.db, "DJT").w).map((p: Loose) => p.id), ["e-midterm"]);
  assert.ok(s.errors().some((line) => line.includes('the reply had 1 unusable items (DJT: unknown event id "zzz")') && line.includes("keys that are not in the batch: TSLA")), s.errors().join("\n"));
  const record = JSON.parse(s.uploads.find((u) => u.key === KEY_DATA)!.text);
  assert.deepEqual(record.results[0].rejected, ['unknown event id "zzz"']);
  assert.deepEqual(record.ignored_keys, ["TSLA"]);
});

test("a stock whose signal cannot be read is reported once and then left alone", async () => {
  const s = await jobSetup({ symbols: ["GOOD"] });
  addStock(s.db, "GHOST");
  await s.tick();
  const reports = () => s.errors().filter((line) => line.includes("no readable signal for GHOST, skipped until the service restarts"));
  assert.equal(reports().length, 1);
  assert.deepEqual(s.sessions[0]!.symbols, ["GOOD"], "the others are still asked");
  await s.tick(60_000);
  assert.equal(reports().length, 1, "parked: no second report");
  assert.equal(stock(s.db, "GHOST").r, null);
});

// ---- the archive

test("R2 down but recovery working: the files go to recovery and the session is still deleted", async () => {
  const s = await jobSetup({ symbols: ["DJT"] });
  s.state.uploadOk = false;
  await s.tick();
  assert.deepEqual(s.recovered.map((r) => r.key).sort(), [KEY_DATA, KEY_SESSION]);
  assert.deepEqual(s.deleted, ["ses_1"]);
  assert.ok(s.errors().some((line) => line.includes("R2 upload failed for 2 of 2 files of run 2026-11-09_15-30-00: R2 said no")));
  assert.ok(s.logs().includes("archived run 2026-11-09_15-30-00: 0 of 2 files in R2, 2 in recovery"));
});

test("a file saved nowhere keeps the opencode session", async () => {
  const s = await jobSetup({ symbols: ["DJT"] });
  s.state.uploadOk = false;
  s.state.recoveryFails = true;
  await s.tick();
  assert.deepEqual(s.deleted, []);
  assert.ok(s.errors().some((line) => line.includes("opencode session ses_1 of run 2026-11-09_15-30-00 was kept: some files could not be saved anywhere")), s.errors().join("\n"));
  assert.ok(s.errors().some((line) => line.includes("NOT saved anywhere")));
  assert.equal(stock(s.db, "DJT").r, "w1", "the database write does not depend on the archive");
});
