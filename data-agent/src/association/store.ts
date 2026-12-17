// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import type { DatabaseSync } from "node:sqlite";
import { ASSOCIATION_IN_PLAY_MS, ASSOCIATION_RECHECK_MS, STOCK_EVENTS_MAX } from "../config.ts";
import { stamp } from "../db/stocks.ts";
import type { EventPointer } from "../db/world.ts";
import type { SlimEvent, StockRecord } from "./kickoff.ts";
import type { Link } from "./reply.ts";

// The SQL of the stock-world-event-associator: which world events to show, which stocks to ask about, and how an answer is written.
// A stock's signal is parsed here in code (not with a SQL path), so a ticker with a dot in it is safe.

type Json = { [key: string]: unknown };
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export interface WorldRun {
  runId: string;
  asOf: string;
}

// The newest stored world run, or undefined when there is none yet.
export function latestWorldRun(db: DatabaseSync): WorldRun | undefined {
  const row = db.prepare("SELECT run_id, as_of FROM world ORDER BY as_of DESC, run_id DESC LIMIT 1").get() as { run_id: string; as_of: string } | undefined;
  return row ? { runId: row.run_id, asOf: row.as_of } : undefined;
}

// The sections whose events are shown, in this order. The same sections the world writer points stocks at (src/db/world.ts), without unverified claims.
const SECTIONS = ["breaking", "current", "pending", "resolved"] as const;

// The events of one world run: breaking, current, pending and resolved, each section in its stored order (the report's rank order), held entries
// (carried over without a fresh look) skipped, and every event cut down to what the agent needs.
export function worldEvents(db: DatabaseSync, runId: string): SlimEvent[] {
  const select = db.prepare("SELECT id, entry FROM world_entries WHERE run_id = ? AND section = ?");
  const events: SlimEvent[] = [];
  for (const section of SECTIONS) {
    for (const row of select.all(runId, section) as { id: string; entry: string }[]) {
      let entry: unknown;
      try {
        entry = JSON.parse(row.entry);
      } catch {
        continue;
      }
      if (!isObject(entry) || entry.held === true) continue;
      const impact = isObject(entry.impact) ? entry.impact : undefined;
      events.push({
        id: row.id,
        section,
        title: entry.title,
        category: entry.category,
        affects: entry.affects,
        channel: entry.channel,
        summary: entry.summary,
        impact: { text: impact?.text, direction: impact?.direction },
      });
    }
  }
  return events;
}

export interface DueOptions {
  // poll: only stocks never asked (new stocks). pass: also the stocks whose check is old enough and for which a newer world run exists.
  mode: "poll" | "pass";
  now: Date;
  limit: number;
  // The newest world run id.
  latestRunId: string;
  skip?: ReadonlySet<string>;
  inPlayMs?: number;
  recheckMs?: number;
}

export interface DueResult {
  stocks: StockRecord[];
  // Eligible stocks whose signal could not be read from the sentiment table (the caller reports and parks them).
  unreadable: string[];
}

interface DueRow {
  symbol: string;
  company: string;
  sector: string | null;
  industry: string | null;
  country: string | null;
  etf: number | null;
  checked_run: string | null;
  checked_at: string | null;
  signal_run: string;
  signal_as_of: string;
}

