// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import {
  BACKUP_SLOT_HOURS_UTC,
  LISTINGS_REFRESH_MS,
  LISTINGS_RETRY_WAITS_MS,
  LISTINGS_STALE_MS,
  MIN_START_GAP_MS,
  SLOT_GRACE_MS,
  UNSUPPORTED_PRUNE_RETRY_MS,
  UNSUPPORTED_PRUNE_TIME,
} from "../config.ts";
import { etClock } from "../schedule.ts";
import type { ScheduleSpec } from "../schedule.ts";
import { addDays, etInstant, etStamp, HOUR_MS, isWeekdayDate, nextSundayAt } from "./time.ts";

// What an entry in the schedule file means when it is overdue:
// slot: a fixed time (it runs if not too late); window: a continuous stretch of the day (it runs while the window is open);
// periodic: a plain "run at or after this time" (it always runs when overdue).
export type Kind = "slot" | "window" | "periodic";
export const KINDS: readonly Kind[] = ["slot", "window", "periodic"];

export interface Planned {
  runAt: Date;
  kind: Kind;
}

export interface DueEntry {
  runAt: Date;
  kind: Kind;
  lastStartedAt?: Date;
}

export type Due = { action: "wait" } | { action: "start" } | { action: "skip"; next: Planned; error?: string };

export interface Rules {
  // The first entry of a job that has none.
  initial(now: Date): Planned;
  // The entry after a run that started and ended at the given moments.
  after(run: { startedAt: Date; endedAt: Date }): Planned;
  // The entry after a failed run (failures counts the failed runs in a row, this one included).
  retry(failures: number, now: Date): Planned;
  // What the loop should do with an entry now.
  due(entry: DueEntry, now: Date): Due;
}

const plannedAt = (ms: number, kind: Kind): Planned => ({ runAt: new Date(ms), kind });

// ---- the two researchers: fixed slots plus a window that runs back to back with a gap counted from the run's END

export interface ResearcherOptions {
  label: string;
  spec: ScheduleSpec;
  graceMs?: number;
  minStartGapMs?: number;
  // True for a day the market trades. Weekdays for now.
  isTradingDay?: (date: string) => boolean;
}

export function researcherRules(options: ResearcherOptions): Rules {
  const { label, spec, graceMs = SLOT_GRACE_MS, minStartGapMs = MIN_START_GAP_MS, isTradingDay = isWeekdayDate } = options;

  // The earliest run time that is a fixed slot strictly after slotAfterMs, or a window time not before windowFloorMs, on a trading day.
  function plan(slotAfterMs: number, windowFloorMs: number): Planned {
    let date = etClock(new Date(Math.min(slotAfterMs, windowFloorMs))).date;
    for (let day = 0; day < 14; day++, date = addDays(date, 1)) {
      if (!isTradingDay(date)) continue;
      const candidates: Planned[] = [];
      for (const slot of spec.fixedSlots) {
        const at = etInstant(date, slot).getTime();
        if (at > slotAfterMs) candidates.push(plannedAt(at, "slot"));
      }
      const start = etInstant(date, spec.windowStart).getTime();
      const end = etInstant(date, spec.windowEnd).getTime();
      const inWindow = Math.max(start, windowFloorMs);
      if (inWindow < end) candidates.push(plannedAt(inWindow, "window"));
      const first = candidates.sort((a, b) => a.runAt.getTime() - b.runAt.getTime())[0];
      if (first) return first;
    }
    throw new Error(`${label}: no run time found in the next 14 days`);
  }

  const initial = (now: Date) => plan(now.getTime() - 1, now.getTime());

  return {
    initial,
    // A slot that came due while the run was going is still pending: slots are taken strictly after the run's START, the window only after END + gap.
    after: ({ startedAt, endedAt }) => plan(startedAt.getTime(), endedAt.getTime() + spec.windowGapMs),
    retry: (_failures, now) => initial(now),
    due(entry, now) {
      const nowMs = now.getTime();
      if (nowMs < entry.runAt.getTime()) return { action: "wait" };
      if (entry.lastStartedAt && nowMs - entry.lastStartedAt.getTime() < minStartGapMs) return { action: "wait" };
      if (entry.kind === "slot") {
        const late = nowMs - entry.runAt.getTime();
        if (late <= graceMs) return { action: "start" };
        return {
          action: "skip",
          next: initial(now),
          error: `${label} slot ${etStamp(entry.runAt).slice(11)} ET skipped: ${Math.round(late / 60_000)} min late, grace ${Math.round(graceMs / 60_000)} min`,
        };
      }
      const date = etClock(now).date;
      const open = isTradingDay(date) && nowMs >= etInstant(date, spec.windowStart).getTime() && nowMs < etInstant(date, spec.windowEnd).getTime();
      return open ? { action: "start" } : { action: "skip", next: initial(now) };
    },
  };
}

