import type { DatabaseSync } from "node:sqlite";
import { UNSUPPORTED_RECHECK_MS } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";

const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

// Deletes every unsupported_symbols row whose checked_at is UNSUPPORTED_RECHECK_MS (7 days) old or older, in one transaction, and returns the symbols.
// The rule is the same age at which the stock writers stop being blocked by a row, so a row is deletable exactly when it no longer blocks anything.
// A row with an unreadable checked_at is deleted too: it could never block anything.
export function pruneUnsupported(db: DatabaseSync, now: Date): string[] {
  const rows = db.prepare("SELECT symbol, checked_at FROM unsupported_symbols ORDER BY symbol").all() as { symbol: string; checked_at: string }[];
  const old = rows.filter((row) => {
    const at = Date.parse(row.checked_at);
    return Number.isNaN(at) || now.getTime() - at >= UNSUPPORTED_RECHECK_MS;
  });
  if (!old.length) return [];
  const remove = db.prepare("DELETE FROM unsupported_symbols WHERE symbol = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of old) remove.run(row.symbol);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // the original error is the one that matters
    }
    throw err;
  }
  return old.map((row) => row.symbol);
}

// The cleanup run the scheduler starts every Sunday evening (and at the first start after a missed one). Deleting by age is safe on any day.
// It logs one line only when it deleted something; a failure is a pushError and the scheduler retries after a while.
export function runPrune(db: DatabaseSync, at: Date): "done" | "failed" {
  try {
    const deleted = pruneUnsupported(db, at);
    if (deleted.length) pushLog(`unsupported list pruned: ${deleted.length} entries 7 days old or older (${deleted.join(", ")})`);
    return "done";
  } catch (err) {
    pushError(`unsupported list cleanup failed, it will be tried again: ${errorText(err)}`);
    return "failed";
  }
}
