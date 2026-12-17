// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import type { DatabaseSync } from "node:sqlite";
import { stamp } from "../db/stocks.ts";
import type { SymbolResult } from "./stream.ts";

export interface AppliedVerdicts {
  supported: string[];
  unsupported: string[];
  unknown: string[];
}

// The stocks not checked with Coinbase yet, oldest first, without the ones the caller wants to leave alone for now.
export function pendingSymbols(db: DatabaseSync, limit: number, skip: ReadonlySet<string> = new Set()): string[] {
  const rows = db.prepare("SELECT symbol FROM stocks WHERE coinbase_supported IS NULL ORDER BY created_at, symbol").all() as { symbol: string }[];
  return rows.map((row) => row.symbol).filter((symbol) => !skip.has(symbol)).slice(0, limit);
}

// The checked results into the database, in one transaction. Only a stock that is still unchecked is touched.
// supported: the flag is set (and a leftover blacklist row removed). unsupported: blacklisted and the stock row deleted
// (its signals stay in the sentiment rows). unknown: nothing changes.
export function applyVerdicts(db: DatabaseSync, results: ReadonlyMap<string, SymbolResult>, now: Date): AppliedVerdicts {
  const applied: AppliedVerdicts = { supported: [], unsupported: [], unknown: [] };
  const at = stamp(now);
  const unchecked = db.prepare("SELECT 1 FROM stocks WHERE symbol = ? AND coinbase_supported IS NULL");
  const flag = db.prepare("UPDATE stocks SET coinbase_supported = 1, updated_at = ? WHERE symbol = ?");
  const unlist = db.prepare("DELETE FROM unsupported_symbols WHERE symbol = ?");
  const list = db.prepare("INSERT INTO unsupported_symbols (symbol, checked_at, reason) VALUES (?, ?, ?) ON CONFLICT(symbol) DO UPDATE SET checked_at = excluded.checked_at, reason = excluded.reason");
  const drop = db.prepare("DELETE FROM stocks WHERE symbol = ?");

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [symbol, result] of results) {
      if (!unchecked.get(symbol)) continue;
      if (result.verdict === true) {
        flag.run(at, symbol);
        unlist.run(symbol);
        applied.supported.push(symbol);
      } else if (result.verdict === false) {
        list.run(symbol, at, result.evidence);
        drop.run(symbol);
        applied.unsupported.push(symbol);
      } else {
        applied.unknown.push(symbol);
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
  return applied;
}
