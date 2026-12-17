// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Rules } from "../src/scheduler/rules.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import type { JobDef, RunResult } from "../src/scheduler/scheduler.ts";
import { createScheduleStore } from "../src/scheduler/store.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

type Loose = any;

let sink: Sink;
before(async () => {
  sink = await startSink();
});
after(() => sink.close());

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const MIN = 60_000;
const START = Date.parse("2026-11-09T15:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

// Plain test rules: the first entry is 10 minutes from now, after a run it is an hour after the end, a retry waits 10 minutes per failure,
// and an entry is due once its time has come (or skipped when the test says so).
function testRules(options: { skip?: (now: Date) => boolean } = {}): Rules {
  return {
    initial: (now) => ({ runAt: new Date(now.getTime() + 10 * MIN), kind: "periodic" }),
    after: ({ endedAt }) => ({ runAt: new Date(endedAt.getTime() + 60 * MIN), kind: "periodic" }),
    retry: (failures, now) => ({ runAt: new Date(now.getTime() + failures * 10 * MIN), kind: "periodic" }),
    due: (entry, now) => {
      if (now.getTime() < entry.runAt.getTime()) return { action: "wait" };
      if (options.skip?.(now)) return { action: "skip", next: { runAt: new Date(now.getTime() + 5 * MIN), kind: "periodic" }, error: "test job skipped" };
      return { action: "start" };
    },
  };
}

interface FakeJob {
  def: JobDef;
  starts: Date[];
  finish: (result?: RunResult) => void;
  fail: (message: string) => void;
}
function fakeJob(name: string, rules: Rules = testRules(), announce?: string): FakeJob {
  const job: FakeJob = {
    starts: [],
    finish: () => undefined,
    fail: () => undefined,
    def: {
      name,
      rules,
      announce,
      run: (at) =>
        new Promise<RunResult>((resolve, reject) => {
          job.starts.push(at);
          job.finish = (result = "done") => resolve(result);
          job.fail = (message) => reject(new Error(message));
        }),
    },
  };
  return job;
}

function setup(jobs: FakeJob[], file?: string) {
  const dir = mkdtempSync(join(tmpdir(), "scheduler-test-"));
  dirs.push(dir);
  const path = file ?? join(dir, "schedule.json");
  const store = createScheduleStore(path);
  store.load();
  const state = { clock: START };
  const controller = new AbortController();
  const scheduler = createScheduler({ store, jobs: jobs.map((job) => job.def), now: () => new Date(state.clock) });
  const settle = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
    await store.flush();
    await sink.settle();
  };
  const tick = async (advanceMs = 0) => {
    state.clock += advanceMs;
    scheduler.tick(new Date(state.clock), controller.signal);
    await settle();
  };
  const disk = () => JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, Loose>>;
  return { path, store, state, controller, scheduler, tick, settle, disk };
}
const errorsSince = (n: number) => sink.errors().slice(n);
const logsSince = (n: number) => sink.logs().slice(n);

test("init gives every job its first entry from the rules, saves the file, and returns a one-line summary", async () => {
  const a = fakeJob("alpha");
  const b = fakeJob("beta");
  const env = setup([a, b]);
  const summary = env.scheduler.init(new Date(START));
  await env.settle();
  assert.deepEqual(env.disk(), {
    alpha: { runAt: iso(START + 10 * MIN), kind: "periodic", running: false, failures: 0 },
    beta: { runAt: iso(START + 10 * MIN), kind: "periodic", running: false, failures: 0 },
  });
  assert.equal(summary, "schedule: alpha 2026-11-09 10:10 ET (periodic); beta 2026-11-09 10:10 ET (periodic)");
});

test("a job that is not yet due waits, and a due job starts exactly once while it is running", async () => {
  const job = fakeJob("alpha");
  const env = setup([job]);
  env.scheduler.init(new Date(START));
  await env.tick(9 * MIN);
  assert.equal(job.starts.length, 0);
  await env.tick(MIN);
  assert.equal(job.starts.length, 1);
  await env.tick(5 * MIN);
  await env.tick(5 * MIN);
  assert.equal(job.starts.length, 1, "a running job is not started again, however many ticks pass");
  job.finish();
  await env.settle();
});

test("the entry is written before the run starts and again when it ends", async () => {
  const job = fakeJob("alpha");
  const env = setup([job]);
  env.scheduler.init(new Date(START));
  await env.tick(10 * MIN);
  assert.deepEqual({ running: env.disk().alpha?.running, lastStartedAt: env.disk().alpha?.lastStartedAt, runAt: env.disk().alpha?.runAt }, { running: true, lastStartedAt: iso(START + 10 * MIN), runAt: iso(START + 10 * MIN) });
  env.state.clock += 20 * MIN;
  job.finish();
  await env.settle();
  assert.deepEqual(env.disk().alpha, {
    runAt: iso(START + 90 * MIN),
    kind: "periodic",
    running: false,
    failures: 0,
    lastStartedAt: iso(START + 10 * MIN),
    lastEndedAt: iso(START + 30 * MIN),
    lastCompletedAt: iso(START + 30 * MIN),
  });
});

