// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { KV_ENV, KV_REQUEST_TIMEOUT_MS, KV_RETRY_WAITS_MS } from "../config.ts";
import { loadEnv, sleep } from "./common.ts";
import type { UploadResult } from "./common.ts";

/** One finished report for the worker. `writtenAt` is when the report was written, like 2026-01-31T14:05:09Z. */
export interface KvReport {
  writtenAt: string;
  text: string;
}

interface Settings {
  origin: string;
  token: string;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Read on every upload (see loadEnv). Reports the names that are missing, never the values. The token is only ever sent over https, or to this machine. */
function loadSettings(): { settings: Settings } | { error: string } {
  const value = loadEnv();
  const missing = Object.values(KV_ENV).filter((name) => !value(name));
  if (missing.length) return { error: `missing in .env: ${missing.join(", ")}` };

  let url: URL;
  try {
    url = new URL(value(KV_ENV.url)!);
  } catch {
    return { error: `${KV_ENV.url} is not a valid URL` };
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    return { error: `${KV_ENV.url} must start with https://` };
  }
  return { settings: { origin: url.origin, token: value(KV_ENV.token)! } };
}

/** One attempt. Undefined means the worker confirmed the report. Otherwise the reason it did not, and whether another attempt could help. */
async function attempt(settings: Settings, route: string, body: string): Promise<{ reason: string; retry: boolean } | undefined> {
  try {
    const response = await fetch(`${settings.origin}${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${settings.token}`, "content-type": "application/json" },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(KV_REQUEST_TIMEOUT_MS),
    });
    const raw = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim();
    if (response.status >= 300 && response.status < 400) return { reason: `HTTP ${response.status}: redirects are not followed`, retry: false };
    if (!response.ok) {
      let detail = raw.slice(0, 300);
      try {
        const message = (JSON.parse(raw) as { error?: unknown }).error;
        if (typeof message === "string") detail = message.slice(0, 300);
      } catch {
        // The reply was not the worker's JSON, so the start of it is shown instead.
      }
      const retry = response.status >= 500 || response.status === 408 || response.status === 429;
      return { reason: `HTTP ${response.status}${detail ? `: ${detail}` : ""}`, retry };
    }
    let confirmed = false;
    try {
      confirmed = (JSON.parse(raw) as { ok?: unknown }).ok === true;
    } catch {
      // Not the worker's reply.
    }
    return confirmed ? undefined : { reason: `HTTP ${response.status} but the reply was not the worker's confirmation`, retry: false };
  } catch (err) {
    return { reason: err instanceof Error ? `${err.name}: ${err.message}` : String(err), retry: true };
  }
}

/**
 * Sends a finished report to the worker route in up to 5 attempts with growing waits. It counts as uploaded only when the worker confirms it.
 * Only a network error, a timeout or a server-side failure is tried again: a refused token or report would be refused every time, and each wait would only
 * hold up what comes next. A shutdown stops further retries. Never throws and never reports the token.
 */
export async function uploadToKv(route: string, report: KvReport, signal?: AbortSignal): Promise<UploadResult> {
  const loaded = loadSettings();
  if ("error" in loaded) return { ok: false, error: loaded.error };

  const body = JSON.stringify(report);
  const attempts = KV_RETRY_WAITS_MS.length + 1;
  let reason = "";
  for (let n = 1; n <= attempts; n++) {
    if (n > 1) {
      await sleep(KV_RETRY_WAITS_MS[n - 2], signal);
      if (signal?.aborted) return { ok: false, error: `${reason} (retries stopped by shutdown after ${n - 1} attempt${n === 2 ? "" : "s"})` };
    }
    const failure = await attempt(loaded.settings, route, body);
    if (failure === undefined) return { ok: true };
    reason = failure.reason;
    if (!failure.retry) return { ok: false, error: reason };
  }
  return { ok: false, error: `${reason} (after ${attempts} attempts)` };
}