// ---- jobs that simply run when overdue

const runsWhenOverdue = (entry: DueEntry, now: Date): Due => (now.getTime() >= entry.runAt.getTime() ? { action: "start" } : { action: "wait" });

// The next of the backup hours (UTC) strictly after a moment.
export function nextBackupSlot(after: Date, hours: readonly number[] = BACKUP_SLOT_HOURS_UTC): Date {
  const day = Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate());
  for (let offset = 0; offset < 3; offset++) {
    for (const hour of [...hours].sort((a, b) => a - b)) {
      const at = day + offset * 24 * HOUR_MS + hour * HOUR_MS;
      if (at > after.getTime()) return new Date(at);
    }
  }
  throw new Error("no backup slot found");
}

// The database backup: the UTC slots. A missed slot is made up at once, however late (one run covers any number missed).
export function backupRules(hours: readonly number[] = BACKUP_SLOT_HOURS_UTC): Rules {
  const next = (after: Date): Planned => ({ runAt: nextBackupSlot(after, hours), kind: "slot" });
  return { initial: next, after: ({ startedAt }) => next(startedAt), retry: (_failures, now) => next(now), due: runsWhenOverdue };
}

export interface ListingsRulesOptions {
  // The oldest fetch time of the three cached files, or undefined when a file is missing or undated.
  oldestFetchMs: () => number | undefined;
  refreshMs?: number;
  staleMs?: number;
  retryWaitsMs?: readonly number[];
}

// The symbol lists: refreshed when the cache is missing or older than staleMs at the first entry, then refreshMs after each success;
// a failure retries after growing waits (the failure count is saved in the schedule file).
export function listingsRules(options: ListingsRulesOptions): Rules {
  const { refreshMs = LISTINGS_REFRESH_MS, staleMs = LISTINGS_STALE_MS, retryWaitsMs = LISTINGS_RETRY_WAITS_MS } = options;
  return {
    initial(now) {
      const oldest = options.oldestFetchMs();
      return oldest === undefined || now.getTime() - oldest >= staleMs ? { runAt: now, kind: "periodic" } : plannedAt(oldest + refreshMs, "periodic");
    },
    after: ({ endedAt }) => plannedAt(endedAt.getTime() + refreshMs, "periodic"),
    retry: (failures, now) => plannedAt(now.getTime() + (retryWaitsMs[Math.min(failures - 1, retryWaitsMs.length - 1)] ?? refreshMs), "periodic"),
    due: runsWhenOverdue,
  };
}

// The blacklist cleanup: every Sunday at the given Eastern time, never "now" for a job that has no entry yet.
export function pruneRules(time: string = UNSUPPORTED_PRUNE_TIME, retryMs: number = UNSUPPORTED_PRUNE_RETRY_MS): Rules {
  const next = (after: Date): Planned => ({ runAt: nextSundayAt(after, time), kind: "periodic" });
  return { initial: next, after: ({ endedAt }) => next(endedAt), retry: (_failures, now) => plannedAt(now.getTime() + retryMs, "periodic"), due: runsWhenOverdue };
}
