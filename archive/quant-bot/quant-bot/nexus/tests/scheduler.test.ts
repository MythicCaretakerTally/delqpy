// free signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createScheduler, KILL_GRACE_MS, type Job } from "../src/scheduling/scheduler.ts";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Handle {
  startedAt: number;
  signal: AbortSignal;
  finished: boolean;
  finish(): void;
  fail(error: unknown): void;
}

function manualJob(clock: { now: number }, name = "job", everyMs = 10_000) {
  const handles: Handle[] = [];
  const job: Job = {
    name,
    everyMs, maxRunMs: 600_000,
    run: (signal) =>
      new Promise<void>((resolve, reject) => {
        const handle: Handle = {
          startedAt: clock.now,
          signal,
          finished: false,
          finish: () => {
            handle.finished = true;
            resolve();
          },
          fail: (error) => {
            handle.finished = true;
            reject(error);
          },
        };
        handles.push(handle);
      }),
  };
  return { job, handles };
}

describe("scheduler timing", () => {
  it("runs a job on the first poll, then waits for its interval measured from the start", async () => {
    const clock = { now: 1000 };
    const { job, handles } = manualJob(clock);
    const scheduler = createScheduler({ jobs: [job] });

    scheduler.poll(1000);
    assert.equal(handles.length, 1);
    handles[0]!.finish();
    await flush();

    scheduler.poll(10_999);
    assert.equal(handles.length, 1);
    scheduler.poll(11_000);
    assert.equal(handles.length, 2);
  });

  it("a 10 s job that takes 5 s still triggers every 10 s", async () => {
    const clock = { now: 0 };
    const { job, handles } = manualJob(clock);
    const scheduler = createScheduler({ jobs: [job] });

    for (let second = 0; second <= 60; second++) {
      clock.now = second * 1000;
      for (const handle of handles) if (!handle.finished && clock.now - handle.startedAt >= 5000) handle.finish();
      await flush();
      scheduler.poll(clock.now);
    }
    assert.deepEqual(
      handles.map((handle) => handle.startedAt),
      [0, 10_000, 20_000, 30_000, 40_000, 50_000, 60_000],
    );
  });

  it("a 10 s job that takes 30 s skips its slots, then restarts on the first poll after it ends, with no backlog", async () => {
    const clock = { now: 0 };
    const { job, handles } = manualJob(clock);
    const scheduler = createScheduler({ jobs: [job] });

    scheduler.poll(0);
    for (let second = 1; second <= 29; second++) {
      clock.now = second * 1000;
      scheduler.poll(clock.now);
    }
    assert.equal(handles.length, 1);

    clock.now = 30_000;
    handles[0]!.finish();
    await flush();
    scheduler.poll(30_000);
    assert.equal(handles.length, 2);
    assert.equal(handles[1]!.startedAt, 30_000);

    clock.now = 31_000;
    scheduler.poll(31_000);
    assert.equal(handles.length, 2);

    handles[1]!.finish();
    await flush();
    scheduler.poll(39_000);
    assert.equal(handles.length, 2);
    clock.now = 40_000;
    scheduler.poll(40_000);
    assert.equal(handles.length, 3);
  });

  it("runs only one instance of a job at a time, however often it is polled", () => {
    const clock = { now: 0 };
    const { job, handles } = manualJob(clock);
    const scheduler = createScheduler({ jobs: [job] });
    for (let i = 0; i < 200; i++) scheduler.poll(i * 1000);
    assert.equal(handles.length, 1);
  });

  it("gives every job its own timer", async () => {
    const counts = { fast: 0, slow: 0 };
    const jobs: Job[] = [
      { name: "fast", everyMs: 10_000, maxRunMs: 600_000, run: async () => void counts.fast++ },
      { name: "slow", everyMs: 60_000, maxRunMs: 600_000, run: async () => void counts.slow++ },
    ];
    const scheduler = createScheduler({ jobs });
    for (let second = 0; second <= 120; second++) {
      await flush();
      scheduler.poll(second * 1000);
    }
    assert.deepEqual(counts, { fast: 13, slow: 3 });
  });

  it("a stuck job never delays another job", async () => {
    const clock = { now: 0 };
    const stuck = manualJob(clock, "stuck", 1000);
    let fastRuns = 0;
    const fast: Job = { name: "fast", everyMs: 1000, maxRunMs: 600_000, run: async () => void fastRuns++ };
    const scheduler = createScheduler({ jobs: [stuck.job, fast] });

    for (let second = 0; second < 5; second++) {
      await flush();
      scheduler.poll(second * 1000);
    }
    assert.equal(stuck.handles.length, 1);
    assert.equal(fastRuns, 5);
  });

  it("poll returns immediately even when a job never finishes", () => {
    const clock = { now: 0 };
    const { job, handles } = manualJob(clock);
    const scheduler = createScheduler({ jobs: [job] });
    assert.equal(scheduler.poll(0), undefined);
    assert.equal(handles.length, 1);
  });
});

