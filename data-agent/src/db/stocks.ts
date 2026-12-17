import type { DatabaseSync } from "node:sqlite";
import { UNSUPPORTED_RECHECK_MS } from "../config.ts";

export const stamp = (date: Date) => `${date.toISOString().slice(0, 19)}Z`;

// A blacklist row blocks only while its checked_at is younger than UNSUPPORTED_RECHECK_MS; a time that cannot be read blocks nothing (the cleanup deletes such a row).
export const isBlocked = (checkedAt: string, now: Date): boolean => now.getTime() - Date.parse(checkedAt) < UNSUPPORTED_RECHECK_MS;

export interface BlockedList {
  symbols: string[];
  total: number;
}

// The symbols the gate below would refuse, for the sentiment researcher's first message: the newest `max` by checked_at, sorted alphabetically; total is how many are blocked in all.
export function blockedSymbols(db: DatabaseSync, now: Date, max: number): BlockedList {
  const rows = (db.prepare("SELECT symbol, checked_at FROM unsupported_symbols").all() as { symbol: string; checked_at: string }[]).filter((row) => isBlocked(row.checked_at, now));
  rows.sort((a, b) => Date.parse(b.checked_at) - Date.parse(a.checked_at) || (a.symbol < b.symbol ? -1 : 1));
  const symbols = rows.slice(0, max).map((row) => row.symbol).sort();
  return { symbols, total: rows.length };
}

export type StockState = "exists" | "blocked" | "new";

export interface StockStatements {
  gate: (symbol: string, now: Date) => StockState;
  create: (symbol: string, at: string) => void;
}

// The one place that decides whether a symbol may have a stock row, shared by the sentiment and the world writers. Prepare once per transaction.
// gate: "exists" = it already has a row; "blocked" = it is on unsupported_symbols and was checked less than UNSUPPORTED_RECHECK_MS ago, so no row is made;
// "new" = a row may be created. create makes a stock with empty lists and coinbase_supported NULL (the Coinbase checker verifies it); the caller then fills in its run id or event pointer.
export function stockStatements(db: DatabaseSync): StockStatements {
  const exists = db.prepare("SELECT 1 FROM stocks WHERE symbol = ?");
  const listed = db.prepare("SELECT checked_at FROM unsupported_symbols WHERE symbol = ?");
  const insert = db.prepare("INSERT INTO stocks (symbol, created_at, updated_at) VALUES (?, ?, ?)");
  return {
    gate(symbol, now) {
      if (exists.get(symbol)) return "exists";
      const row = listed.get(symbol) as { checked_at: string } | undefined;
      return row && isBlocked(row.checked_at, now) ? "blocked" : "new";
    },
    create(symbol, at) {
      insert.run(symbol, at, at);
    },
  };
}
