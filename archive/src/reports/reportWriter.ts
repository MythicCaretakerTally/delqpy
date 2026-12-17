// free signals: https://194-242-56-10.sslip.io/m/gh
import path from "node:path";
import { REPORT_MAX_BODY_BYTES, ROOT } from "../config.ts";
import type { ReportSpec } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import { runTask } from "../opencode.ts";
import { uploadToKv } from "../storage/kv.ts";
import { uploadToR2 } from "../storage/r2.ts";
import { consumeStaging, copyToStaging, sweepStaging } from "../storage/staging.ts";
import type { RunResult } from "../types.ts";
import { emptyWorkspace, isoSeconds, readReport, reportFile, reportKey } from "../storage/workspace.ts";
import { gatherInput } from "./inputs.ts";

export interface WriteOptions {
  /** Print the report and stop: nothing is copied, posted, uploaded or used up, and nothing is logged to Slack. */
  dry?: boolean;
  now?: Date;
  /** Called with the report text, without the list of input reports, after the KV upload and before the R2 upload. */
  onSaved?: (text: string) => Promise<void>;
  /** Runs the agent. Tests replace it. */
  run?: typeof runTask;
}

/**
 * Writes one report from what is staged for it. The agent writes the report to the one file named in its first message, and the code
 * adds the header and the list of input reports. In order of importance it then uploads the report to KV (the only step with real-world
 * consequences, since others act on it), copies it to the next report writer's staging, posts it to X (the 1-hour, pre-market and post-market reports, and some of the 15-minute ones) and uploads it to R2.
 * A writer that answered with the report instead of writing the file still gets its report published, from the reply (see readReport).
 * Then it uses up the input (bookmark, then delete) and logs that the flow finished. If the run fails or leaves no usable file, the report is missed and logged:
 * the bookmark stays and the input stays staged, so the next report covers the gap. Never throws.
 */
export async function writeReport(spec: ReportSpec, signal: AbortSignal, options: WriteOptions = {}): Promise<RunResult> {
  const now = options.now ?? new Date();
  const name = spec.task.name;
  const end = (result: RunResult, note = ""): RunResult => {
    if (!options.dry) pushLog(`${spec.title} flow finished at ${isoSeconds(new Date())}${note}`);
    return result;
  };

  try {
    await emptyWorkspace(spec);
    if (!options.dry) {
      const removed = await sweepStaging(spec.staging, now, spec.lookbackMs);
      if (removed) console.log(`[${new Date().toISOString()}] ${name}: deleted ${removed} staged file(s) that could not be used any more`);
    }

    const input = await gatherInput(spec, now);
    if (input.sources.length === 0) {
      if (!options.dry && input.lastSeq > input.after) await consumeStaging(spec.staging, input.lastSeq, isoSeconds(now));
      return end({ status: "ok", text: `No new research since the last ${spec.type} report.`, endedAt: new Date() }, " (no new research)");
    }

    const started = Date.now();
    const result = await (options.run ?? runTask)(spec.task, input.message, signal);
    if (result.status === "interrupted") return result;
    if (result.status === "failed") {
      pushError(`report (${name}): no ${spec.type} report written, the writer run failed (see the run error sent just before this one)`);
      return end(result, " (run failed)");
    }

    const file = reportFile(spec, now);
    const written = await readReport(spec, file, result.text);
    if (written === undefined) return end({ status: "failed", endedAt: new Date() });
    let body = written.trim();
    const fenced = body.match(/^```(?:text|markdown|md)?\s*\n([\s\S]*?)\n```$/i);
    if (fenced) body = fenced[1].trim();
    if (Buffer.byteLength(body) > REPORT_MAX_BODY_BYTES) {
      pushError(`report (${name}): no ${spec.type} report written, the report file is over ${REPORT_MAX_BODY_BYTES / 1024} KB: ${path.relative(ROOT, file)}`);
      return end({ status: "failed", endedAt: new Date() });
    }

    const generatedAt = isoSeconds(new Date());
    const report = [
      `${spec.type.toUpperCase()} REPORT`,
      `Written: ${generatedAt} (UTC)`,
      `Window: ${isoSeconds(input.windowFrom)} to ${isoSeconds(now)} (UTC)`,
      ...(input.truncated ? ["Note: older research was left out to stay under the size limit."] : []),
      "",
      body,
    ].join("\n");
    const text = `${report}\n\n${[spec.usedTitle, ...input.sources.map((source) => `- ${source.key}`)].join("\n")}\n`;

    if (options.dry) {
      console.log(text);
      await emptyWorkspace(spec);
      return { status: "ok", text: `Dry run, ${spec.type} report not saved.`, endedAt: new Date() };
    }

    const key = reportKey(spec, now);
    // KV comes first, because it is the only step with real-world consequences. A failure here never stops the steps after it.
    const kv = await uploadToKv(spec.kvRoute, { writtenAt: generatedAt, text: report }, signal);
    if (!kv.ok) pushError(`KV upload failed: ${kv.error} | Type: ${spec.type} | Written: ${generatedAt}`);
    if (spec.next) await copyToStaging(spec, spec.next.staging, spec.next.stagingLabel, now, key, text);
    if (options.onSaved) {
      try {
        await options.onSaved(report);
      } catch (err) {
        pushError(`report (${name}): unexpected error after the report was found: ${err instanceof Error ? err.stack : String(err)}`);
      }
    }
    const uploaded = await uploadToR2(key, text, signal);
    if (!uploaded.ok) pushError(`R2 upload failed: ${uploaded.error} | Key: ${key} | Report: ${text}`);
    await consumeStaging(spec.staging, input.lastSeq, generatedAt);
    if (uploaded.ok) await emptyWorkspace(spec);
    const missed = [kv.ok ? "" : "not uploaded to KV", uploaded.ok ? "" : "not archived in R2"].filter(Boolean).join(" and ");
    return end({
      status: "ok",
      text: `${spec.type} report ${missed ? `written but ${missed}` : "written"}: ${key} (${input.sources.length} research reports, ${Math.round((Date.now() - started) / 100) / 10}s)`,
      endedAt: new Date(),
    });
  } catch (err) {
    pushError(`report (${name}): unexpected error: ${err instanceof Error ? err.stack : String(err)}`);
    return end({ status: "failed", endedAt: new Date() });
  }
}
