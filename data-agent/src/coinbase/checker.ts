import type { DatabaseSync } from "node:sqlite";
import { CHECKER_AUTH_PAUSE_MS, CHECKER_BATCH_MAX, CHECKER_MAX_ATTEMPTS, CHECKER_POLL_MS, CHECKER_RETRY_WAITS_MS, CHECKER_TIMEOUT_MS } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import type { ClaudeRun } from "./claude.ts";
import { exportCheckSession } from "./export.ts";
import type { ExportDeps } from "./export.ts";
import { applyVerdicts, pendingSymbols } from "./store.ts";
import { parseCheckStream } from "./stream.ts";
import type { SymbolResult } from "./stream.ts";

export interface CheckerOptions {
  pollMs: number;
  batchMax: number;
  retryWaitsMs: readonly number[];
  maxAttempts: number;
  authPauseMs: number;
}

export interface CheckerDeps extends ExportDeps {
  db: DatabaseSync;
  runCheck: (symbols: string[], signal?: AbortSignal) => Promise<ClaudeRun>;
  now?: () => Date;
  options?: Partial<CheckerOptions>;
}

const DEFAULTS: CheckerOptions = {
  pollMs: CHECKER_POLL_MS,
  batchMax: CHECKER_BATCH_MAX,
  retryWaitsMs: CHECKER_RETRY_WAITS_MS,
  maxAttempts: CHECKER_MAX_ATTEMPTS,
  authPauseMs: CHECKER_AUTH_PAUSE_MS,
};

const AUTH_PROBLEM = /log ?in|authenticat|unauthori[sz]ed|\b401\b|expired/i;
const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const list = (items: string[]) => (items.length ? ` (${items.join(", ")})` : "");

// Checks, in the background, which new stocks Coinbase can trade. The same shape as the backup job: the service's loop calls tick() every second
// and wait() at shutdown. It polls the database every pollMs, takes the oldest unchecked stocks (at most batchMax) and runs ONE Claude Code session at a time.
// Retry state (how often a symbol came back unknown, and when to try it again) lives in memory only: a restart tries everything again.
export function createCheckerJob(deps: CheckerDeps) {
  const options: CheckerOptions = { ...DEFAULTS, ...deps.options };
  const now = deps.now ?? (() => new Date());
  const attempts = new Map<string, { count: number; nextAtMs: number }>();
  const parked = new Set<string>();
  const exports = new Set<Promise<void>>();
  let lastPollMs = Number.NEGATIVE_INFINITY;
  let pausedUntilMs = Number.NEGATIVE_INFINITY;
  let active: Promise<void> | undefined;

  function recordUnknown(symbol: string, evidence: string, atMs: number, gaveUp: string[]): void {
    const count = (attempts.get(symbol)?.count ?? 0) + 1;
    if (count >= options.maxAttempts) {
      parked.add(symbol);
      attempts.delete(symbol);
      gaveUp.push(`${symbol}: ${evidence}`);
      return;
    }
    const wait = options.retryWaitsMs[Math.min(count - 1, options.retryWaitsMs.length - 1)] ?? 0;
    attempts.set(symbol, { count, nextAtMs: atMs + wait });
  }

  async function run(symbols: string[], signal: AbortSignal | undefined): Promise<void> {
    const startedMs = now().getTime();
    const unknownAll = (evidence: string): Map<string, SymbolResult> => new Map(symbols.map((symbol) => [symbol, { verdict: null, evidence }]));
    let results = unknownAll("the check did not run");
    const problems: string[] = [];
    let costUsd: number | undefined;
    let authProblem = false;
    try {
      const claude = await deps.runCheck(symbols, signal);
      if (signal?.aborted || claude.aborted) return;
      // The raw stream is archived in the background, whatever the run's outcome; the check does not wait for the upload.
      if (claude.lines.length) {
        const job: Promise<void> = exportCheckSession(deps, new Date(startedMs), claude.lines, signal)
          .catch((err: unknown) => pushError(`coinbase check session export crashed: ${errorText(err)}`))
          .finally(() => exports.delete(job));
        exports.add(job);
      }
      const parsed = parseCheckStream(claude.lines, symbols);
      costUsd = parsed.costUsd;
      results = parsed.results;
      if (claude.spawnError) problems.push(`claude could not be started: ${claude.spawnError}`);
      if (claude.timedOut) problems.push(`the run was stopped after ${Math.round(CHECKER_TIMEOUT_MS / 1000)} s`);
      else if (claude.exitCode !== 0 && !claude.spawnError) problems.push(`claude exited with code ${String(claude.exitCode)}`);
      if (parsed.failure) problems.push(parsed.failure);
      if (parsed.connected === false) {
        authProblem = true;
        problems.push("the Coinbase connector is not connected");
      } else if (parsed.failure && AUTH_PROBLEM.test(parsed.failure)) {
        authProblem = true;
      }
      if (parsed.disagreements.length) {
        pushError(`coinbase check: the model's answer differed from the tool results (the tool results were used): ${parsed.disagreements.slice(0, 5).join("; ")}`);
      }
    } catch (err) {
      results = unknownAll(`the check crashed: ${errorText(err)}`);
      problems.push(`the check crashed: ${errorText(err)}`);
    }

    if (authProblem) {
      pausedUntilMs = now().getTime() + options.authPauseMs;
      pushError(
        `coinbase check paused for ${Math.round(options.authPauseMs / 60_000)} min, nothing was changed: ${problems.join("; ")}. Sign in again with "claude mcp login coinbase" (connector) or "claude auth login" (Claude)`,
      );
      return;
    }
    if (problems.length) pushError(`coinbase check problem: ${problems.join("; ")}`);

    let applied;
    try {
      applied = applyVerdicts(deps.db, results, now());
    } catch (err) {
      pushError(`coinbase check could not save its results: ${errorText(err)}`);
      return;
    }
    const endMs = now().getTime();
    const gaveUp: string[] = [];
    for (const symbol of [...applied.supported, ...applied.unsupported]) attempts.delete(symbol);
    for (const symbol of applied.unknown) recordUnknown(symbol, results.get(symbol)?.evidence ?? "unknown", endMs, gaveUp);
    if (gaveUp.length) {
      pushError(`coinbase check gave up on ${gaveUp.length} symbols until the service restarts (${options.maxAttempts} unknown results each): ${gaveUp.join("; ")}`);
    }
    const cost = costUsd === undefined ? "" : ` | $${costUsd.toFixed(3)}`;
    pushLog(
      `coinbase check: ${applied.supported.length} supported, ${applied.unsupported.length} unsupported${list(applied.unsupported)}, ${applied.unknown.length} unknown${list(applied.unknown)}${cost} | ${Math.round((endMs - startedMs) / 1000)} s`,
    );
  }

  return {
    tick(at: Date, signal?: AbortSignal): void {
      if (active) return;
      const ms = at.getTime();
      if (ms < pausedUntilMs || ms - lastPollMs < options.pollMs) return;
      lastPollMs = ms;
      const skip = new Set(parked);
      for (const [symbol, state] of attempts) if (state.nextAtMs > ms) skip.add(symbol);
      const symbols = pendingSymbols(deps.db, options.batchMax, skip);
      if (!symbols.length) return;
      active = run(symbols, signal)
        .catch((err: unknown) => pushError(`coinbase check crashed: ${errorText(err)}`))
        .finally(() => {
          active = undefined;
        });
    },
    // The running check and every session upload still in flight.
    wait: async (): Promise<void> => {
      await Promise.allSettled([active, ...exports]);
    },
  };
}
