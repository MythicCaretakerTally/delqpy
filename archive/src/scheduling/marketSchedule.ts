// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { RESEARCHER_INTERVAL_MS, X_15_MINUTE_POST_EVERY_MINUTES } from "../config.ts";

/** US market calendar and the run schedules of both researchers and the report writers. All times are America/New_York, so daylight saving is handled. */

const TIME_ZONE = "America/New_York";
/** Gap between sentiment runs, counted from the end of the previous run, from the last pre-open run until the close. The world researcher's gap is RESEARCHER_INTERVAL_MS. */
const SESSION_INTERVAL_MS = 11 * 60 * 1000;

const MINUTES = (hours: number, minutes = 0) => hours * 60 + minutes;
const SESSION_OPEN = MINUTES(9, 30);
const SESSION_CLOSE = MINUTES(16);
const EARLY_CLOSE = MINUTES(13);
/**
 * Both researchers run on trading days only: three runs before the open, back to back from the last of those until the close, and two in the evening.
 * Each finishes before the report slot that needs it (see PRE_OPEN_REPORTS and EVENING_REPORTS below). Nothing runs at night, at weekends or on holidays.
 */
const PRE_OPEN_RUNS = [MINUTES(6, 40), MINUTES(7, 20), MINUTES(9, 5)];
const EVENING_RUNS = [MINUTES(17, 15), MINUTES(18, 22)];
/** A fixed run that is late, for example because the process was down, still counts as due this many minutes after its time. */
const RESEARCH_GRACE = 30;

/**
 * NYSE full-day closures. This list must be extended each year, and checked against the published NYSE calendar.
 * After the last year listed, every weekday is treated as a trading day.
 */
const HOLIDAYS = new Set([
  // 2026
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19",
  "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  // 2027
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18",
  "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
]);
/** Days the session closes at 13:00. */
const EARLY_CLOSES = new Set(["2026-11-27", "2026-12-24", "2027-11-26"]);

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hourCycle: "h23",
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

interface ZonedTime {
  /** YYYY-MM-DD in New York. */
  date: string;
  /** 0 = Sunday ... 6 = Saturday. */
  weekday: number;
  /** Minutes after midnight in New York. */
  minutes: number;
  /** What the wall clock reads, as if it were UTC. */
  wallMs: number;
}

function zoned(at: Date): ZonedTime {
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(at)) parts[part.type] = part.value;
  const [year, month, day] = [Number(parts.year), Number(parts.month), Number(parts.day)];
  const [hour, minute, second] = [Number(parts.hour), Number(parts.minute), Number(parts.second)];
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: WEEKDAYS[parts.weekday],
    minutes: hour * 60 + minute,
    wallMs: Date.UTC(year, month - 1, day, hour, minute, second),
  };
}

