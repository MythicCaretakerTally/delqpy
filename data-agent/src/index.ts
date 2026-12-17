// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ASSOCIATION_ENABLED, CHECKER_ENABLED, CLEANUP_ENABLED, CLEANUP_SLOT_HOURS_UTC, DB_FILE, DB_SCHEMA_FILE, LISTINGS_ENABLED, PROFILE_ENABLED, SCHEDULE_FILE, TICK_MS, UNSUPPORTED_PRUNE_ENABLED, WORLD_ENABLED } from "./config.ts";
import { createAssociationJob } from "./association/job.ts";
import { createCheckerJob } from "./coinbase/checker.ts";
import { runClaudeCheck } from "./coinbase/claude.ts";
import { createBackupRunner } from "./db/backup.ts";
import { runCleanup } from "./db/cleanup.ts";
import { openDatabase } from "./db/database.ts";
import { runPrune } from "./db/prune.ts";
import { createListingsJob } from "./listings/index.ts";
import { pushError } from "./logging/errors.ts";
import { pushLog } from "./logging/logs.ts";
import { createProfileJob } from "./profile/job.ts";
import { flushSlack } from "./logging/slack.ts";
import { ASSOCIATION_SPEC, SENTIMENT_SPEC, WORLD_SPEC } from "./schedule.ts";
import { backupRules, listingsRules, pruneRules, researcherRules } from "./scheduler/rules.ts";
import { createScheduler } from "./scheduler/scheduler.ts";
import type { JobDef } from "./scheduler/scheduler.ts";
import { createScheduleStore } from "./scheduler/store.ts";
import { baseDeps } from "./cycle.ts";
import { defaultDeps, recoverSnapshot, runSentimentCycle, waitForUploads } from "./sentiment/run.ts";
import { sleep } from "./storage/common.ts";
import { uploadToR2 } from "./storage/r2.ts";
import { saveToRecovery } from "./storage/recovery.ts";
import { recoverWorld, runWorldCycle, worldDeps } from "./world/run.ts";

const SHUTDOWN_WAIT_MS = 60_000;
let db: DatabaseSync | undefined;
let checkerJob: ReturnType<typeof createCheckerJob> | undefined;
let listingsJob: ReturnType<typeof createListingsJob> | undefined;
let profileJob: ReturnType<typeof createProfileJob> | undefined;
let associationJob: ReturnType<typeof createAssociationJob> | undefined;
let scheduler: ReturnType<typeof createScheduler> | undefined;
const stop = new AbortController();
let timer: NodeJS.Timeout | undefined;
let shuttingDown = false;

const errorText = (err: unknown) => (err instanceof Error ? (err.stack ?? err.message) : String(err));

// Every second. The time-driven jobs (the two researchers, the database backup, the symbol lists and the blacklist cleanup) run from the persistent
// schedule in data-agent/state/schedule.json (the associator's passes too); the Coinbase checker, the stock profile job and the associator's poll for
// new stocks watch the database for work on their own.
function tick(): void {
  const now = new Date();
  try {
    scheduler?.tick(now, stop.signal);
  } catch (err) {
    pushError(`scheduler tick failed: ${errorText(err)}`);
  }
  try {
    checkerJob?.tick(now, stop.signal);
  } catch (err) {
    pushError(`coinbase check failed: ${errorText(err)}`);
  }
  try {
    profileJob?.tick(now);
  } catch (err) {
    pushError(`stock profile check failed: ${errorText(err)}`);
  }
  try {
    associationJob?.tick(now, stop.signal);
  } catch (err) {
    pushError(`association check failed: ${errorText(err)}`);
  }
}

