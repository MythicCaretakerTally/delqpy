import type { DatabaseSync } from "node:sqlite";
import {
  ASSOCIATION_ABORT_AFTER_MS,
  ASSOCIATION_AGENT,
  ASSOCIATION_BATCH_MAX,
  ASSOCIATION_DIR_NAME,
  ASSOCIATION_EVENTS_PER_STOCK_MAX,
  ASSOCIATION_IN_PLAY_MS,
  ASSOCIATION_MAX_ATTEMPTS,
  ASSOCIATION_MODEL,
  ASSOCIATION_PASS_MAX_BATCHES,
  ASSOCIATION_POLL_MS,
  ASSOCIATION_RECHECK_MS,
  ASSOCIATION_RETRY_WAITS_MS,
  ASSOCIATION_VARIANT,
  ASSOCIATION_WHY_MAX_WORDS,
  ASSOCIATION_WRAP_UP_AFTER_MS,
} from "../config.ts";
import { exportAll } from "../cycle.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import { DEFAULT_TIMERS } from "../opencode.ts";
import type { OpencodeServer, SessionInput, SessionOutcome, SessionTimers } from "../opencode.ts";
import { etStamp } from "../scheduler/time.ts";
import { archiveRun } from "../sentiment/archive.ts";
import { runIdFor } from "../sentiment/kickoff.ts";
import type { UploadResult } from "../storage/common.ts";
import { associationMessage, wrapUpMessage } from "./kickoff.ts";
import { parseReply, readExport } from "./reply.ts";
import type { StockAnswer } from "./reply.ts";
import { applyAssociations, dueStocks, latestWorldRun, worldEvents } from "./store.ts";
import type { AppliedAssociations, StockResult } from "./store.ts";

export interface AssociationOptions {
  pollMs: number;
  batchMax: number;
  passMaxBatches: number;
  retryWaitsMs: readonly number[];
  maxAttempts: number;
  eventsPerStockMax: number;
  whyMaxWords: number;
  recheckMs: number;
  inPlayMs: number;
  timers: SessionTimers;
}

export interface AssociationDeps {
  db: DatabaseSync;
  now?: () => Date;
  startServer: () => Promise<OpencodeServer>;
  runSession: (server: OpencodeServer, input: SessionInput, signal: AbortSignal, timers: SessionTimers) => Promise<SessionOutcome>;
  exportSession: (sessionId: string) => Promise<string>;
  deleteSession: (sessionId: string) => Promise<void>;
  upload: (key: string, text: string, signal?: AbortSignal) => Promise<UploadResult>;
  saveRecovery: (key: string, text: string) => Promise<string>;
  options?: Partial<AssociationOptions>;
}

const DEFAULTS: AssociationOptions = {
  pollMs: ASSOCIATION_POLL_MS,
  batchMax: ASSOCIATION_BATCH_MAX,
  passMaxBatches: ASSOCIATION_PASS_MAX_BATCHES,
  retryWaitsMs: ASSOCIATION_RETRY_WAITS_MS,
  maxAttempts: ASSOCIATION_MAX_ATTEMPTS,
  eventsPerStockMax: ASSOCIATION_EVENTS_PER_STOCK_MAX,
  whyMaxWords: ASSOCIATION_WHY_MAX_WORDS,
  recheckMs: ASSOCIATION_RECHECK_MS,
  inPlayMs: ASSOCIATION_IN_PLAY_MS,
  timers: { ...DEFAULT_TIMERS, wrapUpAfterMs: ASSOCIATION_WRAP_UP_AFTER_MS, abortAfterMs: ASSOCIATION_ABORT_AFTER_MS },
};

type Mode = "poll" | "pass";

interface BatchResult {
  asked: number;
  linked: number;
  none: number;
  failed: number;
  costUsd: number;
}

const NEVER_ABORTED = new AbortController().signal;
const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const minutes = (ms: number) => Math.round(ms / 60_000);

