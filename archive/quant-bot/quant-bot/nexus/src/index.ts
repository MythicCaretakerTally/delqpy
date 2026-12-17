import {
  CURSOR_FILE,
  DATA_DIR,
  DATA_IS_DEFAULT,
  DB_FILE,
  GIT_BOT,
  GIT_COMMAND_TIMEOUT_MS,
  GIT_SYNC_BRANCH,
  GIT_SYNC_STALE_MS,
  loadEnv,
  loadSettings,
  STATE_DIR,
  STATE_IS_DEFAULT,
} from "./config.ts";
import { createDatabaseBackup } from "./db/backup.ts";
import { openDatabase } from "./db/database.ts";
import { createReportStore } from "./db/reports.ts";
import { createDbBackupJob } from "./jobs/db-backup.ts";
import { createGitSyncJob } from "./jobs/git-sync.ts";
import { createIngressDataJob } from "./jobs/ingress-data.ts";
import { describeError, pushError } from "./logging/errors.ts";
import { pushLog } from "./logging/logs.ts";
import { flushSlack } from "./logging/slack.ts";
import { createScheduler } from "./scheduling/scheduler.ts";
import { sleep } from "./scheduling/sleep.ts";
import { createCursorStore } from "./state/cursor.ts";
import { loadR2Settings } from "./storage/r2.ts";

const INTERVAL_MS = 1000;
const SHUTDOWN_GRACE_MS = 5000;
const CRASH_FLUSH_MS = 5000;

const stop = new AbortController();
let stopping = false;
let crashing = false;

function crash(error: unknown): void {
  if (crashing) process.exit(1);
  crashing = true;
  pushError(`fatal: ${describeError(error)}`);
  void flushSlack(CRASH_FLUSH_MS).finally(() => process.exit(1));
}

process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(name, () => {
    if (stopping) {
      pushLog(`[nexus] ${name} received again, forcing exit`);
      process.exit(1);
    }
    stopping = true;
    pushLog(`[nexus] ${name} received, stopping after the current cycle`);
    stop.abort();
  });
}

async function main(): Promise<void> {
  const getSettings = () => loadSettings(loadEnv());
  const settings = getSettings();
  if (!settings.ok) {
    pushError(`startup: ${settings.reason}`);
    await flushSlack();
    process.exit(1);
  }

  let db: ReturnType<typeof openDatabase>;
  try {
    db = openDatabase(DB_FILE);
  } catch (error) {
    pushError(`startup: could not open the database: ${error instanceof Error ? error.message : "unknown error"}`);
    await flushSlack();
    process.exit(1);
  }

  const ingressData = createIngressDataJob({ getSettings, cursor: createCursorStore(CURSOR_FILE), reports: createReportStore(db) });
  const check = await ingressData.check(stop.signal);
  if (!check.ok && !stop.signal.aborted) {
    if (check.fatal) {
      pushError(`startup: ingress self-check failed: ${check.reason}`);
      await flushSlack();
      process.exit(1);
    }
    pushError(`startup: ingress self-check failed, nexus keeps running and will retry: ${check.reason}`);
  }

  // Only for the real state folder: tests and scratch copies override it and must never touch git.
  const gitSync = STATE_IS_DEFAULT
    ? createGitSyncJob({
        stateDir: STATE_DIR,
        branch: GIT_SYNC_BRANCH,
        bot: GIT_BOT,
        timeoutMs: GIT_COMMAND_TIMEOUT_MS,
        staleMs: GIT_SYNC_STALE_MS,
        alert: pushError,
        notice: pushLog,
      })
    : undefined;

  // Only for the real data folder: tests and scratch copies override it and must never upload to R2.
  const dbBackup = DATA_IS_DEFAULT
    ? createDbBackupJob({
        backup: createDatabaseBackup(db),
        dir: DATA_DIR,
        getSettings: () => loadR2Settings(loadEnv()),
        alert: pushError,
        notice: pushLog,
      })
    : undefined;
  const scheduler = createScheduler({ jobs: [ingressData, ...(gitSync ? [gitSync] : []), ...(dbBackup ? [dbBackup] : [])] });

  pushLog(`[nexus] started, one cycle every ${INTERVAL_MS} ms`);

  let nextAt = Date.now();
  while (!stop.signal.aborted) {
    // A failing poll is reported and never stops the loop (deliberate).
    try {
      scheduler.poll(Date.now());
    } catch (error) {
      pushError(`loop: poll failed: ${describeError(error)}`);
    }

    // Fixed cadence. An overrunning cycle re-anchors the schedule instead of bursting to catch up.
    nextAt += INTERVAL_MS;
    const wait = nextAt - Date.now();
    if (wait > 0) {
      await sleep(wait, stop.signal);
    } else {
      nextAt = Date.now();
    }
  }

  await scheduler.stop(SHUTDOWN_GRACE_MS);
  await gitSync?.flush();
  try {
    db.close();
  } catch (error) {
    pushError(`shutdown: could not close the database cleanly: ${error instanceof Error ? error.message : "unknown error"}`);
  }
  pushLog("[nexus] stopped");
  await flushSlack();
  process.exit(0);
}

main().catch(crash);
