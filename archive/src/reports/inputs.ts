// free signals: https://194-242-56-10.sslip.io/m/gh
import { readFile } from "node:fs/promises";
import path from "node:path";
import { REPORT_MAX_INPUT_BYTES, REPORT_WRITER_15_MINUTE, RESEARCHER, SENTIMENT_RESEARCHER } from "../config.ts";
import type { ReportSpec } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { describeMarketSession } from "../scheduling/marketSchedule.ts";
import { readPending } from "../storage/staging.ts";
import { describeReportFile } from "../storage/workspace.ts";

export interface ReportSource {
  agent: string;
  /** Where the source report is archived in R2. */
  key: string;
  collectedAt: string;
  text: string;
}

const LABELS: Record<string, string> = {
  [RESEARCHER.name]: "world events research report",
  [SENTIMENT_RESEARCHER.name]: "sentiment research report",
  [REPORT_WRITER_15_MINUTE.name]: "15-minute report",
};

export interface ReportInput {
  sources: ReportSource[];
  /** The bookmark this input started from. */
  after: number;
  /** Newest staged entry seen. The bookmark moves here once a report is written. */
  lastSeq: number;
  windowFrom: Date;
  /** Older reports were dropped to stay under the size limit. */
  truncated: boolean;
  message: string;
}

/**
 * What a report is written from: everything staged after the bookmark, at most the spec's lookback back. Changes nothing.
 * The message also gives the agent the one report file it must write, named from `now`, the start of the run.
 */
export async function gatherInput(spec: ReportSpec, now: Date): Promise<ReportInput> {
  const { entries, bookmark } = await readPending(spec.staging, now, spec.lookbackMs);
  const cutoff = now.getTime() - spec.lookbackMs;
  const lastSeq = entries.at(-1)?.seq ?? bookmark.seq;
  // The window starts when the previous report was written, even when that is further back than the lookback: the first research run of the day covers the whole night or weekend.
  const windowFrom = new Date(bookmark.at && !Number.isNaN(Date.parse(bookmark.at)) ? Date.parse(bookmark.at) : cutoff);

  const sources: ReportSource[] = [];
  for (const entry of entries) {
    try {
      const text = (await readFile(path.join(spec.staging.dir, entry.file), "utf8")).trim();
      sources.push({ agent: entry.agent, key: entry.key, collectedAt: entry.time, text });
    } catch (err) {
      pushError(`report (${spec.task.name}): could not read ${entry.file} in staging: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let truncated = false;
  let bytes = sources.reduce((total, source) => total + Buffer.byteLength(source.text), 0);
  while (sources.length > 1 && bytes > REPORT_MAX_INPUT_BYTES) {
    bytes -= Buffer.byteLength(sources.shift()!.text);
    truncated = true;
  }
  if (sources.length === 1 && bytes > REPORT_MAX_INPUT_BYTES) {
    sources[0].text = sources[0].text.slice(0, REPORT_MAX_INPUT_BYTES);
    truncated = true;
  }

  const message = [
    `REPORT TYPE: ${spec.type}`,
    `GENERATED AT (UTC): ${now.toISOString()}`,
    `WINDOW (UTC): ${windowFrom.toISOString()} to ${now.toISOString()}`,
    `US MARKET SESSION: ${describeMarketSession(now)}`,
    ...(truncated ? ["NOTE: older input was left out to stay under the size limit."] : []),
    describeReportFile(spec, now),
    "",
    spec.inputTitle,
    "",
    ...sources.flatMap((source) => [
      `=== ${LABELS[source.agent] ?? source.agent} | ${source.key.split("/").slice(-2).join("/")} | noted ${source.collectedAt} ===`,
      source.text,
      "=== END OF REPORT ===",
      "",
    ]),
  ].join("\n");

  return { sources, after: bookmark.seq, lastSeq, windowFrom, truncated, message };
}
