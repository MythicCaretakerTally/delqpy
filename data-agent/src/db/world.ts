// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import type { DatabaseSync } from "node:sqlite";
import { STOCK_EVENTS_MAX } from "../config.ts";
import { isObject, parseRankings } from "../sentiment/rankings.ts";
import type { Json, JsonObject } from "../sentiment/rankings.ts";
import { entriesOf } from "../world/topics.ts";
import { stamp, stockStatements } from "./stocks.ts";

export interface WorldRow {
  run_id: string;
  schema_version: number;
  as_of: string;
  coverage: string;
  breaking: string;
  breaking_check: string;
  breaking_log: string;
  pending: string;
  current: string;
  resolved: string;
  unverified: string;
  observations: string;
  dropped: string;
}

export interface WorldApplyResult {
  skipped: boolean;
  newStocks: number;
  pointersUpdated: number;
  unsupportedSkipped: number;
}

// why is only on a pointer the stock-world-event-associator made (src/association/): the world writer's own pointers are {id, run}.
export interface EventPointer {
  id: string;
  run: string;
  why?: string;
}

// The sections whose events are pointed at from stocks. unverified (a claim nobody confirmed) and held entries (carried over, not seen this run) are not.
const POINTED_SECTIONS = ["breaking", "pending", "current", "resolved"] as const;

const needText = (value: Json | undefined, what: string): string => {
  if (typeof value !== "string" || !value) throw new Error(`the world report has no ${what}`);
  return value;
};

// A list of entries becomes an object keyed by event id; each entry is untouched and the key order keeps the list order.
function keyed(report: JsonObject, section: string, runId: string): JsonObject {
  const result: JsonObject = {};
  for (const entry of entriesOf(report, section)) {
    if (typeof entry.id !== "string" || !entry.id) throw new Error(`an entry of ${section} in world run ${runId} has no id`);
    if (Object.hasOwn(result, entry.id)) throw new Error(`event ${entry.id} appears twice in ${section} of world run ${runId}`);
    result[entry.id] = entry;
  }
  return result;
}

// The report becomes one row. A report whose breaking is null is stored with breaking = {}.
export function reportToWorldRow(report: JsonObject): WorldRow {
  if (typeof report.schema_version !== "number") throw new Error("the world report has no schema_version");
  const runId = needText(report.run_id, "run_id");
  return {
    run_id: runId,
    schema_version: report.schema_version,
    as_of: needText(report.as_of, "as_of"),
    coverage: JSON.stringify(report.coverage ?? {}),
    breaking: JSON.stringify(keyed(report, "breaking", runId)),
    breaking_check: JSON.stringify(report.breaking_check ?? null),
    breaking_log: JSON.stringify(Array.isArray(report.breaking_log) ? report.breaking_log : []),
    pending: JSON.stringify(keyed(report, "pending", runId)),
    current: JSON.stringify(keyed(report, "current", runId)),
    resolved: JSON.stringify(keyed(report, "resolved", runId)),
    unverified: JSON.stringify(keyed(report, "unverified", runId)),
    observations: JSON.stringify(report.observations ?? null),
    dropped: JSON.stringify(report.dropped ?? null),
  };
}

// The inverse of reportToWorldRow, in the report's own key order. Entries come back in the order they were stored (object key order).
export function worldRowToReport(row: WorldRow): JsonObject {
  const list = (text: string): Json[] => Object.values(JSON.parse(text) as JsonObject);
  const breaking = list(row.breaking);
  return {
    schema_version: row.schema_version,
    as_of: row.as_of,
    run_id: row.run_id,
    coverage: JSON.parse(row.coverage) as Json,
    breaking: breaking.length ? breaking : null,
    breaking_check: JSON.parse(row.breaking_check) as Json,
    breaking_log: JSON.parse(row.breaking_log) as Json,
    pending: list(row.pending),
    current: list(row.current),
    resolved: list(row.resolved),
    unverified: list(row.unverified),
    observations: JSON.parse(row.observations) as Json,
    dropped: JSON.parse(row.dropped) as Json,
  };
}

