// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { describeError, pushError } from "../logging/errors.ts";

export const KILL_GRACE_MS = 10_000;

export interface Job {
  name: string;
  everyMs: number;
  maxRunMs: number;
  run(signal: AbortSignal): Promise<void>;
}

export interface Scheduler {
  poll(now: number): void;
  stop(graceMs: number): Promise<void>;
}

export interface SchedulerOptions {
  jobs: readonly Job[];
  alert?: (message: string) => void;
  onError?: (jobName: string, error: unknown) => void;
}

interface Running {
  controller: AbortController;
  done: Promise<void>;
  startedAt: number;
  timedOut: boolean;
  stuckReported: boolean;
}

interface JobState {
  job: Job;
  nextRunAt: number;
  running: Running | null;
}

export function createScheduler({ jobs, alert = pushError, onError }: SchedulerOptions): Scheduler {
  const handleError =
    onError ?? ((jobName: string, error: unknown) => alert(`job ${jobName}: unexpected error: ${describeError(error)}`));
  const states: JobState[] = jobs.map((job) => ({ job, nextRunAt: 0, running: null }));
  let stopped = false;

  function report(jobName: string, error: unknown): void {
    try {
      handleError(jobName, error);
    } catch (handlerError) {
      alert(`scheduler: error handler for job ${jobName} threw: ${describeError(handlerError)}`);
    }
  }

  function say(message: string): void {
    try {
      alert(message);
    } catch {
      // A failing alert must never break the loop.
    }
  }

  function watch(state: JobState, running: Running, now: number): void {
    const elapsed = now - running.startedAt;
    const alreadyAborted = running.timedOut;
    if (!running.timedOut && elapsed >= state.job.maxRunMs) {
      running.timedOut = true;
      running.controller.abort();
      say(`job ${state.job.name}: exceeded ${state.job.maxRunMs} ms, aborting`);
    }
    if (alreadyAborted && !running.stuckReported && elapsed >= state.job.maxRunMs + KILL_GRACE_MS) {
      running.stuckReported = true;
      say(
        `job ${state.job.name}: still running at least ${KILL_GRACE_MS} ms after the abort; it ignores its abort signal and blocks its own later runs`,
      );
    }
  }

  function start(state: JobState, now: number): void {
    state.nextRunAt = now + state.job.everyMs;
    const running: Running = {
      controller: new AbortController(),
      done: Promise.resolve(),
      startedAt: now,
      timedOut: false,
      stuckReported: false,
    };
    // Assigned before run() is called: a synchronous throw clears it again inside the wrapper below.
    state.running = running;
    running.done = (async () => {
      try {
        await state.job.run(running.controller.signal);
      } catch (error) {
        report(state.job.name, error);
      } finally {
        if (state.running === running) state.running = null;
      }
    })();
  }

  return {
    poll(now: number): void {
      if (stopped) return;
      for (const state of states) {
        if (state.running !== null) watch(state, state.running, now);
        if (now < state.nextRunAt) continue;
        // Due but still running: skip. It stays due and is checked again on the next poll (no backlog).
        if (state.running !== null) continue;
        start(state, now);
      }
    },

    async stop(graceMs: number): Promise<void> {
      stopped = true;
      const active = states.filter((state) => state.running !== null);
      if (active.length === 0) return;

      const settled = Promise.all(active.map((state) => state.running!.done));
      for (const state of active) state.running!.controller.abort();

      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), graceMs);
      });
      const outcome = await Promise.race([settled.then(() => "settled" as const), timeout]);
      clearTimeout(timer);

      if (outcome === "timeout") {
        const stuck = active.filter((state) => state.running !== null).map((state) => state.job.name);
        alert(`scheduler: jobs still running ${graceMs} ms after shutdown: ${stuck.join(", ")}`);
      }
    },
  };
}
