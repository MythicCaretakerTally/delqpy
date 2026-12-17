// free signals: https://194-242-56-10.sslip.io/m/gh
import type { DatabaseSync } from "node:sqlite";
import { stamp } from "../db/stocks.ts";
import type { ListingEntry } from "../listings/index.ts";

// The profile columns of stocks, in the schema's order.
export const PROFILE_COLUMNS = ["company", "exchange", "sector", "industry", "country", "listing_tier", "listing_status", "etf"] as const;
export type ProfileColumn = (typeof PROFILE_COLUMNS)[number];
export type Profile = Record<ProfileColumn, string | number | null>;

export interface SyncResult {
  // Stocks that had no profile and now have one.
  filled: number;
  // Profiled stocks where a value in the lists differs from the stored one.
  changed: number;
  unchanged: number;
  // Stocks never profiled because their symbol is not in the lists (they stay empty).
  notFound: string[];
  // Profiled stocks whose symbol is no longer in the lists (delisted): they keep their last profile.
  gone: number;
}

export type Lookup = (symbol: string) => ListingEntry | undefined;

export const profileOf = (entry: ListingEntry): Profile => ({
  company: entry.company,
  exchange: entry.exchange,
  sector: entry.sector,
  industry: entry.industry,
  country: entry.country,
  listing_tier: entry.tier,
  listing_status: entry.status,
  etf: entry.etf ? 1 : 0,
});

// The stocks with no profile yet (company is NULL exactly until a stock is profiled), oldest first.
export function pendingProfiles(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT symbol FROM stocks WHERE company IS NULL ORDER BY created_at, symbol").all() as { symbol: string }[];
  return rows.map((row) => row.symbol);
}

// Copies the lists' values onto the stocks, in one transaction (all of them, or only the symbols given). A value the lists do not have (no sector
// from the screener, for instance) never replaces one already stored, so nothing is ever set back to NULL. updated_at changes only on a row whose
// values changed. A symbol that is not in the lists is left as it is and counted.
export function syncProfiles(db: DatabaseSync, lookup: Lookup, now: Date, only?: readonly string[]): SyncResult {
  const result: SyncResult = { filled: 0, changed: 0, unchanged: 0, notFound: [], gone: 0 };
  const at = stamp(now);
  const rows = (only
    ? only.map((symbol) => db.prepare(`SELECT symbol, ${PROFILE_COLUMNS.join(", ")} FROM stocks WHERE symbol = ?`).get(symbol))
    : db.prepare(`SELECT symbol, ${PROFILE_COLUMNS.join(", ")} FROM stocks ORDER BY symbol`).all()
  ).filter((row) => row !== undefined) as ({ symbol: string } & Profile)[];
  const update = db.prepare(`UPDATE stocks SET ${PROFILE_COLUMNS.map((column) => `${column} = ?`).join(", ")}, updated_at = ? WHERE symbol = ?`);

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      const entry = lookup(row.symbol);
      if (!entry) {
        if (row.company === null) result.notFound.push(row.symbol);
        else result.gone++;
        continue;
      }
      const fresh = profileOf(entry);
      const next = Object.fromEntries(PROFILE_COLUMNS.map((column) => [column, fresh[column] ?? row[column]])) as Profile;
      if (PROFILE_COLUMNS.every((column) => next[column] === row[column])) {
        result.unchanged++;
        continue;
      }
      update.run(...PROFILE_COLUMNS.map((column) => next[column] ?? null), at, row.symbol);
      if (row.company === null) result.filled++;
      else result.changed++;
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