// Links the new stocks to the newest world events, in the background. The same shape as the Coinbase checker: the service's loop calls tick() every
// second and wait() at shutdown. tick() polls the database every pollMs for stocks never asked about (a new stock is asked within about a minute of its
// data being ready); runPass() is what the persistent schedule calls at each slot (10:30 and 13:30 ET) to ask again the stocks whose last check is old enough.
// Both run ONE agent session at a time. Retry state (how often a stock failed, and when to try it again) lives in memory only: a restart tries everything again.
export function createAssociationJob(deps: AssociationDeps) {
  const options: AssociationOptions = { ...DEFAULTS, ...deps.options };
  const now = deps.now ?? (() => new Date());
  const attempts = new Map<string, { count: number; nextAtMs: number }>();
  const parked = new Set<string>();
  const archives = new Set<Promise<void>>();
  let lastPollMs = Number.NEGATIVE_INFINITY;
  let active: Promise<void> | undefined;
  let noWorldLogged = false;

  const skipSet = (ms: number): Set<string> => {
    const skip = new Set(parked);
    for (const [symbol, state] of attempts) if (state.nextAtMs > ms) skip.add(symbol);
    return skip;
  };

  // The wait before the stock is tried again, or undefined when it has failed too often and is parked until the service restarts.
  function recordFailure(symbol: string, atMs: number, gaveUp: string[]): number | undefined {
    const count = (attempts.get(symbol)?.count ?? 0) + 1;
    if (count >= options.maxAttempts) {
      parked.add(symbol);
      attempts.delete(symbol);
      gaveUp.push(symbol);
      return undefined;
    }
    const wait = options.retryWaitsMs[Math.min(count - 1, options.retryWaitsMs.length - 1)] ?? 0;
    attempts.set(symbol, { count, nextAtMs: atMs + wait });
    return wait;
  }

  async function runBatch(mode: Mode, signal: AbortSignal): Promise<BatchResult | undefined> {
    const startedAt = now();
    const world = latestWorldRun(deps.db);
    if (!world) {
      if (!noWorldLogged) pushLog("association waits: the database has no world run yet");
      noWorldLogged = true;
      return undefined;
    }
    noWorldLogged = false;
    const { stocks, unreadable } = dueStocks(deps.db, {
      mode,
      now: startedAt,
      limit: options.batchMax,
      latestRunId: world.runId,
      skip: skipSet(startedAt.getTime()),
      inPlayMs: options.inPlayMs,
      recheckMs: options.recheckMs,
    });
    if (unreadable.length) {
      for (const symbol of unreadable) parked.add(symbol);
      pushError(`association: no readable signal for ${unreadable.join(", ")}, skipped until the service restarts`);
    }
    if (!stocks.length) return undefined;

    const symbols = stocks.map((stock) => stock.symbol);
    const runId = runIdFor(startedAt);
    const events = worldEvents(deps.db, world.runId);
    const failures = new Map<string, string>();
    let results: StockResult[] = [];
    let answers = new Map<string, StockAnswer>();
    let ignoredKeys: string[] = [];
    let applied: AppliedAssociations | undefined;
    let outcome: SessionOutcome | undefined;
    let exported: { files: { name: string; text: string }[]; failed: boolean } = { files: [], failed: false };
    let usage = { costUsd: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, variant: undefined as string | undefined };
    let interrupted = false;
    const failAll = (reason: string) => {
      for (const symbol of symbols) failures.set(symbol, reason);
      results = [];
    };

    if (!events.length) {
      // Nothing to relate: every stock gets its marker with no links, without asking the agent.
      answers = new Map(symbols.map((symbol) => [symbol, { links: [], rejected: [] }]));
      results = symbols.map((symbol) => ({ symbol, links: [] }));
    } else {
      const kickoff = associationMessage({ now: startedAt, worldRunId: world.runId, worldAsOf: world.asOf, events, stocks, eventsPerStockMax: options.eventsPerStockMax });
      let server: OpencodeServer | undefined;
      let crash: string | undefined;
      try {
        server = await deps.startServer();
        const input: SessionInput = { title: `association ${runId}`, agent: ASSOCIATION_AGENT, model: ASSOCIATION_MODEL, variant: ASSOCIATION_VARIANT, kickoff, wrapUp: wrapUpMessage() };
        outcome = await deps.runSession(server, input, signal, options.timers);
        exported = await exportAll(deps, outcome.sessionId);
      } catch (err) {
        crash = errorText(err);
      } finally {
        await server?.stop().catch((err: unknown) => pushError(`opencode server could not be stopped: ${errorText(err)}`));
      }

      const read = readExport(exported.files[0]?.text);
      usage = { costUsd: read.costUsd, tokens: read.tokens, variant: read.variant };
      interrupted = outcome?.how === "interrupted";
      if (interrupted) {
        // A shutdown: nothing is saved and nothing is counted as a failure; the stocks stay due.
      } else if (crash !== undefined) {
        failAll(crash);
      } else if (outcome?.how === "aborted") {
        failAll(`the session was aborted after ${minutes(options.timers.abortAfterMs)} min`);
      } else {
        const parsed = parseReply(read.text, symbols, new Set(events.map((event) => event.id)), { perStockMax: options.eventsPerStockMax, whyMaxWords: options.whyMaxWords });
        if (!parsed.ok) {
          failAll(outcome?.error ? `${parsed.reason} | agent error: ${outcome.error}` : parsed.reason);
        } else {
          answers = parsed.answers;
          ignoredKeys = parsed.ignoredKeys;
          for (const [symbol, reason] of parsed.failed) failures.set(symbol, reason);
          results = [...parsed.answers].map(([symbol, answer]) => ({ symbol, links: answer.links }));
        }
      }
    }

    if (results.length) {
      try {
        applied = applyAssociations(deps.db, { worldRunId: world.runId, results, now: now() });
      } catch (err) {
        failAll(`the database write failed: ${errorText(err)}`);
        applied = undefined;
      }
    }

    // Retry bookkeeping and the log lines.
    const endMs = now().getTime();
    const gaveUp: string[] = [];
    let shortestWait: number | undefined;
    for (const symbol of failures.keys()) {
      const wait = recordFailure(symbol, endMs, gaveUp);
      if (wait !== undefined) shortestWait = Math.min(shortestWait ?? wait, wait);
    }
    for (const result of results) attempts.delete(result.symbol);
    if (failures.size) {
      const first = [...failures.values()][0];
      pushError(`association batch ${runId}: ${failures.size} of ${symbols.length} stocks not saved (${[...failures.keys()].join(", ")}): ${first}${shortestWait === undefined ? "" : ` (retry in ${minutes(shortestWait)} min)`}`);
    }
    if (gaveUp.length) pushError(`association gave up on ${gaveUp.join(", ")} until the service restarts (${options.maxAttempts} failed attempts each)`);
    const dropped = [...answers].flatMap(([symbol, answer]) => answer.rejected.map((line) => `${symbol}: ${line}`));
    if (dropped.length || ignoredKeys.length) {
      pushError(`association batch ${runId}: the reply had ${dropped.length} unusable items${dropped.length ? ` (${dropped.slice(0, 5).join("; ")})` : ""}${ignoredKeys.length ? `, and keys that are not in the batch: ${ignoredKeys.join(", ")}` : ""}`);
    }
    const seconds = Math.round((now().getTime() - startedAt.getTime()) / 1000);
    if (interrupted) pushLog(`association batch ${runId} interrupted by shutdown, nothing saved`);
    else if (applied) {
      pushLog(
        `association batch ${runId}: ${applied.linked} linked, ${applied.none} none${failures.size ? `, ${failures.size} failed` : ""} | ${applied.links} ${applied.links === 1 ? "link" : "links"} | world run ${world.runId} | $${usage.costUsd.toFixed(3)} | ${seconds} s`,
      );
    }

    // Archive in the background, whatever the outcome; the session is deleted by archiveRun once everything is in R2 or in recovery.
    if (outcome) {
      const record = {
        run_id: runId,
        started_at: startedAt.toISOString(),
        mode,
        world_run: { run_id: world.runId, as_of: world.asOf },
        model: ASSOCIATION_MODEL,
        variant: usage.variant ?? ASSOCIATION_VARIANT,
        session_outcome: outcome.how,
        symbols,
        results: symbols.map((symbol) => ({ symbol, links: answers.get(symbol)?.links ?? [], rejected: answers.get(symbol)?.rejected ?? [] })),
        failed: Object.fromEntries(failures),
        ignored_keys: ignoredKeys,
        written: applied ?? null,
        usage: { cost_usd: usage.costUsd, tokens: usage.tokens },
      };
      const job: Promise<void> = archiveRun(
        { upload: deps.upload, saveRecovery: deps.saveRecovery, deleteSession: deps.deleteSession },
        {
          runId,
          startedAt,
          sessionId: outcome.sessionId,
          files: [{ name: "associations.json", text: `${JSON.stringify(record, null, 1)}\n` }],
          sessionFiles: exported.files,
          exportFailed: exported.failed,
          dirName: ASSOCIATION_DIR_NAME,
        },
        signal,
      )
        .catch((err: unknown) => pushError(`archive of association run ${runId} crashed: ${errorText(err)}`))
        .finally(() => archives.delete(job));
      archives.add(job);
    }

    return { asked: symbols.length, linked: applied?.linked ?? 0, none: applied?.none ?? 0, failed: failures.size, costUsd: usage.costUsd };
  }

  return {
    tick(at: Date, signal: AbortSignal = NEVER_ABORTED): void {
      if (active) return;
      const ms = at.getTime();
      if (ms - lastPollMs < options.pollMs) return;
      lastPollMs = ms;
      active = runBatch("poll", signal)
        .then(() => undefined)
        .catch((err: unknown) => pushError(`association batch crashed: ${errorText(err)}`))
        .finally(() => {
          active = undefined;
        });
    },
    // One scheduled pass: batches of stocks until nothing is due (at most passMaxBatches). Waits for a batch the poll has running.
    async runPass(signal: AbortSignal = NEVER_ABORTED): Promise<void> {
      while (active) await active;
      const startedAt = now();
      const total = { batches: 0, asked: 0, linked: 0, none: 0, failed: 0, costUsd: 0 };
      const pass: Promise<void> = (async () => {
        while (total.batches < options.passMaxBatches && !signal.aborted) {
          let result: BatchResult | undefined;
          try {
            result = await runBatch("pass", signal);
          } catch (err) {
            pushError(`association batch crashed: ${errorText(err)}`);
            return;
          }
          if (!result) return;
          total.batches++;
          total.asked += result.asked;
          total.linked += result.linked;
          total.none += result.none;
          total.failed += result.failed;
          total.costUsd += result.costUsd;
        }
      })();
      active = pass;
      try {
        await pass;
      } finally {
        active = undefined;
      }
      const label = `${etStamp(startedAt).slice(11)} ET`;
      const took = Math.max(1, Math.round((now().getTime() - startedAt.getTime()) / 60_000));
      pushLog(
        total.batches
          ? `association pass ${label}: ${total.asked} ${total.asked === 1 ? "stock" : "stocks"} in ${total.batches} ${total.batches === 1 ? "batch" : "batches"}, ${total.linked} linked, ${total.none} none, ${total.failed} failed | $${total.costUsd.toFixed(3)} | ${took} min`
          : `association pass ${label}: nothing due`,
      );
    },
    // The running batch and every session upload still in flight.
    wait: async (): Promise<void> => {
      await Promise.allSettled([active, ...archives]);
    },
  };
}