// The stocks to ask about now, never-asked first, then the oldest check first, then by symbol. A stock qualifies when Coinbase can trade it, it has a
// profile (company), and its newest signal (sentiment_runs[0], the newest run with a fresh signal) is at most inPlayMs old; then the mode decides.
export function dueStocks(db: DatabaseSync, options: DueOptions): DueResult {
  const { mode, now, limit, latestRunId, skip = new Set<string>(), inPlayMs = ASSOCIATION_IN_PLAY_MS, recheckMs = ASSOCIATION_RECHECK_MS } = options;
  const rows = db
    .prepare(
      `SELECT s.symbol, s.company, s.sector, s.industry, s.country, s.etf, s.world_checked_run AS checked_run, s.world_checked_at AS checked_at,
              se.run_id AS signal_run, se.as_of AS signal_as_of
       FROM stocks s JOIN sentiment se ON se.run_id = json_extract(s.sentiment_runs, '$[0]')
       WHERE s.coinbase_supported = 1 AND s.company IS NOT NULL
       ORDER BY s.world_checked_at IS NOT NULL, s.world_checked_at, s.symbol`,
    )
    .all() as unknown as DueRow[];
  const nowMs = now.getTime();
  const signalsOf = new Map<string, Json | undefined>();
  const readSignals = (runId: string): Json | undefined => {
    if (!signalsOf.has(runId)) {
      let signals: Json | undefined;
      try {
        const row = db.prepare("SELECT signals FROM sentiment WHERE run_id = ?").get(runId) as { signals: string } | undefined;
        const parsed: unknown = row ? JSON.parse(row.signals) : undefined;
        signals = isObject(parsed) ? parsed : undefined;
      } catch {
        signals = undefined;
      }
      signalsOf.set(runId, signals);
    }
    return signalsOf.get(runId);
  };

  const stocks: StockRecord[] = [];
  const unreadable: string[] = [];
  for (const row of rows) {
    if (stocks.length >= limit) break;
    if (skip.has(row.symbol)) continue;
    if (!(nowMs - Date.parse(row.signal_as_of) <= inPlayMs)) continue;
    const never = row.checked_at === null;
    if (mode === "poll") {
      if (!never) continue;
    } else if (!never) {
      const checkedMs = Date.parse(row.checked_at as string);
      const old = Number.isNaN(checkedMs) || checkedMs <= nowMs - recheckMs;
      if (!old || row.checked_run === latestRunId) continue;
    }
    const signal = readSignals(row.signal_run)?.[row.symbol];
    if (!isObject(signal)) {
      unreadable.push(row.symbol);
      continue;
    }
    const catalyst = isObject(signal.catalyst) ? signal.catalyst : undefined;
    const record: StockRecord = {
      symbol: row.symbol,
      company: row.company,
      sector: row.sector,
      industry: row.industry,
      country: row.country,
      kind: signal.kind,
      catalyst: catalyst?.text,
      catalyst_type: catalyst?.type,
      signal_as_of: row.signal_as_of,
    };
    if (row.etf === 1) record.etf = true;
    stocks.push(record);
  }
  return { stocks, unreadable };
}

// The stock's new pointer list: the new links first, in the agent's order; an event the stock already points at keeps its place, with the run and the
// reason refreshed; everything else stays behind, unchanged; the list is cut to max from the end.
export function mergeLinks(current: readonly EventPointer[], links: readonly Link[], runId: string, max: number = STOCK_EVENTS_MAX): EventPointer[] {
  const reason = new Map(links.map((link) => [link.event, link.why]));
  const known = new Set(current.map((pointer) => pointer.id));
  const added = links.filter((link) => !known.has(link.event)).map((link): EventPointer => ({ id: link.event, run: runId, why: link.why }));
  const kept = current.map((pointer): EventPointer => (reason.has(pointer.id) ? { id: pointer.id, run: runId, why: reason.get(pointer.id) as string } : pointer));
  return [...added, ...kept].slice(0, max);
}

export interface StockResult {
  symbol: string;
  links: readonly Link[];
}

export interface AppliedAssociations {
  // Stocks that got at least one link in the answer / stocks whose answer was "nothing related".
  linked: number;
  none: number;
  // Links in the answers of the stocks that were found.
  links: number;
  // The stocks whose pointer list changed.
  changed: string[];
  // Stocks that no longer exist (deleted by the checker or a cleanup in the meantime).
  missing: string[];
}

// The valid answers into the database, in one transaction. For every stock found: the pointer list is merged and written only if it changed (and then
// updated_at moves), and the marker (world_checked_run, world_checked_at) is set whether or not there were links.
export function applyAssociations(db: DatabaseSync, input: { worldRunId: string; results: readonly StockResult[]; now: Date }): AppliedAssociations {
  const applied: AppliedAssociations = { linked: 0, none: 0, links: 0, changed: [], missing: [] };
  const at = stamp(input.now);
  const read = db.prepare("SELECT associated_world_events AS list FROM stocks WHERE symbol = ?");
  const writeAll = db.prepare("UPDATE stocks SET associated_world_events = ?, updated_at = ?, world_checked_run = ?, world_checked_at = ? WHERE symbol = ?");
  const writeMarker = db.prepare("UPDATE stocks SET world_checked_run = ?, world_checked_at = ? WHERE symbol = ?");

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const result of input.results) {
      const row = read.get(result.symbol) as { list: string } | undefined;
      if (!row) {
        applied.missing.push(result.symbol);
        continue;
      }
      const current = JSON.parse(row.list) as EventPointer[];
      const next = mergeLinks(current, result.links, input.worldRunId);
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        writeAll.run(JSON.stringify(next), at, input.worldRunId, at, result.symbol);
        applied.changed.push(result.symbol);
      } else {
        writeMarker.run(input.worldRunId, at, result.symbol);
      }
      if (result.links.length) applied.linked++;
      else applied.none++;
      applied.links += result.links.length;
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
  return applied;
}
