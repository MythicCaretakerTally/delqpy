// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { X_MAX_POST_LENGTH } from "../config.ts";
import type { ReportSpec } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { postToX } from "./x.ts";

/** Posts a saved report to X as written, with its links broken and the banner and disclaimer added (see postToX). A report that is too long is logged and not posted. Never throws. */
export async function postReport(spec: ReportSpec, text: string): Promise<void> {
  try {
    const posted = await postToX(text, { limit: X_MAX_POST_LENGTH, type: spec.type });
    if (posted.ok) console.log(`[${new Date().toISOString()}] posted the ${spec.type} report to X: ${posted.url}`);
    else console.error(`[${new Date().toISOString()}] ${spec.type} report not posted to X (${posted.status}): ${posted.error}`);
  } catch (err) {
    pushError(`report (${spec.task.name}): could not post the ${spec.type} report to X: ${err instanceof Error ? err.message : String(err)}`);
  }
}