describe("scheduler error handling", () => {
  it("a job that throws synchronously is reported, cleared, and runs again when next due", async () => {
    const errors: [string, unknown][] = [];
    let calls = 0;
    const job: Job = {
      name: "boom",
      everyMs: 10_000, maxRunMs: 600_000,
      run: () => {
        calls++;
        throw new Error("sync failure");
      },
    };
    const scheduler = createScheduler({ jobs: [job], onError: (name, error) => errors.push([name, error]) });

    scheduler.poll(0);
    await flush();
    assert.equal(errors.length, 1);
    assert.equal(errors[0]![0], "boom");
    assert.match(String(errors[0]![1]), /sync failure/);

    scheduler.poll(5000);
    assert.equal(calls, 1);
    scheduler.poll(10_000);
    await flush();
    assert.equal(calls, 2);
    assert.equal(errors.length, 2);
  });

  it("a job that rejects is reported, cleared, and runs again when next due", async () => {
    const clock = { now: 0 };
    const errors: unknown[] = [];
    const { job, handles } = manualJob(clock);
    const scheduler = createScheduler({ jobs: [job], onError: (_name, error) => errors.push(error) });

    scheduler.poll(0);
    handles[0]!.fail(new Error("async failure"));
    await flush();
    assert.equal(errors.length, 1);

    clock.now = 10_000;
    scheduler.poll(10_000);
    assert.equal(handles.length, 2);
  });

  it("an onError handler that throws cannot crash the process or stick the job, and is reported", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", listener);
    const alerts: string[] = [];
    try {
      let calls = 0;
      const job: Job = {
        name: "boom",
        everyMs: 1000, maxRunMs: 600_000,
        run: async () => {
          calls++;
          throw new Error("job failed");
        },
      };
      const scheduler = createScheduler({
        jobs: [job],
        alert: (message) => alerts.push(message),
        onError: () => {
          throw new Error("handler failed");
        },
      });
      scheduler.poll(0);
      await flush();
      await flush();
      scheduler.poll(1000);
      await flush();
      assert.equal(calls, 2);
      assert.equal(unhandled.length, 0);
      assert.ok(alerts.length >= 1);
      assert.match(alerts[0]!, /scheduler: error handler for job boom threw/);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("without an onError, a failing job is reported through alert with the job name and its stack", async () => {
    const alerts: string[] = [];
    const job: Job = {
      name: "named-job",
      everyMs: 1000, maxRunMs: 600_000,
      run: async () => {
        throw new Error("kaboom");
      },
    };
    createScheduler({ jobs: [job], alert: (message) => alerts.push(message) }).poll(0);
    await flush();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /^job named-job: unexpected error: Error: kaboom/);
  });

  it("a job that throws something that is not an Error is still reported", async () => {
    const alerts: string[] = [];
    const job: Job = {
      name: "odd",
      everyMs: 1000, maxRunMs: 600_000,
      run: async () => {
        throw "plain string";
      },
    };
    createScheduler({ jobs: [job], alert: (message) => alerts.push(message) }).poll(0);
    await flush();
    assert.deepEqual(alerts, ["job odd: unexpected error: plain string"]);
  });
});

describe("scheduler shutdown", () => {
  it("stop aborts running jobs, waits for them, and stops starting new ones", async () => {
    let signal: AbortSignal | undefined;
    let calls = 0;
    const job: Job = {
      name: "cooperative",
      everyMs: 1000, maxRunMs: 600_000,
      run: (jobSignal) =>
        new Promise<void>((resolve) => {
          calls++;
          signal = jobSignal;
          jobSignal.addEventListener("abort", () => resolve(), { once: true });
        }),
    };
    const scheduler = createScheduler({ jobs: [job] });
    scheduler.poll(0);
    assert.equal(signal?.aborted, false);

    await scheduler.stop(1000);
    assert.equal(signal?.aborted, true);

    scheduler.poll(100_000);
    assert.equal(calls, 1);
  });

  it("stop reports jobs that ignore the abort once the grace period ends, and still resolves", async () => {
    const alerts: string[] = [];
    const job: Job = { name: "stubborn", everyMs: 1000, maxRunMs: 600_000, run: () => new Promise<void>(() => undefined) };
    const scheduler = createScheduler({ jobs: [job], alert: (message) => alerts.push(message) });
    scheduler.poll(0);

    const started = Date.now();
    await scheduler.stop(30);
    assert.ok(Date.now() - started >= 25);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /scheduler: jobs still running 30 ms after shutdown: stubborn/);
  });

  it("stop returns immediately when nothing is running", async () => {
    const job: Job = { name: "idle", everyMs: 1000, maxRunMs: 600_000, run: async () => undefined };
    const scheduler = createScheduler({ jobs: [job] });
    const started = Date.now();
    await scheduler.stop(10_000);
    assert.ok(Date.now() - started < 1000);
  });
});