test("a failed run is retried on the retry rule, with the failure count saved, and a success resets it", async () => {
  const job = fakeJob("alpha");
  const env = setup([job]);
  env.scheduler.init(new Date(START));
  await env.tick(10 * MIN);
  job.finish("failed");
  await env.settle();
  assert.equal(env.disk().alpha?.failures, 1);
  assert.equal(env.disk().alpha?.runAt, iso(START + 20 * MIN), "now + 1 x 10 min");
  assert.equal(env.disk().alpha?.lastCompletedAt, undefined, "a failure is not a completion");
  await env.tick(10 * MIN);
  assert.equal(job.starts.length, 2);
  job.finish("failed");
  await env.settle();
  assert.equal(env.disk().alpha?.failures, 2);
  assert.equal(env.disk().alpha?.runAt, iso(START + 40 * MIN), "now + 2 x 10 min");
  await env.tick(20 * MIN);
  job.finish("done");
  await env.settle();
  assert.equal(env.disk().alpha?.failures, 0);
});

test("a run that throws is a pushError and is treated as failed", async () => {
  const job = fakeJob("alpha");
  const env = setup([job]);
  env.scheduler.init(new Date(START));
  await env.tick(10 * MIN);
  const before = sink.errors().length;
  job.fail("disk exploded");
  await env.settle();
  assert.equal(errorsSince(before).length, 1);
  assert.match(errorsSince(before)[0] ?? "", /alpha run crashed: Error: disk exploded/);
  assert.equal(env.disk().alpha?.failures, 1);
  assert.equal(env.disk().alpha?.running, false);
});

test("a run stopped by the service's shutdown keeps its time, so it is made up after the restart", async () => {
  const job = fakeJob("alpha");
  const env = setup([job]);
  env.scheduler.init(new Date(START));
  await env.tick(10 * MIN);
  env.controller.abort();
  job.finish("done");
  await env.settle();
  assert.deepEqual({ running: env.disk().alpha?.running, runAt: env.disk().alpha?.runAt, lastEndedAt: env.disk().alpha?.lastEndedAt }, { running: false, runAt: iso(START + 10 * MIN), lastEndedAt: undefined });

  const again = fakeJob("alpha");
  const restarted = setup([again], env.path);
  restarted.state.clock = START + 12 * MIN;
  restarted.scheduler.init(new Date(restarted.state.clock));
  await restarted.tick();
  assert.equal(again.starts.length, 1, "due at once after the restart");
  again.finish();
  await restarted.settle();
});

test("a schedule saved by an earlier process is used as it is: the restart does not recompute the times", async () => {
  const first = fakeJob("alpha");
  const env = setup([first]);
  env.scheduler.init(new Date(START));
  await env.tick(10 * MIN);
  first.finish();
  await env.settle();
  const saved = env.disk().alpha?.runAt;
  const second = fakeJob("alpha");
  const restarted = setup([second], env.path);
  restarted.state.clock = START + 11 * MIN;
  restarted.scheduler.init(new Date(restarted.state.clock));
  await restarted.settle();
  assert.equal(restarted.disk().alpha?.runAt, saved);
  await restarted.tick(30 * MIN);
  assert.equal(second.starts.length, 0, "the saved entry says an hour after the last end");
});

test("a run that was cut off by a crash (running: true in the file) is cleared and the rules decide", async () => {
  const seed = fakeJob("alpha");
  const env = setup([seed]);
  env.scheduler.init(new Date(START));
  await env.settle();
  writeFileSync(env.path, JSON.stringify({ alpha: { runAt: iso(START - MIN), kind: "periodic", running: true, lastStartedAt: iso(START - 5 * MIN) } }));
  const job = fakeJob("alpha");
  const restarted = setup([job], env.path);
  const before = sink.logs().length;
  restarted.scheduler.init(new Date(START));
  await restarted.settle();
  assert.match(logsSince(before).join("\n"), /alpha: the previous run did not finish/);
  assert.equal(restarted.disk().alpha?.running, false);
  await restarted.tick();
  assert.equal(job.starts.length, 1, "it was overdue, so it runs");
  job.finish();
  await restarted.settle();
});

