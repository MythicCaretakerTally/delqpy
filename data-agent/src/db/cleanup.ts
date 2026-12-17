import type { DatabaseSync } from "node:sqlite";
import { CLEANUP_DRY_RUN, CLEANUP_MAX_DELETES, CLEANUP_SENTIMENT_RUNS, CLEANUP_WORLD_RUNS } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";

// The stock cleanup: a list of tasks the scheduler runs a few times a day (job "cleanup"). Each task finds rows that no longer earn their place and deletes
// them. Each task is one entry in TASKS, so a new one is a new entry. The weekly blacklist cleanup (src/db/prune.ts) is a separate job, not part of this list.

export interface CleanupOptions {
  // true: report what would be deleted, delete nothing.
  dryRun: boolean;
  // An event counts as recent when it is in any section of one of this many newest world runs.
  worldRuns: number;
  // A stock counts as recently reported when one of the runs in its sentiment_runs is among this many newest sentiment runs.
  sentimentRuns: number;
  // At most this many rows are deleted by one task in one run; the rest wait for the next run.
  maxDeletes: number;
}

export const CLEANUP_DEFAULTS: CleanupOptions = { dryRun: CLEANUP_DRY_RUN, worldRuns: CLEANUP_WORLD_RUNS, sentimentRuns: CLEANUP_SENTIMENT_RUNS, maxDeletes: CLEANUP_MAX_DELETES };

export interface TaskResult {
  // The symbols deleted (or, in a dry run, the ones that would be).
  symbols: string[];
  // Stale rows over the limit, left for the next run.
  waiting: number;
}

export interface CleanupTask {
  name: string;
  run: (db: DatabaseSync, options: CleanupOptions) => TaskResult;
  // The Slack line for a run that deleted (or would delete) something.
  line: (result: TaskResult, options: CleanupOptions) => string;
}

const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

// The event ids of a stock's pointer list, or undefined when the text is not a list of pointers that each have a text id.
function pointerIds(text: string): string[] | undefined {
  try {
    const list: unknown = JSON.parse(text);
    if (!Array.isArray(list)) return undefined;
    const ids: string[] = [];
    for (const pointer of list) {
      const id = (pointer as { id?: unknown } | null)?.id;
      if (typeof id !== "string") return undefined;
      ids.push(id);
    }
    return ids;
  } catch {
    return undefined;
  }
}

// The run ids in a stock's sentiment_runs list, or undefined when the text is not a list of text ids.
function runIds(text: string): string[] | undefined {
  try {
    const list: unknown = JSON.parse(text);
    return Array.isArray(list) && list.every((id) => typeof id === "string") ? (list as string[]) : undefined;
  } catch {
    return undefined;
  }
}

// The ids of the events in the newest `runs` world runs, any section (the world_entries view covers all five), or undefined when fewer runs are stored:
// with too little history nothing can be called stale.
function recentWorldEventIds(db: DatabaseSync, runs: number): Set<string> | undefined {
  const newest = db.prepare("SELECT run_id FROM world ORDER BY as_of DESC, run_id DESC LIMIT ?").all(runs) as { run_id: string }[];
  if (newest.length === 0 || newest.length < runs) return undefined;
  const marks = newest.map(() => "?").join(", ");
  return new Set((db.prepare(`SELECT DISTINCT id FROM world_entries WHERE run_id IN (${marks})`).all(...newest.map((run) => run.run_id)) as { id: string }[]).map((row) => row.id));
}

// Deletes the chosen rows in one transaction. Each row is read again first and kept if its two list columns are not exactly what the task saw (it gained
// sentiment, was reported again, or its pointers changed in the meantime). Returns the symbols deleted.
function deleteChosen(db: DatabaseSync, chosen: { symbol: string; runs: string; pointers: string }[]): string[] {
  const read = db.prepare("SELECT sentiment_runs AS runs, associated_world_events AS pointers FROM stocks WHERE symbol = ?");
  const remove = db.prepare("DELETE FROM stocks WHERE symbol = ?");
  const deleted: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of chosen) {
      const now = read.get(row.symbol) as { runs: string; pointers: string } | undefined;
      if (!now || now.runs !== row.runs || now.pointers !== row.pointers) continue;
      remove.run(row.symbol);
      deleted.push(row.symbol);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // the original error is the one that matters
    }
    throw err;
  }
  return deleted;
}

interface Candidate {
  symbol: string;
  runs: string;
  pointers: string;
}

const NONE: TaskResult = { symbols: [], waiting: 0 };

// Common ending of both tasks: cap the stale rows, then report them (dry run) or delete them.
function finish(db: DatabaseSync, stale: Candidate[], options: CleanupOptions): TaskResult {
  if (!stale.length) return NONE;
  const chosen = stale.slice(0, options.maxDeletes);
  const waiting = stale.length - chosen.length;
  if (options.dryRun) return { symbols: chosen.map((row) => row.symbol), waiting };
  return { symbols: deleteChosen(db, chosen), waiting };
}

