// free signals: https://194-242-56-10.sslip.io/m/gh
import type { DatabaseSync } from "node:sqlite";
import { STOCK_RUNS_MAX } from "../config.ts";
import { isObject, parseRankings } from "../sentiment/rankings.ts";
import type { Json, JsonObject } from "../sentiment/rankings.ts";
import { stamp, stockStatements } from "./stocks.ts";

export interface SentimentRow {
  run_id: string;
  schema_version: number;
  as_of: string;
  session: string;
  coverage: string;
  signals: string;
  observations: string;
  unranked: string;
  dropped: string;
}

export interface ApplyResult {
  skipped: boolean;
  newStocks: number;
  updatedStocks: number;
  heldSkipped: number;
  unsupportedSkipped: number;
}

const needText = (value: Json | undefined, what: string): string => {
  if (typeof value !== "string" || !value) throw new Error(`the report has no ${what}`);
  return value;
};

// The report becomes one row. signals turns from a list into an object keyed by ticker; each signal is untouched.
export function reportToRow(report: JsonObject): SentimentRow {
  if (typeof report.schema_version !== "number") throw new Error("the report has no schema_version");
  const runId = needText(report.run_id, "run_id");
  const signals: JsonObject = {};
  for (const signal of Array.isArray(report.signals) ? report.signals : []) {
    if (!isObject(signal) || typeof signal.ticker !== "string") throw new Error(`a signal of run ${runId} has no ticker`);
    if (Object.hasOwn(signals, signal.ticker)) throw new Error(`ticker ${signal.ticker} appears twice in run ${runId}`);
    signals[signal.ticker] = signal;
  }
  return {
    run_id: runId,
    schema_version: report.schema_version,
    as_of: needText(report.as_of, "as_of"),
    session: needText(report.session, "session"),
    coverage: JSON.stringify(report.coverage ?? {}),
    signals: JSON.stringify(signals),
    observations: JSON.stringify(report.observations ?? null),
    unranked: JSON.stringify(report.unranked ?? null),
    dropped: JSON.stringify(report.dropped ?? null),
  };
}

// The inverse of reportToRow, in the report's own key order, signals back in rank order.
export function rowToReport(row: SentimentRow): JsonObject {
  const signals = Object.values(JSON.parse(row.signals) as JsonObject)
    .filter(isObject)
    .map((signal, index) => ({ signal, index }))
    .sort((a, b) => Number(a.signal.rank ?? Number.POSITIVE_INFINITY) - Number(b.signal.rank ?? Number.POSITIVE_INFINITY) || a.index - b.index)
    .map(({ signal }) => signal);
  return {
    schema_version: row.schema_version,
    as_of: row.as_of,
    run_id: row.run_id,
    session: row.session,
    coverage: JSON.parse(row.coverage) as Json,
    signals,
    observations: JSON.parse(row.observations) as Json,
    unranked: JSON.parse(row.unranked) as Json,
    dropped: JSON.parse(row.dropped) as Json,
  };
}

// One saved report into the database, in one transaction. A run that is already stored changes nothing.
// A held signal (no fresh evidence, carried over) stays in the run row only: it creates no stock and adds no run id.
// A symbol Coinbase cannot trade (unsupported_symbols, checked less than UNSUPPORTED_RECHECK_MS ago) is not created as a stock either; its signal stays in the run row.
// Every new stock starts with coinbase_supported NULL, which the Coinbase checker fills in.
export function applySentimentReport(db: DatabaseSync, reportText: string, now: Date): ApplyResult {
  const report = parseRankings(reportText);
  if (!report) throw new Error("the report is not a JSON object");
  const row = reportToRow(report);
  const result: ApplyResult = { skipped: false, newStocks: 0, updatedStocks: 0, heldSkipped: 0, unsupportedSkipped: 0 };
  if (db.prepare("SELECT 1 FROM sentiment WHERE run_id = ?").get(row.run_id)) return { ...result, skipped: true };

  const at = stamp(now);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO sentiment (run_id, schema_version, as_of, session, coverage, signals, observations, unranked, dropped) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      row.run_id, row.schema_version, row.as_of, row.session, row.coverage, row.signals, row.observations, row.unranked, row.dropped,
    );
    const stocks = stockStatements(db);
    const addRun = db.prepare("UPDATE stocks SET updated_at = ?1, sentiment_runs = json_array(?2) WHERE symbol = ?3");
    const rotate = db.prepare(
      `UPDATE stocks SET updated_at = ?1, sentiment_runs = (SELECT json_group_array(value) FROM
         (SELECT value FROM (SELECT 0 AS ord, ?2 AS value UNION ALL SELECT key + 1, value FROM json_each(stocks.sentiment_runs)) ORDER BY ord LIMIT ?4))
       WHERE symbol = ?3`,
    );
    for (const [ticker, signal] of Object.entries(JSON.parse(row.signals) as JsonObject)) {
      if (isObject(signal) && signal.status === "held") {
        result.heldSkipped++;
        continue;
      }
      const state = stocks.gate(ticker, now);
      if (state === "blocked") {
        result.unsupportedSkipped++;
      } else if (state === "exists") {
        rotate.run(at, row.run_id, ticker, STOCK_RUNS_MAX);
        result.updatedStocks++;
      } else {
        stocks.create(ticker, at);
        addRun.run(at, row.run_id, ticker);
        result.newStocks++;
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

export function describeApply(result: ApplyResult): string {
  if (result.skipped) return "db: run already stored";
  const held = result.heldSkipped ? `, ${result.heldSkipped} held skipped` : "";
  const unsupported = result.unsupportedSkipped ? `, ${result.unsupportedSkipped} unsupported skipped` : "";
  return `db: ${result.newStocks} new stocks, ${result.updatedStocks} updated${held}${unsupported}`;
}