test("two jobs do not block each other", async () => {
  const a = fakeJob("alpha");
  const b = fakeJob("beta");
  const env = setup([a, b]);
  env.scheduler.init(new Date(START));
  await env.tick(10 * MIN);
  assert.equal(a.starts.length + b.starts.length, 2);
  a.finish();
  await env.settle();
  await env.tick(60 * MIN);
  assert.equal(a.starts.length, 2, "alpha is due again while beta is still running");
  assert.equal(b.starts.length, 1);
  b.finish();
  a.finish();
  await env.settle();
});

test("a skip moves the entry and reports its error", async () => {
  let skipping = true;
  const job = fakeJob("alpha", testRules({ skip: () => skipping }));
  const env = setup([job]);
  env.scheduler.init(new Date(START));
  const before = sink.errors().length;
  await env.tick(10 * MIN);
  assert.equal(job.starts.length, 0);
  assert.deepEqual(errorsSince(before), ["[ DATA-AGENT-ERROR ] : test job skipped"].map((line) => line));
  assert.equal(env.disk().alpha?.runAt, iso(START + 15 * MIN));
  skipping = false;
  await env.tick(5 * MIN);
  assert.equal(job.starts.length, 1);
  job.finish();
  await env.settle();
});

test("an entry that cannot be used is rebuilt from the rules with one error, and the other jobs are untouched", async () => {
  const a = fakeJob("alpha");
  const b = fakeJob("beta");
  const env = setup([a, b]);
  env.scheduler.init(new Date(START));
  await env.settle();
  writeFileSync(env.path, JSON.stringify({ alpha: { runAt: "next tuesday", kind: "periodic" }, beta: { runAt: iso(START + 3 * MIN), kind: "periodic" } }));
  const later = new Date(Date.now() + 5_000);
  utimesSync(env.path, later, later);
  const before = sink.errors().length;
  await env.tick();
  assert.equal(errorsSince(before).filter((line) => line.includes("the entry for alpha cannot be used")).length, 1);
  assert.equal(env.disk().alpha?.runAt, iso(START + 10 * MIN));
  assert.equal(env.disk().beta?.runAt, iso(START + 3 * MIN));
  await env.tick();
  assert.equal(errorsSince(before).length, 1, "reported once");
});

test("an entry with an unknown kind is rebuilt too", async () => {
  const job = fakeJob("alpha");
  const env = setup([job]);
  env.scheduler.init(new Date(START));
  await env.settle();
  writeFileSync(env.path, JSON.stringify({ alpha: { runAt: iso(START), kind: "whenever" } }));
  const later = new Date(Date.now() + 5_000);
  utimesSync(env.path, later, later);
  const before = sink.errors().length;
  await env.tick();
  assert.match(errorsSince(before)[0] ?? "", /the entry for alpha cannot be used \(kind is not slot, window or periodic\)/);
  assert.equal(job.starts.length, 0);
});

test("a hand edit that sets runAt to the past makes the job run on the next tick, without a restart", async () => {
  const job = fakeJob("alpha");
  const env = setup([job]);
  env.scheduler.init(new Date(START));
  await env.tick(MIN);
  assert.equal(job.starts.length, 0);
  writeFileSync(env.path, JSON.stringify({ alpha: { runAt: iso(START - 60 * MIN), kind: "periodic", running: false, failures: 0 } }));
  const later = new Date(Date.now() + 5_000);
  utimesSync(env.path, later, later);
  await env.tick(1_000);
  assert.equal(job.starts.length, 1);
  job.finish();
  await env.settle();
});

test("a job with an announcement logs a line at each start", async () => {
  const job = fakeJob("sentiment", testRules(), "sentiment");
  const env = setup([job]);
  env.scheduler.init(new Date(START));
  const before = sink.logs().length;
  await env.tick(10 * MIN);
  assert.deepEqual(logsSince(before), ["sentiment run starting (periodic, 2026-11-09 10:10 ET)"]);
  job.finish();
  await env.settle();
  const quiet = fakeJob("backup");
  const other = setup([quiet]);
  other.scheduler.init(new Date(START));
  const quietBefore = sink.logs().length;
  await other.tick(10 * MIN);
  assert.deepEqual(logsSince(quietBefore), []);
  quiet.finish();
  await other.settle();
});

test("wait() resolves when the running jobs have ended and the file is written", async () => {
  const job = fakeJob("alpha");
  const env = setup([job]);
  env.scheduler.init(new Date(START));
  await env.tick(10 * MIN);
  let done = false;
  const waiting = env.scheduler.wait().then(() => (done = true));
  await env.settle();
  assert.equal(done, false);
  job.finish();
  await waiting;
  assert.equal(done, true);
  assert.equal(env.disk().alpha?.running, false);
});
