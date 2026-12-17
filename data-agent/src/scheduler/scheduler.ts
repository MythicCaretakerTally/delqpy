// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import { KINDS } from "./rules.ts";
import type { Kind, Rules } from "./rules.ts";
import type { ScheduleStore, StoredEntry } from "./store.ts";
import { etStamp } from "./time.ts";

export type RunResult = "done" | "failed";

export interface JobDef {
  name: string;
  rules: Rules;
  run: (at: Date, signal: AbortSignal) => Promise<RunResult>;
  // When set, a log line "<announce> run starting (<kind>, <Eastern time>)" is sent at each start.
  announce?: string;
}

export interface SchedulerDeps {
  store: ScheduleStore;
  jobs: JobDef[];
  now?: () => Date;
}

interface Parsed {
  runAt: Date;
  kind: Kind;
  lastStartedAt?: Date;
  running: boolean;
  failures: number;
}

const errorText = (err: unknown) => (err instanceof Error ? (err.stack ?? err.message) : String(err));
const validDate = (value: unknown): Date | undefined => {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms);
};

// An entry of the schedule file as the scheduler uses it, or the reason it cannot be used.
function parse(raw: StoredEntry | undefined): Parsed | string {
  if (!raw) return "there is none";
  const runAt = validDate(raw.runAt);
  if (!runAt) return "runAt is not a valid time";
  if (!KINDS.includes(raw.kind as Kind)) return "kind is not slot, window or periodic";
  const lastStartedAt = raw.lastStartedAt === undefined ? undefined : validDate(raw.lastStartedAt);
  if (raw.lastStartedAt !== undefined && !lastStartedAt) return "lastStartedAt is not a valid time";
  return { runAt, kind: raw.kind as Kind, lastStartedAt, running: raw.running === true, failures: typeof raw.failures === "number" ? raw.failures : 0 };
}

// Runs the time-driven jobs from the persistent schedule. The service's loop calls tick() every second. Each job has one entry in the schedule file
// (the next run time) and a set of rules for what is due, what comes next and what a failure means. Jobs never wait for each other.
export function createScheduler(deps: SchedulerDeps) {
  const { store, jobs } = deps;
  const now = deps.now ?? (() => new Date());
  const running = new Map<string, Promise<void>>();

  // The job's entry, created from the rules when it has none or cannot be used.
  function ensure(job: JobDef, at: Date): Parsed {
    const raw = store.get(job.name);
    const parsed = parse(raw);
    if (typeof parsed !== "string") return parsed;
    if (raw) pushError(`schedule: the entry for ${job.name} cannot be used (${parsed}); it is rebuilt from the rules`);
    const planned = job.rules.initial(at);
    store.update(job.name, { runAt: planned.runAt.toISOString(), kind: planned.kind, running: false, failures: 0, lastStartedAt: undefined });
    return { runAt: planned.runAt, kind: planned.kind, running: false, failures: 0 };
  }

  function finish(job: JobDef, startedAt: Date, outcome: RunResult, signal: AbortSignal): void {
    const endedAt = now();
    // A run the service's shutdown stopped did not finish: its time stays, so after the restart it is made up if still inside its grace or window.
    if (signal.aborted) {
      store.update(job.name, { running: false });
      return;
    }
    const failures = outcome === "failed" ? ((parse(store.get(job.name)) as Partial<Parsed>).failures ?? 0) + 1 : 0;
    const planned = outcome === "failed" ? job.rules.retry(failures, endedAt) : job.rules.after({ startedAt, endedAt });
    store.update(job.name, {
      runAt: planned.runAt.toISOString(),
      kind: planned.kind,
      running: false,
      failures,
      lastEndedAt: endedAt.toISOString(),
      ...(outcome === "done" ? { lastCompletedAt: endedAt.toISOString() } : {}),
    });
  }

  function start(job: JobDef, entry: Parsed, at: Date, signal: AbortSignal): void {
    store.update(job.name, { running: true, lastStartedAt: at.toISOString() });
    if (job.announce) pushLog(`${job.announce} run starting (${entry.kind}, ${etStamp(entry.runAt)} ET)`);
    const promise = (async () => {
      let outcome: RunResult = "failed";
      try {
        outcome = await job.run(at, signal);
      } catch (err) {
        pushError(`${job.name} run crashed: ${errorText(err)}`);
      }
      finish(job, at, outcome, signal);
    })()
      .catch((err: unknown) => pushError(`schedule: could not record the end of the ${job.name} run: ${errorText(err)}`))
      .finally(() => {
        running.delete(job.name);
      });
    running.set(job.name, promise);
  }

  return {
    // Gives every job its entry (from the rules, when it has none) and clears a run that was cut off by a crash. Returns a one-line summary of the next runs.
    init(at: Date = now()): string {
      for (const job of jobs) {
        const entry = ensure(job, at);
        if (entry.running && !running.has(job.name)) {
          pushLog(`${job.name}: the previous run did not finish (the service stopped without cleaning up); the rules decide what happens next`);
          store.update(job.name, { running: false });
        }
      }
      return this.describe();
    },
    tick(at: Date, signal: AbortSignal): void {
      store.refreshIfChanged();
      for (const job of jobs) {
        if (running.has(job.name)) continue;
        const entry = ensure(job, at);
        if (entry.running) {
          store.update(job.name, { running: false });
          entry.running = false;
        }
        const due = job.rules.due(entry, at);
        if (due.action === "wait") continue;
        if (due.action === "skip") {
          store.update(job.name, { runAt: due.next.runAt.toISOString(), kind: due.next.kind });
          if (due.error) pushError(due.error);
          continue;
        }
        start(job, entry, at, signal);
      }
    },
    // The next run of every job, for the start-up log line.
    describe(): string {
      return `schedule: ${jobs
        .map((job) => {
          const entry = parse(store.get(job.name));
          return `${job.name} ${typeof entry === "string" ? "(no entry)" : `${etStamp(entry.runAt)} ET (${entry.kind})`}`;
        })
        .join("; ")}`;
    },
    wait: async (): Promise<void> => {
      await Promise.allSettled([...running.values()]);
      await store.flush();
    },
  };
}
