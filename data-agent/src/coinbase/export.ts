import { CHECKER_DIR_NAME, R2_SESSION_EXPORTS_PREFIX } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import type { UploadResult } from "../storage/common.ts";

export interface ExportDeps {
  upload: (key: string, text: string, signal?: AbortSignal) => Promise<UploadResult>;
  saveRecovery: (key: string, text: string) => Promise<string>;
}

const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const kb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KB`;

// session_exports/coinbase_symbol_checker/<UTC date>/<UTC start time>.jsonl, the same date folder as the other agents' exports.
export function checkSessionKey(startedAt: Date): string {
  const iso = startedAt.toISOString();
  return `${R2_SESSION_EXPORTS_PREFIX}/${CHECKER_DIR_NAME}/${iso.slice(0, 10)}/${iso.slice(11, 19).replaceAll(":", "-")}.jsonl`;
}

// Uploads the raw stream of one checker session. It never throws: a file R2 does not take is saved under recovery/ with the key as its path
// and reported with pushError (a failure caused only by a shutdown is saved to recovery silently, as with the other agents).
export async function exportCheckSession(deps: ExportDeps, startedAt: Date, lines: readonly string[], signal?: AbortSignal): Promise<void> {
  const key = checkSessionKey(startedAt);
  const text = `${lines.join("\n")}\n`;
  let error = "stopped by shutdown before the upload started";
  if (!signal?.aborted) {
    try {
      const uploaded = await deps.upload(key, text, signal);
      if (uploaded.ok) {
        pushLog(`coinbase check session exported: ${key} | ${kb(text.length)}`);
        return;
      }
      error = uploaded.error;
    } catch (err) {
      error = errorText(err);
    }
  }
  const shutdown = signal?.aborted === true;
  try {
    const path = await deps.saveRecovery(key, text);
    if (!shutdown) pushError(`coinbase check session export failed: R2 upload of ${key}: ${error} | Saved to recovery: ${path}`);
  } catch (err) {
    pushError(`coinbase check session export failed: R2 upload of ${key}: ${error} | NOT saved anywhere (recovery write failed: ${errorText(err)})`);
  }
}
