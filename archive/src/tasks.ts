// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import {
  REPORT_15_MINUTE, REPORT_1_HOUR, REPORT_POST_MARKET, REPORT_PRE_MARKET,
  RESEARCHER, RESEARCHER_FLOW, RESEARCHER_MEMORY,
  SENTIMENT_FLOW, SENTIMENT_MEMORY, SENTIMENT_RESEARCHER,
  TEST_REPORT_15_MINUTE_GAP_MS, TEST_REPORT_1_HOUR_GAP_MS, TEST_RESEARCH_GAP_MS,
  TIMING_TEST_MODE,
} from "./config.ts";
import { describeBreakingLedger, processBreaking } from "./research/breaking.ts";
import { describeMemoryUsage, enforceMemory, snapshotMemory } from "./research/budgets.ts";
import type { ReportKind } from "./scheduling/marketSchedule.ts";
import { describeMarketSession, fifteenMinutePostDue, hourlyReportKind, reportDue, reportIntervalMs, researchDue, researcherIntervalMs, sentimentIntervalMs } from "./scheduling/marketSchedule.ts";
import { runTask } from "./opencode.ts";
import { writeReport } from "./reports/reportWriter.ts";
import { postReport } from "./x/xReport.ts";
import { finishResearch } from "./research/researchJob.ts";
import { syncOnFlowEnd } from "./storage/gitSync.ts";
import type { RunResult } from "./types.ts";
import { describeReportFile, emptyWorkspace } from "./storage/workspace.ts";

export interface ScheduledTask {
  /** Schedule key. */
  name: string;
  /** Delay before the next run, counted from when this run ended. */
  intervalMs(endedAt: Date): number;
  /** Starts only when nothing else is running, and nothing else starts while it runs. */
  exclusive: boolean;
  /** When set and false, an overdue run is not started: the task is moved to its next time instead, and its last completed run stays as it was. */
  due?(now: Date): boolean;
  run(lastCompletedAt: string | undefined, signal: AbortSignal): Promise<RunResult>;
}

/** The regular schedule of a task, or the test gap in TIMING_TEST_MODE. */
const gap = (testGapMs: number, regular: (endedAt: Date) => number) => (TIMING_TEST_MODE ? () => testGapMs : regular);

/** A researcher starts only on its schedule (see researchDue in marketSchedule.ts), except in TIMING_TEST_MODE. */
const researchRunsNow = (now: Date) => TIMING_TEST_MODE || researchDue(now);

/** A report is written only at one of its slots (see marketSchedule.ts), except in TIMING_TEST_MODE. */
const reportsDue = (kind: ReportKind) => TIMING_TEST_MODE || reportDue(new Date(), kind);

/** "2 hours 5 minutes", "1 day 14 hours". Models are poor at the date arithmetic across a night or a weekend, so the kickoff message does it. */
function describeGap(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
  return [days ? unit(days, "day") : "", hours ? unit(hours, "hour") : "", rest || (!days && !hours) ? unit(rest, "minute") : ""].filter(Boolean).join(" ");
}

function kickoffMessage(now: Date, lastCompletedAt: string | undefined, extraLines: string[] = []): string {
  const last = lastCompletedAt ? Date.parse(lastCompletedAt) : NaN;
  return [
    `Current time (UTC): ${now.toISOString()}`,
    `Last completed run (UTC): ${lastCompletedAt ?? "none, this is the first run"}`,
    ...(Number.isNaN(last) ? [] : [`Time since the last completed run: ${describeGap(now.getTime() - last)}`]),
    ...extraLines,
    "Begin your research run now.",
  ].join("\n");
}

/** Order matters: when several tasks are due on the same tick, earlier ones start first. */
export const TASKS: ScheduledTask[] = [
  {
    name: RESEARCHER.name,
    intervalMs: gap(TEST_RESEARCH_GAP_MS, researcherIntervalMs),
    exclusive: false,
    due: researchRunsNow,
    run: async (lastCompletedAt, signal) => {
      const startedAt = new Date();
      await emptyWorkspace(RESEARCHER_FLOW);
      const snapshot = await snapshotMemory(RESEARCHER_MEMORY);
      const usage = await describeMemoryUsage(RESEARCHER_MEMORY);
      const ledger = await describeBreakingLedger(startedAt);
      const report = describeReportFile(RESEARCHER_FLOW, startedAt);
      const result = await runTask(RESEARCHER, kickoffMessage(startedAt, lastCompletedAt, [report, ledger, ...usage]), signal);
      await enforceMemory(RESEARCHER_MEMORY, snapshot, result.endedAt);
      await finishResearch(RESEARCHER_FLOW, startedAt, result, signal, (text, key) => processBreaking(RESEARCHER.name, text, key, signal));
      await syncOnFlowEnd(RESEARCHER.name);
      return result;
    },
  },
  {
    name: SENTIMENT_RESEARCHER.name,
    intervalMs: gap(TEST_RESEARCH_GAP_MS, sentimentIntervalMs),
    exclusive: false,
    due: researchRunsNow,
    run: async (lastCompletedAt, signal) => {
      const startedAt = new Date();
      await emptyWorkspace(SENTIMENT_FLOW);
      const session = `US market session: ${describeMarketSession(startedAt)}`;
      const snapshot = await snapshotMemory(SENTIMENT_MEMORY);
      const usage = await describeMemoryUsage(SENTIMENT_MEMORY);
      const report = describeReportFile(SENTIMENT_FLOW, startedAt);
      const result = await runTask(SENTIMENT_RESEARCHER, kickoffMessage(startedAt, lastCompletedAt, [report, session, ...usage]), signal);
      await enforceMemory(SENTIMENT_MEMORY, snapshot, result.endedAt);
      await finishResearch(SENTIMENT_FLOW, startedAt, result, signal);
      await syncOnFlowEnd(SENTIMENT_RESEARCHER.name);
      return result;
    },
  },
  {
    name: REPORT_15_MINUTE.task.name,
    intervalMs: gap(TEST_REPORT_15_MINUTE_GAP_MS, (endedAt) => reportIntervalMs(endedAt, "15-minute")),
    exclusive: false,
    run: async (_lastCompletedAt, signal) => {
      if (!reportsDue("15-minute")) return { status: "ok", text: "Not a 15-minute report time, no report due.", endedAt: new Date() };
      // Only some 15-minute reports go to X (see fifteenMinutePostDue). Not in TIMING_TEST_MODE, where the writers run every few minutes.
      const toX = !TIMING_TEST_MODE && fifteenMinutePostDue(new Date());
      return writeReport(REPORT_15_MINUTE, signal, toX ? { onSaved: (text) => postReport(REPORT_15_MINUTE, text) } : {});
    },
  },
  {
    name: REPORT_1_HOUR.task.name,
    intervalMs: gap(TEST_REPORT_1_HOUR_GAP_MS, (endedAt) => reportIntervalMs(endedAt, "1-hour")),
    exclusive: false,
    run: async (_lastCompletedAt, signal) => {
      if (!reportsDue("1-hour")) return { status: "ok", text: "Not a 1-hour report time, no report due.", endedAt: new Date() };
      const spec = TIMING_TEST_MODE ? REPORT_1_HOUR : { "pre-market": REPORT_PRE_MARKET, "post-market": REPORT_POST_MARKET, "1-hour": REPORT_1_HOUR }[hourlyReportKind(new Date())];
      return writeReport(spec, signal, { onSaved: (text) => postReport(spec, text) });
    },
  },
];
