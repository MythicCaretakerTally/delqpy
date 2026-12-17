// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { createHash } from "node:crypto";
import { REPORT_SOURCES, type Settings, type SettingsResult } from "../config.ts";
import type { ReportStore } from "../db/reports.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import { sleep } from "../scheduling/sleep.ts";
import type { Job } from "../scheduling/scheduler.ts";
import type { CursorStore } from "../state/cursor.ts";

export interface Timing {
  attemptTimeoutMs: number;
  runDeadlineMs: number;
  backoffMs: readonly number[];
  maxPages: number;
}

export type CheckResult = { ok: true } | { ok: false; fatal: boolean; reason: string };

export type IngressDataJob = Job & { check(signal: AbortSignal): Promise<CheckResult> };

export interface IngressDataJobOptions {
  getSettings: () => SettingsResult;
  cursor: CursorStore;
  reports: ReportStore;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  alert?: (message: string) => void;
  notice?: (message: string) => void;
  timing?: Partial<Timing>;
}

interface Report {
  seq: number;
  source: string;
  idempotencyKey: string;
  reportTime: string;
  receivedAt: string;
  sha256: string;
  body: string;
}

interface DataResponse {
  epoch: string;
  head: number;
  oldest: number | null;
  hasMore: boolean;
  reports: Report[];
}

type FailureKind = "transient" | "config";

type PageResult =
  | { ok: true; data: DataResponse }
  | { ok: false; reason: string; silent: boolean; kind: FailureKind };

const EVERY_MS = 20_000;
const MAX_RUN_MS = 30_000;
const SELF_CHECK_AFTER = Number.MAX_SAFE_INTEGER;
const ATTEMPTS = 3;
export const DEFAULT_TIMING: Timing = {
  attemptTimeoutMs: 8_000,
  runDeadlineMs: 25_000,
  backoffMs: [500, 1_000],
  maxPages: 50,
};

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === "string";

function isReport(value: unknown): value is Report {
  if (typeof value !== "object" || value === null) return false;
  const report = value as Record<string, unknown>;
  return (
    isCount(report.seq) &&
    report.seq >= 1 &&
    isText(report.source) &&
    isText(report.idempotencyKey) &&
    isText(report.reportTime) &&
    isText(report.receivedAt) &&
    isText(report.sha256) &&
    isText(report.body)
  );
}

function parseData(value: unknown): DataResponse | null {
  if (typeof value !== "object" || value === null) return null;
  const data = value as Record<string, unknown>;
  if (
    !isText(data.epoch) ||
    !isCount(data.head) ||
    !(data.oldest === null || isCount(data.oldest)) ||
    typeof data.hasMore !== "boolean" ||
    !Array.isArray(data.reports) ||
    !data.reports.every(isReport)
  ) {
    return null;
  }
  return data as unknown as DataResponse;
}

