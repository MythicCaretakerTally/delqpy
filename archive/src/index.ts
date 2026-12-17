// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { TICK_MS, TIMING_TEST_MODE } from "./config.ts";
import { pushError } from "./logging/errors.ts";
import { pushLog } from "./logging/logs.ts";
import { flushSlack } from "./logging/slack.ts";
import { verifyModel } from "./model.ts";
import { readSchedule, updateEntry } from "./scheduling/schedule.ts";
import { setBusyProbe, syncAtShutdown } from "./storage/gitSync.ts";
import { TASKS } from "./tasks.ts";
import type { ScheduledTask } from "./tasks.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const running = new Map<string, { abort: AbortController; done: Promise<void> }>();
setBusyProbe((agent) => running.has(agent));
let shuttingDown = false;
let lastScheduleError = "";

async function execute(task: ScheduledTask, lastCompletedAt: string | undefined, signal: AbortSignal): Promise<void> {
  try {
    const result = await task.run(lastCompletedAt, signal);
    if (result.status === "interrupted") return;

    const runAt = new Date(result.endedAt.getTime() + task.intervalMs(result.endedAt)).toISOString();
    if (result.status === "ok") {
      console.log(`[${result.endedAt.toISOString()}] ${task.name} result:\n${result.text}`);
      await updateEntry(task.name, { runAt, lastCompletedAt: result.endedAt.toISOString() });
    } else {
      await updateEntry(task.name, { runAt });
    }
  } catch (err) {
    pushError(`run (${task.name}): unexpected error: ${err instanceof Error ? err.stack : String(err)}`);
    try {
      await updateEntry(task.name, { runAt: new Date(Date.now() + task.intervalMs(new Date())).toISOString() });
    } catch {}
  }
}

function start(task: ScheduledTask, lastCompletedAt: string | undefined): void {
  console.log(`[${new Date().toISOString()}] starting ${task.name}`);
  const abort = new AbortController();
  const done = execute(task, lastCompletedAt, abort.signal).finally(() => running.delete(task.name));
  running.set(task.name, { abort, done });
}

async function tick(): Promise<void> {
  let schedule;
  try {
    schedule = await readSchedule();
    lastScheduleError = "";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message !== lastScheduleError) {
      lastScheduleError = message;
      pushError(`schedule: skipping ticks until fixed: ${message}`);
    }
    return;
  }

  for (const task of TASKS) {
    if (shuttingDown || running.has(task.name)) continue;
    const entry = schedule[task.name];
    if (entry && Date.now() < Date.parse(entry.runAt)) continue;
    if (task.due && !task.due(new Date())) {
      // Overdue outside its hours (a restart at night, at the weekend): skip to the next time without running and without touching lastCompletedAt.
      const now = new Date();
      try {
        await updateEntry(task.name, { runAt: new Date(now.getTime() + task.intervalMs(now)).toISOString() });
      } catch (err) {
        pushError(`schedule (${task.name}): could not move the run to its next time: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }
    const exclusiveRunning = TASKS.some((other) => other.exclusive && running.has(other.name));
    if (exclusiveRunning || (task.exclusive && running.size > 0)) continue;
    start(task, entry?.lastCompletedAt);
  }
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    console.error(`${signal} again, forcing exit`);
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`${signal} received, stopping runs and cleaning up sessions (repeat to force exit)`);
  const active = [...running.values()];
  for (const run of active) run.abort.abort();
  await Promise.all(active.map((run) => run.done));
  await syncAtShutdown();
  await flushSlack();
  process.exit(0);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => void shutdown(signal));
}

async function main(): Promise<void> {
  if (!(await verifyModel())) {
    await flushSlack();
    process.exit(1);
  }
  if (TIMING_TEST_MODE) {
    const notice = "TIMING TEST MODE is ON: fast test timings, the report writers ignore report hours, and the schedule is kept in STATE/schedule-test.json. Set TIMING_TEST_MODE to false in src/config.ts for production.";
    console.warn(`[${new Date().toISOString()}] ${notice}`);
    pushLog(notice);
  }
  while (!shuttingDown) {
    await tick();
    await sleep(TICK_MS);
  }
}

await main();
