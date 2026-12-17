// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import type { DatabaseSync } from "node:sqlite";
import { DB_SCHEMA_FILE } from "../../src/config.ts";
import { openDatabase } from "../../src/db/database.ts";

type Loose = any;

// Builders shared by the association tests: a database with sentiment runs, stocks and world runs written the way the real writers write them.

export const memory = () => openDatabase(":memory:", DB_SCHEMA_FILE);
export const all = (db: DatabaseSync, sql: string, ...args: any[]): Loose[] => (db.prepare(sql).all(...args) as Loose[]).map((row) => ({ ...row }));
export const one = (db: DatabaseSync, sql: string, ...args: any[]): Loose => ({ ...(db.prepare(sql).get(...args) as Loose) });
export const NOW = new Date("2026-11-09T15:00:00Z");
export const HOUR = 3_600_000;
export const agoIso = (ms: number) => `${new Date(NOW.getTime() - ms).toISOString().slice(0, 19)}Z`;

// ---- builders

export function addSentiment(db: DatabaseSync, runId: string, asOf: string, signals: Record<string, unknown>): void {
  db.prepare("INSERT INTO sentiment (run_id, schema_version, as_of, session, coverage, signals, observations, unranked, dropped) VALUES (?, 1, ?, 'regular', '{}', ?, 'null', 'null', 'null')").run(runId, asOf, JSON.stringify(signals));
}

export const signal = (kind: string, catalyst: string, type = "earnings", extra: Record<string, unknown> = {}) => ({ kind, catalyst: { text: catalyst, type, verification: "claimed_unverified" }, direction: "bullish", status: "new", ...extra });

export interface StockOptions {
  runs?: string[];
  supported?: 1 | null;
  company?: string | null;
  sector?: string | null;
  industry?: string | null;
  country?: string | null;
  etf?: number | null;
  pointers?: unknown[];
  checkedRun?: string | null;
  checkedAt?: string | null;
}

export function addStock(db: DatabaseSync, symbol: string, o: StockOptions = {}): void {
  const has = (key: keyof StockOptions) => Object.hasOwn(o, key);
  db.prepare(
    `INSERT INTO stocks (symbol, created_at, updated_at, sentiment_runs, coinbase_supported, associated_world_events, company, exchange, sector, industry, country, etf, world_checked_run, world_checked_at)
     VALUES (?, '2026-11-05T10:00:00Z', '2026-11-05T10:00:00Z', ?, ?, ?, ?, 'Nasdaq', ?, ?, ?, ?, ?, ?)`,
  ).run(
    symbol,
    JSON.stringify(o.runs ?? ["s1"]),
    has("supported") ? (o.supported ?? null) : 1,
    JSON.stringify(o.pointers ?? []),
    has("company") ? (o.company ?? null) : `${symbol} Inc.`,
    has("sector") ? (o.sector ?? null) : "Technology",
    has("industry") ? (o.industry ?? null) : "Software",
    has("country") ? (o.country ?? null) : "United States",
    o.etf ?? null,
    o.checkedRun ?? null,
    o.checkedAt ?? null,
  );
}

export const event = (id: string, extra: Record<string, unknown> = {}) => ({
  rank: 1,
  id,
  title: `Title of ${id}`,
  category: "geopolitics",
  affects: "both",
  channel: { tickers: [], sectors: ["energy"], themes: ["war"], regions: ["Iran"], commodities: ["oil"] },
  status: "reported",
  verification: "reported_media",
  materiality: 3,
  summary: `Summary of ${id}`,
  impact: { text: `Impact of ${id}`, direction: "mixed", basis: "inferred" },
  next_development: "something",
  evidence: [{ kind: "media_report", source: "BBC", text: "long text", url: "https://example.com" }],
  notes: null,
  held: false,
  ...extra,
});

export function addWorld(db: DatabaseSync, runId: string, asOf: string, sections: Partial<Record<"breaking" | "current" | "pending" | "resolved" | "unverified", Record<string, unknown>>> = {}): void {
  const json = (name: keyof typeof sections) => JSON.stringify(sections[name] ?? {});
  db.prepare("INSERT INTO world (run_id, schema_version, as_of, coverage, breaking, breaking_check, breaking_log, pending, current, resolved, unverified, observations, dropped) VALUES (?, 1, ?, '{}', ?, 'null', '[]', ?, ?, ?, ?, 'null', 'null')").run(
    runId,
    asOf,
    json("breaking"),
    json("pending"),
    json("current"),
    json("resolved"),
    json("unverified"),
  );
}

// A database with one sentiment run (s1, three hours old) that has a signal for these tickers.
export function setup(symbols: string[] = []): DatabaseSync {
  const db = memory();
  addSentiment(db, "s1", agoIso(3 * HOUR), Object.fromEntries(symbols.map((symbol) => [symbol, signal("regular", `Catalyst of ${symbol}`)])));
  return db;
}
