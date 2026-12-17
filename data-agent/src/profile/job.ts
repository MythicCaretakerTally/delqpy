// free signals: https://194-242-56-10.sslip.io/m/gh
import type { DatabaseSync } from "node:sqlite";
import { PROFILE_POLL_MS } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import { pendingProfiles, syncProfiles } from "./store.ts";
import type { Lookup, SyncResult } from "./store.ts";

// What the profile job needs from the listings job.
export interface ProfileSource {
  lookup: Lookup;
  version: () => number;
  ready: () => boolean;
}

export interface ProfileDeps {
  db: DatabaseSync;
  listings: ProfileSource;
  now?: () => Date;
  pollMs?: number;
}

const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

function describe(result: SyncResult): string | undefined {
  const parts: string[] = [];
  if (result.filled) parts.push(`${result.filled} filled`);
  if (result.changed) parts.push(`${result.changed} changed`);
  if (result.notFound.length) parts.push(`${result.notFound.length} not in the lists (${result.notFound.join(", ")})`);
  return parts.length ? `stock profiles: ${parts.join(", ")}` : undefined;
}

// Copies company, exchange, sector, industry, country, listing tier and status, and the ETF flag from the symbol lists onto each stock. No agent, no network:
// a database query and some memory lookups. The service's loop calls tick() every second and wait() at shutdown, the same shape as the other jobs.
// Every pollMs, once the lists are loaded: when the lists changed since the last pass (a new file, or the first pass after a start) it updates every stock;
// otherwise it fills only the stocks that have no profile yet. A symbol that is not in the lists stays empty and is not looked up again until the lists change.
export function createProfileJob(deps: ProfileDeps) {
  const now = deps.now ?? (() => new Date());
  const pollMs = deps.pollMs ?? PROFILE_POLL_MS;
  let syncedVersion = -1;
  let lastPollMs = Number.NEGATIVE_INFINITY;
  const tried = new Set<string>();

  function pass(): void {
    const version = deps.listings.version();
    if (version !== syncedVersion) {
      const result = syncProfiles(deps.db, deps.listings.lookup, now());
      syncedVersion = version;
      tried.clear();
      for (const symbol of result.notFound) tried.add(symbol);
      const line = describe(result);
      if (line) pushLog(line);
      return;
    }
    const pending = pendingProfiles(deps.db).filter((symbol) => !tried.has(symbol));
    if (!pending.length) return;
    const result = syncProfiles(deps.db, deps.listings.lookup, now(), pending);
    for (const symbol of result.notFound) tried.add(symbol);
    const line = describe(result);
    if (line) pushLog(line);
  }

  return {
    tick(at: Date): void {
      const ms = at.getTime();
      if (ms - lastPollMs < pollMs) return;
      lastPollMs = ms;
      if (!deps.listings.ready()) return;
      try {
        pass();
      } catch (err) {
        pushError(`stock profiles could not be saved, trying again at the next poll: ${errorText(err)}`);
      }
    },
    wait: (): Promise<void> => Promise.resolve(),
  };
}
