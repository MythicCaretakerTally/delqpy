// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import type { ResearchFlow } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import { ingressKey, uploadToIngress } from "../storage/ingress.ts";
import { uploadToR2 } from "../storage/r2.ts";
import { copyToStaging } from "../storage/staging.ts";
import type { RunResult } from "../types.ts";
import { emptyWorkspace, isoSeconds, readReport, reportFile, reportKey } from "../storage/workspace.ts";

/**
 * Everything after a researcher's agent run, in this order:
 * find the report (exactly the file the agent was told to write), copy it to staging and note it in the staging index, start the upload to ingress (not waited for yet),
 * run `onReport` (breaking news, world researcher only), upload it to R2, empty the workspace once the R2 upload is confirmed, wait for the ingress upload,
 * and finally log that the flow finished.
 * An interrupted run does none of it. A failed run skips staging and ingress, so neither the report writers nor the quant bot see it. An ingress failure is only
 * reported: it never holds back breaking news, R2 or the cleanup. Never throws.
 */
export async function finishResearch(
  flow: ResearchFlow,
  startedAt: Date,
  result: RunResult,
  signal: AbortSignal,
  onReport?: (text: string, key: string) => Promise<void>,
): Promise<void> {
  if (result.status === "interrupted") return;
  const name = flow.task.name;
  let ingress: Promise<void> = Promise.resolve();
  try {
    const text = await readReport(flow, reportFile(flow, startedAt));
    if (text !== undefined) {
      const key = reportKey(flow, startedAt);
      if (result.status === "ok") {
        await copyToStaging(flow, flow.staging, flow.stagingLabel, startedAt, key, text);
        // The failure is reported the moment the upload settles, so it reaches Slack even if a later step throws. The flow waits for it at the end.
        const ingressId = ingressKey(flow.ingressSource, startedAt);
        ingress = uploadToIngress(flow.ingressSource, startedAt, text, signal).then((sent) => {
          if (sent.ok) console.log(`[${new Date().toISOString()}] ${name}: ingress ${sent.duplicate ? "already had" : "stored"} ${ingressId} as seq ${sent.seq}`);
          else pushError(`ingress upload failed: ${sent.error} | Source: ${flow.ingressSource} | Key: ${ingressId}`);
        });
      }
      if (onReport) {
        try {
          await onReport(text, key);
        } catch (err) {
          pushError(`research (${name}): unexpected error after the report was found: ${err instanceof Error ? err.stack : String(err)}`);
        }
      }
      const uploaded = await uploadToR2(key, text, signal);
      if (uploaded.ok) await emptyWorkspace(flow);
      else pushError(`R2 upload failed: ${uploaded.error} | Key: ${key} | Report: ${text}`);
    }
  } catch (err) {
    pushError(`research (${name}): unexpected error after the run: ${err instanceof Error ? err.stack : String(err)}`);
  }
  await ingress;
  pushLog(`${flow.title} flow finished at ${isoSeconds(new Date())}${result.status === "failed" ? " (run failed)" : ""}`);
}
