// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { LISTINGS_DOWNLOAD_RETRY_WAITS_MS, LISTINGS_REQUEST_TIMEOUT_MS, LISTINGS_USER_AGENT } from "../config.ts";
import { sleep } from "../storage/common.ts";

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type Downloaded = { ok: true; text: string } | { ok: false; error: string; aborted: boolean };

export interface DownloadOptions {
  fetchFn?: FetchFn;
  signal?: AbortSignal;
  timeoutMs?: number;
  retryWaitsMs?: readonly number[];
  json?: boolean;
}

const errorText = (err: unknown) => (err instanceof Error ? err.name : String(err));

// One file as text. A status other than 200, an empty body, a timeout or a network error is a failed attempt, retried after growing waits.
// An abort (the service is stopping) ends it at once and is flagged so the caller stays quiet.
export async function download(url: string, options: DownloadOptions = {}): Promise<Downloaded> {
  const { fetchFn = fetch, signal, timeoutMs = LISTINGS_REQUEST_TIMEOUT_MS, retryWaitsMs = LISTINGS_DOWNLOAD_RETRY_WAITS_MS, json = false } = options;
  const headers: Record<string, string> = { "user-agent": LISTINGS_USER_AGENT };
  if (json) headers.accept = "application/json";
  const attempts = retryWaitsMs.length + 1;
  let error = "";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) return { ok: false, error: "stopped by shutdown", aborted: true };
    try {
      const response = await fetchFn(url, { headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
      if (response.status === 200) {
        const text = await response.text();
        if (text.trim()) return { ok: true, text };
        error = "empty body";
      } else {
        await response.body?.cancel().catch(() => undefined);
        error = `HTTP ${response.status}`;
      }
    } catch (err) {
      if (signal?.aborted) return { ok: false, error: "stopped by shutdown", aborted: true };
      error = errorText(err);
    }
    if (attempt < attempts) await sleep(retryWaitsMs[attempt - 1] ?? 0, signal);
  }
  return { ok: false, error: `${attempts} attempts failed, last failure: ${error}`, aborted: false };
}