/** The instant at which a New York wall clock reads `minutes` after midnight on `date`. */
function instantAt(date: string, minutes: number): Date {
  const [year, month, day] = date.split("-").map(Number);
  const wall = Date.UTC(year, month - 1, day, 0, minutes);
  // The offset depends on the instant, so settle on it in two steps. It only matters near a daylight saving change.
  let instant = wall - (zoned(new Date(wall)).wallMs - wall);
  instant = wall - (zoned(new Date(instant)).wallMs - instant);
  return new Date(instant);
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

interface DayPlan {
  /** Clock times (minutes after midnight) of the researchers' fixed runs. */
  runs: number[];
  /** Regular session bounds. */
  open: number;
  close: number;
}

/** What the researchers and report writers do on a calendar day. Null on Saturdays, Sundays and holidays, when nothing runs. */
function dayPlan(date: string, weekday: number): DayPlan | null {
  if (weekday === 0 || weekday === 6 || HOLIDAYS.has(date)) return null;
  const close = EARLY_CLOSES.has(date) ? EARLY_CLOSE : SESSION_CLOSE;
  return { runs: [...PRE_OPEN_RUNS, ...EVENING_RUNS], open: SESSION_OPEN, close };
}

/**
 * When a researcher should run next after a run that ended at `endedAt`: a session gap later while that is still before the close, otherwise the next fixed run,
 * which on a Friday evening is Monday's first one. `sessionGapMs` is the researcher's own gap.
 */
export function nextResearcherRun(endedAt: Date, sessionGapMs: number): Date {
  const end = endedAt.getTime();
  const now = zoned(endedAt);
  const today = dayPlan(now.date, now.weekday);

  if (today && now.minutes >= PRE_OPEN_RUNS[PRE_OPEN_RUNS.length - 1] && now.minutes < today.close) {
    const candidate = new Date(end + sessionGapMs);
    const later = zoned(candidate);
    if (later.date === now.date && later.minutes < today.close) return candidate;
  }

  for (let offset = 0; offset < 14; offset++) {
    const date = addDays(now.date, offset);
    const plan = dayPlan(date, (now.weekday + offset) % 7);
    for (const run of plan?.runs ?? []) {
      const at = instantAt(date, run);
      if (at.getTime() > end) return at;
    }
  }
  return new Date(end + sessionGapMs);
}

/** Delay in milliseconds before the world researcher's next run. */
export function researcherIntervalMs(endedAt: Date): number {
  return nextResearcherRun(endedAt, RESEARCHER_INTERVAL_MS).getTime() - endedAt.getTime();
}

/** Delay in milliseconds before the sentiment researcher's next run. */
export function sentimentIntervalMs(endedAt: Date): number {
  return nextResearcherRun(endedAt, SESSION_INTERVAL_MS).getTime() - endedAt.getTime();
}

/**
 * True when a researcher run may start at `at`: on a trading day, from the last pre-open run until the close, or no later than the grace period after a fixed run.
 * A run that is overdue outside those times (the process was down over the night, a restart) is not run but moved to its next time.
 */
export function researchDue(at: Date): boolean {
  const now = zoned(at);
  const plan = dayPlan(now.date, now.weekday);
  if (!plan) return false;
  if (now.minutes >= PRE_OPEN_RUNS[PRE_OPEN_RUNS.length - 1] && now.minutes < plan.close) return true;
  return plan.runs.some((run) => now.minutes >= run && now.minutes <= run + RESEARCH_GRACE);
}

const REPORT_STEP = 15;
/** The 1-hour report runs this long after the hour, so the 15-minute report of that hour is written first. */
const HOURLY_OFFSET = 5;
/** A report run may start a little late. This is how long after its slot a run still counts as due. */
const REPORT_GRACE = 10;

/**
 * 15-minute reports outside the session: two before the open and two in the evening. Each of the two runs of a pair is read by one report, so the 07:50 and 18:50
 * 1-hour reports are written from two 15-minute reports each. The second run of a pair starts after the first report starts.
 */
const PRE_OPEN_REPORTS = [MINUTES(7, 15), MINUTES(7, 35)];
const EVENING_REPORTS = [MINUTES(18, 20), MINUTES(18, 35)];
/** 1-hour reports outside the session: one before the open, one in the evening. They cover more than an hour: the night, and the time since the close. */
const PRE_OPEN_HOURLY = MINUTES(7, 50);
const EVENING_HOURLY = MINUTES(18, 50);

export type ReportKind = "15-minute" | "1-hour";
/** What a 1-hour writer run publishes as: the 07:50 slot is the pre-market report, the 18:50 slot the post-market report, every other slot a 1-hour report. */
export type HourlyReportKind = "pre-market" | "1-hour" | "post-market";

/**
 * Minutes after midnight of a trading day's report runs, in order. 15-minute: the pre-open slots, every quarter hour from open to close, then the evening slots.
 * 1-hour: before the open, five past each hour after the open up to the close hour, and in the evening.
 */
function reportMarks(plan: DayPlan, kind: ReportKind): number[] {
  const { open, close } = plan;
  const marks: number[] = [];
  if (kind === "15-minute") {
    marks.push(...PRE_OPEN_REPORTS);
    for (let minute = open; minute <= close; minute += REPORT_STEP) marks.push(minute);
    marks.push(...EVENING_REPORTS);
  } else {
    marks.push(PRE_OPEN_HOURLY);
    for (let hour = Math.floor(open / 60) + 1; hour * 60 <= close; hour++) marks.push(hour * 60 + HOURLY_OFFSET);
    marks.push(EVENING_HOURLY);
  }
  return marks;
}

/** True when a 15-minute report run that starts at `at` is one of the few that are posted to X: the session slots every X_15_MINUTE_POST_EVERY_MINUTES minutes from the open (the same grace as reportDue). */
export function fifteenMinutePostDue(at: Date): boolean {
  const now = zoned(at);
  const plan = dayPlan(now.date, now.weekday);
  if (!plan) return false;
  for (let mark = plan.open; mark <= plan.close; mark += X_15_MINUTE_POST_EVERY_MINUTES) {
    if (now.minutes >= mark && now.minutes <= mark + REPORT_GRACE) return true;
  }
  return false;
}

/** The next report run of this kind after a run that ended at `endedAt`. */
export function nextReportRun(endedAt: Date, kind: ReportKind = "15-minute"): Date {
  const end = endedAt.getTime();
  const now = zoned(endedAt);

  for (let offset = 0; offset < 14; offset++) {
    const date = addDays(now.date, offset);
    const plan = dayPlan(date, (now.weekday + offset) % 7);
    if (!plan) continue;
    for (const minute of reportMarks(plan, kind)) {
      const at = instantAt(date, minute);
      if (at.getTime() > end) return at;
    }
  }
  return new Date(end + REPORT_STEP * 60 * 1000);
}

export function reportIntervalMs(endedAt: Date, kind: ReportKind = "15-minute"): number {
  return nextReportRun(endedAt, kind).getTime() - endedAt.getTime();
}

/** True when a report of this kind is due: no later than the grace period after one of the day's slots. */
export function reportDue(at: Date, kind: ReportKind): boolean {
  const now = zoned(at);
  const plan = dayPlan(now.date, now.weekday);
  if (!plan) return false;
  return reportMarks(plan, kind).some((mark) => now.minutes >= mark && now.minutes <= mark + REPORT_GRACE);
}

/** Which report a 1-hour writer run that starts at `at` is, by the slot it belongs to (the same grace as reportDue). Anything else is a 1-hour report. */
export function hourlyReportKind(at: Date): HourlyReportKind {
  const now = zoned(at);
  const within = (mark: number) => now.minutes >= mark && now.minutes <= mark + REPORT_GRACE;
  if (within(PRE_OPEN_HOURLY)) return "pre-market";
  if (within(EVENING_HOURLY)) return "post-market";
  return "1-hour";
}

function clock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** One line for the researcher's first message, saying where the US market is right now. */
export function describeMarketSession(at: Date): string {
  const now = zoned(at);
  const plan = dayPlan(now.date, now.weekday);
  const stamp = `${now.date} ${clock(now.minutes)} ET`;
  if (!plan) return `${stamp}: US market closed (${now.weekday === 6 ? "Saturday" : now.weekday === 0 ? "Sunday" : "holiday"})`;
  const { open, close } = plan;
  const early = close === EARLY_CLOSE ? ", early close day" : "";
  if (now.minutes < open) return `${stamp}: pre-open, regular session opens ${clock(open)} ET in ${open - now.minutes} minutes${early}`;
  if (now.minutes < close) return `${stamp}: regular session open, closes ${clock(close)} ET in ${close - now.minutes} minutes${early}`;
  return `${stamp}: post-close, regular session ended ${clock(close)} ET${early}`;
}