// JSON.stringify leaves DEL, the C1 controls and U+2028/U+2029 raw; log tools and terminals can treat them as line breaks or escape starters.
const UNSAFE_LOG_CHARS = new RegExp(
  `[${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`,
  "g",
);

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function toLogLine(report: Report): string {
  return JSON.stringify(report).replace(UNSAFE_LOG_CHARS, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const isRetryableStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

// Only the error name and code: never the message or request headers, which could hold the secret.
function describeError(error: unknown): string {
  const name = error instanceof Error ? error.name : "unknown";
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  return typeof cause?.code === "string" ? `network error (${name}: ${cause.code})` : `network error (${name})`;
}

export function createIngressDataJob(options: IngressDataJobOptions): IngressDataJob {
  const fetchImpl = options.fetch ?? fetch;
  const log = options.log ?? ((line: string) => console.log(line));
  const alert = options.alert ?? pushError;
  const notice = options.notice ?? pushLog;
  const timing: Timing = { ...DEFAULT_TIMING, ...options.timing };

  let cursor = 0;
  let epoch: string | null = null;
  let failedRuns = 0;
  let alerted = false;
  let loaded: Promise<void> | null = null;
  let blocked = false;
  let saved: { epoch: string; cursor: number } | null = null;

  // A missing file is a first start (replay what ingress holds). A corrupt one stops the job: silently replaying days of reports could be worse.
  function ensureLoaded(): Promise<void> {
    loaded ??= (async () => {
      const result = await options.cursor.load();
      if (result.status === "ok") {
        cursor = result.cursor;
        epoch = result.epoch;
        saved = { epoch: result.epoch, cursor: result.cursor };
      } else if (result.status === "corrupt") {
        blocked = true;
        alert(`ingress-data: cursor file unreadable (${result.reason}); refusing to run until it is fixed or deleted`);
      }
    })();
    return loaded;
  }

  async function persist(): Promise<void> {
    if (epoch === null) return;
    if (saved !== null && saved.epoch === epoch && saved.cursor === cursor) return;
    try {
      await options.cursor.save({ epoch, cursor });
      saved = { epoch, cursor };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      alert(`ingress-data: could not save the cursor: ${code ?? (error instanceof Error ? error.name : "error")}`);
    }
  }

  // Alerts on state changes only: configuration mistakes at once, other failures on the 3rd run in a row and then every 6th.
  function reportFailure(kind: FailureKind, reason: string): void {
    failedRuns += 1;
    if (kind === "config") {
      alert(`ingress-data: ${reason}`);
      alerted = true;
    } else if (failedRuns === 3 || (failedRuns > 3 && (failedRuns - 3) % 6 === 0)) {
      alert(`ingress-data: failing for ${failedRuns} runs in a row: ${reason}`);
      alerted = true;
    }
  }

  function reportSuccess(): void {
    if (alerted) notice(`ingress-data: recovered after ${failedRuns} failed runs`);
    failedRuns = 0;
    alerted = false;
  }

  async function fetchPage(settings: Settings, after: number, jobSignal: AbortSignal, runSignal: AbortSignal): Promise<PageResult> {
    const url = new URL(settings.url);
    url.searchParams.set("after", String(after));
    let lastReason = "request failed";

    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const response = await fetchImpl(url, {
          method: "GET",
          headers: { Authorization: `Bearer ${settings.secret}`, Accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.any([runSignal, AbortSignal.timeout(timing.attemptTimeoutMs)]),
        });

        if (response.status === 200) {
          const parsed = parseData(await response.json());
          return parsed === null
            ? { ok: false, reason: "malformed response", silent: false, kind: "transient" }
            : { ok: true, data: parsed };
        }

        void response.body?.cancel().catch(() => undefined);
        if (response.status >= 300 && response.status < 400) {
          return { ok: false, reason: `HTTP ${response.status}: redirects are not followed`, silent: false, kind: "config" };
        }
        if (!isRetryableStatus(response.status)) {
          return { ok: false, reason: `HTTP ${response.status}`, silent: false, kind: "config" };
        }
        lastReason = `HTTP ${response.status}`;
      } catch (error) {
        if (jobSignal.aborted) return { ok: false, reason: "aborted", silent: true, kind: "transient" };
        if (runSignal.aborted) {
          return { ok: false, reason: `run deadline of ${timing.runDeadlineMs} ms exceeded`, silent: false, kind: "transient" };
        }
        if (error instanceof SyntaxError) return { ok: false, reason: "response is not valid JSON", silent: false, kind: "transient" };
        lastReason =
          error instanceof Error && error.name === "TimeoutError"
            ? `timed out after ${timing.attemptTimeoutMs} ms`
            : describeError(error);
      }

      if (attempt < ATTEMPTS) await sleep(timing.backoffMs[attempt - 1] ?? 1_000, runSignal);
      if (jobSignal.aborted) return { ok: false, reason: "aborted", silent: true, kind: "transient" };
      if (runSignal.aborted) {
        return { ok: false, reason: `run deadline of ${timing.runDeadlineMs} ms exceeded`, silent: false, kind: "transient" };
      }
    }
    return { ok: false, reason: `${lastReason} after ${ATTEMPTS} attempts`, silent: false, kind: "transient" };
  }

  // Returns true when the run should end after this page.
  function handle(data: DataResponse): boolean {
    if ((epoch !== null && data.epoch !== epoch) || cursor > data.head) {
      alert(
        `ingress-data: ingress log was reset (cursor ${cursor}, head ${data.head}); replaying from the start`,
      );
      epoch = data.epoch;
      cursor = 0;
      return true;
    }
    epoch = data.epoch;

    const firstAvailable = data.oldest ?? data.head + 1;
    if (cursor > 0 && firstAvailable > cursor + 1) {
      alert(
        `ingress-data: missed reports ${cursor + 1}..${firstAvailable - 1}, pruned before nexus fetched them`,
      );
      if (data.reports.length === 0) cursor = data.head;
    }

    let expected = Math.max(cursor + 1, data.oldest ?? 0);
    let good = 0;
    for (const report of data.reports) {
      if (report.seq !== expected) break;
      good += 1;
      expected += 1;
    }

    // Everything before the first bad report is stored and counted as done; the first bad one stops the run.
    const storable: Report[] = [];
    let problem: string | null = null;
    for (const report of data.reports.slice(0, good)) {
      if (!(REPORT_SOURCES as readonly string[]).includes(report.source)) {
        problem = `report seq ${report.seq} has the unknown source "${report.source.slice(0, 40)}"; nexus stops here until that source is added`;
        break;
      }
      if (sha256Hex(report.body) !== report.sha256) {
        problem = `report seq ${report.seq} does not match its hash; nexus stops here`;
        break;
      }
      storable.push(report);
    }

    if (storable.length > 0) {
      try {
        const stored = options.reports.insertMany(data.epoch, storable);
        for (const seq of stored.conflicts) {
          alert(`ingress-data: report seq ${seq} is already stored with different content; the stored copy was kept`);
        }
      } catch (error) {
        const detail = error as NodeJS.ErrnoException & { errstr?: string };
        alert(
          `ingress-data: could not store reports seq ${storable[0]!.seq}..${storable.at(-1)!.seq}: ${detail.code ?? (error instanceof Error ? error.name : "error")}${detail.errstr ? ` (${detail.errstr})` : ""}`,
        );
        return true;
      }
      for (const report of storable) log(toLogLine(report));
      cursor = storable.at(-1)!.seq;
    }
    if (problem !== null) {
      alert(`ingress-data: ${problem}`);
      return true;
    }

    if (good < data.reports.length) {
      alert(
        `ingress-data: non-contiguous reports: expected seq ${expected}, got ${data.reports[good]!.seq}`,
      );
      return true;
    }
    if (data.hasMore && data.reports.length === 0) {
      alert("ingress-data: ingress reported hasMore without returning any reports");
      return true;
    }
    return !data.hasMore;
  }

  return {
    name: "ingress-data",
    everyMs: EVERY_MS,
    maxRunMs: MAX_RUN_MS,
    async run(jobSignal: AbortSignal): Promise<void> {
      await ensureLoaded();
      if (blocked) return;
      const settings = options.getSettings();
      if (!settings.ok) {
        reportFailure("config", settings.reason);
        return;
      }
      const runSignal = AbortSignal.any([jobSignal, AbortSignal.timeout(timing.runDeadlineMs)]);
      for (let page = 0; page < timing.maxPages; page++) {
        const result = await fetchPage(settings.settings, cursor, jobSignal, runSignal);
        if (!result.ok) {
          if (!result.silent) reportFailure(result.kind, result.reason);
          return;
        }
        reportSuccess();
        const done = handle(result.data);
        await persist();
        if (done) return;
      }
    },

    // after=MAX_SAFE_INTEGER always gets an empty list back, so this checks the URL, the secret and the answer without moving any reports.
    async check(signal: AbortSignal): Promise<CheckResult> {
      await ensureLoaded();
      const settings = options.getSettings();
      if (!settings.ok) return { ok: false, fatal: true, reason: settings.reason };
      const runSignal = AbortSignal.any([signal, AbortSignal.timeout(timing.runDeadlineMs)]);
      const result = await fetchPage(settings.settings, SELF_CHECK_AFTER, signal, runSignal);
      return result.ok ? { ok: true } : { ok: false, fatal: result.kind === "config", reason: result.reason };
    },
  };
}
