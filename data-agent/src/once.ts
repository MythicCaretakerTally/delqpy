import type { DatabaseSync } from "node:sqlite";
import { createAssociationJob } from "./association/job.ts";
import { DB_FILE, DB_SCHEMA_FILE } from "./config.ts";
import { baseDeps } from "./cycle.ts";
import { runCleanup } from "./db/cleanup.ts";
import { openDatabase } from "./db/database.ts";
import { pushError } from "./logging/errors.ts";
import { flushSlack } from "./logging/slack.ts";
import { defaultDeps, recoverSnapshot, runSentimentCycle, waitForUploads } from "./sentiment/run.ts";
import { recoverWorld, runWorldCycle, worldDeps } from "./world/run.ts";

const stop = new AbortController();
process.on("SIGINT", () => stop.abort());

// npm run once              the sentiment researcher, once
// npm run once -- world     the world researcher, once
// npm run once -- associate one stock-world-event-associator pass: every stock that is due, in batches (DATA_AGENT_DB_FILE can point at a copy of the database)
// npm run once -- cleanup   one stock cleanup run (add --dry to only log what it would delete; DATA_AGENT_DB_FILE can point at a copy of the database)
const mode = process.argv[2];
const world = mode === "world";
const associate = mode === "associate";
const cleanup = mode === "cleanup";
if (world) await recoverWorld();
else if (!associate && !cleanup) await recoverSnapshot();
let db: DatabaseSync | undefined;
try {
  db = openDatabase(DB_FILE, DB_SCHEMA_FILE);
} catch (err) {
  pushError(`could not open the database, the run goes on without it: ${err instanceof Error ? err.message : String(err)}`);
}
if (associate) {
  if (db) {
    const job = createAssociationJob({ ...baseDeps, db });
    await job.runPass(stop.signal);
    await job.wait();
  } else {
    pushError("the association pass needs the database and could not open it");
  }
} else if (cleanup) {
  if (db) console.log(`stock cleanup: ${runCleanup(db, new Date(), process.argv[3] === "--dry" ? { dryRun: true } : {})}`);
  else pushError("the cleanup needs the database and could not open it");
} else if (world) await runWorldCycle(stop.signal, { ...worldDeps, db });
else await runSentimentCycle(stop.signal, { ...defaultDeps, db });
db?.close();
await waitForUploads();
await flushSlack();