// A world-only stock is a row the sentiment researcher never reported (sentiment_runs is empty): it exists because a world event named its ticker.
// It is deleted when none of the events it points at is in the worldRuns newest world runs (any section of a run counts as a mention). The rule counts
// runs, not hours, so a weekend or a stopped world researcher ages nothing; with fewer stored runs than that it does nothing. A row whose pointer list cannot be
// read is left alone. Inside the delete transaction each row is read again and kept if it gained sentiment or its pointers changed in the meantime.
export function worldOnlyStocks(db: DatabaseSync, options: CleanupOptions): TaskResult {
  const recent = recentWorldEventIds(db, options.worldRuns);
  if (!recent) return NONE;
  const candidates = db
    .prepare("SELECT symbol, sentiment_runs AS runs, associated_world_events AS pointers FROM stocks WHERE json_array_length(sentiment_runs) = 0 AND json_array_length(associated_world_events) > 0 ORDER BY symbol")
    .all() as unknown as Candidate[];
  const stale = candidates.filter((row) => {
    const ids = pointerIds(row.pointers);
    return ids !== undefined && ids.length > 0 && ids.every((id) => !recent.has(id));
  });
  return finish(db, stale, options);
}

// A stale sentiment stock is a row sentiment reported once (sentiment_runs is not empty) and has stopped reporting: none of the runs in its list is among the
// sentimentRuns newest sentiment runs. It is kept while a live world event still names it: it is deleted only when none of its events is in the worldRuns newest
// world runs either (a stock with no pointers passes that test). Both counts are runs, not hours, so a weekend ages nothing; with fewer stored runs than either
// window it does nothing. A row whose lists cannot be read is left alone. World-only stocks (empty sentiment_runs) belong to worldOnlyStocks.
export function staleSentimentStocks(db: DatabaseSync, options: CleanupOptions): TaskResult {
  const recentEvents = recentWorldEventIds(db, options.worldRuns);
  if (!recentEvents) return NONE;
  const newest = db.prepare("SELECT run_id FROM sentiment ORDER BY as_of DESC, run_id DESC LIMIT ?").all(options.sentimentRuns) as { run_id: string }[];
  if (newest.length === 0 || newest.length < options.sentimentRuns) return NONE;
  const recentRuns = new Set(newest.map((run) => run.run_id));
  const candidates = db
    .prepare("SELECT symbol, sentiment_runs AS runs, associated_world_events AS pointers FROM stocks WHERE json_array_length(sentiment_runs) > 0 ORDER BY symbol")
    .all() as unknown as Candidate[];
  const stale = candidates.filter((row) => {
    const runs = runIds(row.runs);
    const ids = pointerIds(row.pointers);
    return runs !== undefined && ids !== undefined && runs.every((id) => !recentRuns.has(id)) && ids.every((id) => !recentEvents.has(id));
  });
  return finish(db, stale, options);
}

const plural = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;
const verb = (options: CleanupOptions) => (options.dryRun ? "would delete" : "deleted");
const dry = (options: CleanupOptions) => (options.dryRun ? " (dry run)" : "");
const waitingNote = (result: TaskResult) => (result.waiting ? ` | ${result.waiting} more wait for the next run` : "");

export const TASKS: readonly CleanupTask[] = [
  {
    name: "stock",
    run: worldOnlyStocks,
    line: (result, options) =>
      `stock cleanup${dry(options)}: ${verb(options)} ${plural(result.symbols.length, "world-only stock")}, none of their events in the last ${options.worldRuns} world runs (${result.symbols.join(", ")})${waitingNote(result)}`,
  },
  {
    name: "sentiment",
    run: staleSentimentStocks,
    line: (result, options) =>
      `sentiment cleanup${dry(options)}: ${verb(options)} ${plural(result.symbols.length, "stale sentiment stock")}, not in the last ${options.sentimentRuns} sentiment runs and none of their events in the last ${options.worldRuns} world runs (${result.symbols.join(", ")})${waitingNote(result)}`,
  },
];

// The cleanup run the scheduler starts a few times a day. Every task runs; one that throws is a pushError and the others still run. It logs one line per task
// that deleted (or, in a dry run, would delete) something and stays silent otherwise. "failed" makes the scheduler plan the next slot.
export function runCleanup(db: DatabaseSync, _at: Date, overrides: Partial<CleanupOptions> = {}, tasks: readonly CleanupTask[] = TASKS): "done" | "failed" {
  const options: CleanupOptions = { ...CLEANUP_DEFAULTS, ...overrides };
  let failed = false;
  for (const task of tasks) {
    try {
      const result = task.run(db, options);
      if (result.symbols.length) pushLog(task.line(result, options));
    } catch (err) {
      failed = true;
      pushError(`${task.name} cleanup failed, it will be tried again: ${errorText(err)}`);
    }
  }
  return failed ? "failed" : "done";
}