const tickersOf = (entry: JsonObject): string[] => {
  const channel = entry.channel;
  const list = isObject(channel) && Array.isArray(channel.tickers) ? channel.tickers : [];
  return [...new Set(list.filter((ticker): ticker is string => typeof ticker === "string" && ticker !== ""))];
};

interface Candidate {
  id: string;
  moves: boolean;
}

// One saved world report into the database, in one transaction. A run that is already stored changes nothing.
// Every event goes into the run row. For an event that names tickers (pending, current, resolved or breaking, and not held) each ticker's stock
// gets a pointer {id, run}: an event that is new or changed goes to the front with this run (never twice), keeping STOCK_EVENTS_MAX; an unchanged event
// that has no pointer yet only fills a free slot at the end, so events never cycle in and out. A ticker without a stock gets one (empty sentiment_runs,
// coinbase_supported NULL) unless it is on the unsupported list, exactly as for sentiment.
export function applyWorldReport(db: DatabaseSync, reportText: string, now: Date): WorldApplyResult {
  const report = parseRankings(reportText);
  if (!report) throw new Error("the world report is not a JSON object");
  const row = reportToWorldRow(report);
  const result: WorldApplyResult = { skipped: false, newStocks: 0, pointersUpdated: 0, unsupportedSkipped: 0 };
  if (db.prepare("SELECT 1 FROM world WHERE run_id = ?").get(row.run_id)) return { ...result, skipped: true };

  const perTicker = new Map<string, Candidate[]>();
  for (const section of POINTED_SECTIONS) {
    for (const entry of entriesOf(report, section)) {
      if (entry.held === true || typeof entry.id !== "string") continue;
      const moves = entry.change !== "unchanged";
      for (const ticker of tickersOf(entry)) {
        const list = perTicker.get(ticker) ?? [];
        const same = list.find((item) => item.id === entry.id);
        if (same) same.moves ||= moves;
        else list.push({ id: entry.id, moves });
        perTicker.set(ticker, list);
      }
    }
  }

  const at = stamp(now);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO world (run_id, schema_version, as_of, coverage, breaking, breaking_check, breaking_log, pending, current, resolved, unverified, observations, dropped) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      row.run_id, row.schema_version, row.as_of, row.coverage, row.breaking, row.breaking_check, row.breaking_log, row.pending, row.current, row.resolved, row.unverified, row.observations, row.dropped,
    );
    const stocks = stockStatements(db);
    const read = db.prepare("SELECT associated_world_events AS list FROM stocks WHERE symbol = ?");
    const write = db.prepare("UPDATE stocks SET associated_world_events = ?, updated_at = ? WHERE symbol = ?");
    for (const [ticker, candidates] of perTicker) {
      const state = stocks.gate(ticker, now);
      if (state === "blocked") {
        result.unsupportedSkipped++;
        continue;
      }
      if (state === "new") {
        stocks.create(ticker, at);
        result.newStocks++;
      }
      const current = JSON.parse((read.get(ticker) as { list: string }).list) as EventPointer[];
      const moved = candidates.filter((item) => item.moves).map((item): EventPointer => ({ id: item.id, run: row.run_id }));
      const movedIds = new Set(moved.map((pointer) => pointer.id));
      const next = [...moved, ...current.filter((pointer) => !movedIds.has(pointer.id))].slice(0, STOCK_EVENTS_MAX);
      for (const item of candidates) {
        if (item.moves || next.length >= STOCK_EVENTS_MAX || next.some((pointer) => pointer.id === item.id)) continue;
        next.push({ id: item.id, run: row.run_id });
      }
      const before = JSON.stringify(current);
      const after = JSON.stringify(next);
      if (after !== before) {
        write.run(after, at, ticker);
        result.pointersUpdated += next.filter((pointer) => pointer.run === row.run_id).length;
      }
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
  return result;
}

export function describeWorldApply(result: WorldApplyResult): string {
  if (result.skipped) return "db: world run already stored";
  const unsupported = result.unsupportedSkipped ? `, ${result.unsupportedSkipped} unsupported skipped` : "";
  return `db: world run stored, ${result.pointersUpdated} stock pointers updated, ${result.newStocks} new stocks${unsupported}`;
}