async function shutdown(signal: string, code: number): Promise<void> {
  if (shuttingDown) process.exit(1);
  shuttingDown = true;
  clearInterval(timer);
  pushLog(`data-agent shutting down (${signal})`);
  stop.abort();
  await Promise.race([Promise.allSettled([scheduler?.wait(), waitForUploads(), checkerJob?.wait(), profileJob?.wait(), associationJob?.wait()]), sleep(SHUTDOWN_WAIT_MS)]);
  try {
    db?.close();
  } catch (err) {
    pushError(`shutdown: could not close the database cleanly: ${errorText(err)}`);
  }
  await flushSlack();
  process.exit(code);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => void shutdown(signal, 0));
}
process.on("uncaughtException", (err) => {
  pushError(`uncaught exception: ${errorText(err)}`);
  void shutdown("uncaughtException", 1);
});
process.on("unhandledRejection", (err) => {
  pushError(`unhandled rejection: ${errorText(err)}`);
  void shutdown("unhandledRejection", 1);
});

await recoverSnapshot();
await recoverWorld();
if (LISTINGS_ENABLED) listingsJob = createListingsJob();
let backupRunner: ReturnType<typeof createBackupRunner> | undefined;
try {
  db = openDatabase(DB_FILE, DB_SCHEMA_FILE);
  backupRunner = createBackupRunner({
    db,
    workDir: dirname(DB_FILE),
    upload: (key, content, signal) => uploadToR2(key, content, signal, { contentType: "application/gzip" }),
    saveRecovery: (key, content) => saveToRecovery(key, content),
  });
  if (PROFILE_ENABLED && listingsJob) profileJob = createProfileJob({ db, listings: listingsJob });
  if (CHECKER_ENABLED) {
    checkerJob = createCheckerJob({
      db,
      runCheck: (symbols, signal) => runClaudeCheck(symbols, signal),
      upload: (key, text, signal) => uploadToR2(key, text, signal),
      saveRecovery: (key, text) => saveToRecovery(key, text),
    });
  }
  if (ASSOCIATION_ENABLED) associationJob = createAssociationJob({ ...baseDeps, db });
} catch (err) {
  pushError(`startup: could not open the database, the sentiment researcher runs without it: ${errorText(err)}`);
}

const jobs: JobDef[] = [
  {
    name: "sentiment",
    announce: "sentiment",
    rules: researcherRules({ label: "sentiment", spec: SENTIMENT_SPEC }),
    run: async (_at, signal) => {
      await runSentimentCycle(signal, { ...defaultDeps, db });
      return "done";
    },
  },
];
if (WORLD_ENABLED) {
  jobs.push({
    name: "world",
    announce: "world",
    rules: researcherRules({ label: "world", spec: WORLD_SPEC }),
    run: async (_at, signal) => {
      await runWorldCycle(signal, { ...worldDeps, db });
      return "done";
    },
  });
}
const association = associationJob;
if (association) {
  jobs.push({
    name: "association",
    announce: "association",
    rules: researcherRules({ label: "association", spec: ASSOCIATION_SPEC }),
    run: async (_at, signal) => {
      await association.runPass(signal);
      return "done";
    },
  });
}
const runner = backupRunner;
if (runner) jobs.push({ name: "backup", rules: backupRules(), run: (at, signal) => runner.run(at, signal) });
const lists = listingsJob;
if (lists) jobs.push({ name: "listings", rules: listingsRules({ oldestFetchMs: () => lists.oldestFetchMs() }), run: (_at, signal) => lists.refresh(signal) });
const openDb = db;
if (openDb && UNSUPPORTED_PRUNE_ENABLED) jobs.push({ name: "unsupported-prune", rules: pruneRules(), run: async (at) => runPrune(openDb, at) });
if (openDb && CLEANUP_ENABLED) jobs.push({ name: "cleanup", rules: backupRules(CLEANUP_SLOT_HOURS_UTC), run: async (at) => runCleanup(openDb, at) });

const store = createScheduleStore(SCHEDULE_FILE);
store.load();
scheduler = createScheduler({ store, jobs });
pushLog("data-agent started");
pushLog(scheduler.init());
timer = setInterval(tick, TICK_MS);