describe("scheduler time limit", () => {
  function limitedJob(maxRunMs: number, cooperative: boolean) {
    const signals: AbortSignal[] = [];
    const job: Job = {
      name: "limited",
      everyMs: 1000,
      maxRunMs,
      run: (signal) =>
        new Promise<void>((resolve) => {
          signals.push(signal);
          if (cooperative) signal.addEventListener("abort", () => resolve(), { once: true });
        }),
    };
    return { job, signals };
  }

  it("the grace period before the second alert is 10 s", () => {
    assert.equal(KILL_GRACE_MS, 10_000);
  });

  it("aborts the job and alerts exactly once when maxRunMs is reached, not before", () => {
    const { job, signals } = limitedJob(5000, true);
    const alerts: string[] = [];
    const scheduler = createScheduler({ jobs: [job], alert: (message) => alerts.push(message) });

    scheduler.poll(0);
    scheduler.poll(4999);
    assert.equal(signals[0]!.aborted, false);
    assert.deepEqual(alerts, []);

    scheduler.poll(5000);
    assert.equal(signals[0]!.aborted, true);
    assert.deepEqual(alerts, ["job limited: exceeded 5000 ms, aborting"]);

    scheduler.poll(5001);
    scheduler.poll(9000);
    assert.equal(alerts.length, 1);
  });

  it("a job that stops after the abort sends no second alert and runs again when due", async () => {
    const { job, signals } = limitedJob(5000, true);
    const alerts: string[] = [];
    const scheduler = createScheduler({ jobs: [job], alert: (message) => alerts.push(message) });

    scheduler.poll(0);
    scheduler.poll(5000);
    await flush();
    scheduler.poll(20_000);
    assert.equal(alerts.length, 1);
    assert.equal(signals.length, 2);
  });

  it("each run gets its own limit: a second run that also overruns is aborted and reported again", async () => {
    const { job, signals } = limitedJob(5000, true);
    const alerts: string[] = [];
    const scheduler = createScheduler({ jobs: [job], alert: (message) => alerts.push(message) });

    scheduler.poll(0);
    scheduler.poll(5000);
    await flush();
    scheduler.poll(6000);
    scheduler.poll(10_999);
    assert.equal(signals[1]!.aborted, false);
    scheduler.poll(11_000);
    assert.equal(signals[1]!.aborted, true);
    assert.equal(alerts.length, 2);
  });

  it("a job that ignores the abort is reported once more after the grace period, only if still running", () => {
    const { job, signals } = limitedJob(5000, false);
    const alerts: string[] = [];
    const scheduler = createScheduler({ jobs: [job], alert: (message) => alerts.push(message) });

    scheduler.poll(0);
    scheduler.poll(5000);
    assert.equal(alerts.length, 1);
    scheduler.poll(14_999);
    assert.equal(alerts.length, 1);

    scheduler.poll(15_000);
    assert.equal(alerts.length, 2);
    assert.match(alerts[1]!, /^job limited: still running at least 10000 ms after the abort; it ignores its abort signal/);
    scheduler.poll(60_000);
    scheduler.poll(120_000);
    assert.equal(alerts.length, 2);
    assert.equal(signals.length, 1);
  });

  it("when a stalled loop first notices a run long after its limit, it aborts first and reports 'stuck' only on a later poll", () => {
    const { job } = limitedJob(5000, false);
    const alerts: string[] = [];
    const scheduler = createScheduler({ jobs: [job], alert: (message) => alerts.push(message) });

    scheduler.poll(0);
    scheduler.poll(100_000);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /exceeded 5000 ms, aborting/);
    scheduler.poll(100_001);
    assert.equal(alerts.length, 2);
    assert.match(alerts[1]!, /still running/);
  });

  it("a stuck job keeps its slot, so its later runs stay skipped, and other jobs are unaffected", async () => {
    const stuck = limitedJob(5000, false);
    let fastRuns = 0;
    const fast: Job = { name: "fast", everyMs: 1000, maxRunMs: 600_000, run: async () => void fastRuns++ };
    const scheduler = createScheduler({ jobs: [stuck.job, fast], alert: () => undefined });

    for (let second = 0; second <= 60; second++) {
      await flush();
      scheduler.poll(second * 1000);
    }
    assert.equal(stuck.signals.length, 1);
    assert.equal(fastRuns, 61);
  });

  it("a job within its limit is never aborted or reported", async () => {
    const alerts: string[] = [];
    const { job, signals } = limitedJob(30_000, true);
    const scheduler = createScheduler({ jobs: [job], alert: (message) => alerts.push(message) });
    scheduler.poll(0);
    for (let second = 1; second < 30; second++) scheduler.poll(second * 1000);
    assert.equal(signals[0]!.aborted, false);
    assert.deepEqual(alerts, []);
  });

  it("an alert function that throws cannot break poll, and the job is still aborted", () => {
    const { job, signals } = limitedJob(5000, false);
    const scheduler = createScheduler({
      jobs: [job],
      alert: () => {
        throw new Error("alert failed");
      },
    });
    scheduler.poll(0);
    assert.doesNotThrow(() => scheduler.poll(5000));
    assert.equal(signals[0]!.aborted, true);
    assert.doesNotThrow(() => scheduler.poll(15_000));
  });
});
