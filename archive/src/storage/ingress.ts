// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import {
  INGRESS_ENV, INGRESS_MAX_ATTEMPTS, INGRESS_MAX_BODY_BYTES, INGRESS_REQUEST_TIMEOUT_MS, INGRESS_RETRY_BASE_MS, INGRESS_RETRY_CAP_MS,
} from "../config.ts";
import type { ResearchFlow } from "../config.ts";
import { loadEnv, sleep } from "./common.ts";
import { stamp } from "./workspace.ts";

export type IngressSource = ResearchFlow["ingressSource"];

/** `seq` is the report's number in ingress. `duplicate` is true when ingress already had this exact report (an earlier attempt got through unseen). */
export type IngressResult = { ok: true; seq: number; duplicate: boolean } | { ok: false; error: string };

export interface IngressOptions {
  maxAttempts?: number;
  baseMs?: number;
  capMs?: number;
  timeoutMs?: number;
}

interface Settings {
  url: string;
  secret: string;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** What a refusal means. Ingress answers errors with an empty body, so the status is all there is. */
const REASONS: Record<number, string> = {
  400: "rejected: bad Idempotency-Key or X-Report-Time (format, future, older than 24 hours), empty body or body not UTF-8",
  401: "the secret is missing, wrong, or not set on the worker",
  404: "wrong URL or path",
  405: "the method must be POST",
  409: "this Idempotency-Key was already used for different content",
  413: "the body is over 64 KB",
  415: "Content-Type must be text/plain",
};

/** `world/2026-11-03T11-40-00`: the source and the run's start in UTC, the same instant that names the report file and the R2 object. */
export function ingressKey(source: IngressSource, startedAt: Date): string {
  const { date, time } = stamp(startedAt);
  return `${source}/${date}T${time}`;
}

/** `2026-11-03T11:40:00Z`, the same instant as the key. */
const reportTime = (startedAt: Date) => `${startedAt.toISOString().slice(0, 19)}Z`;

/** Read on every upload (see loadEnv). Reports the names that are missing, never the values. The secret is only ever sent over https, or to this machine. */
function loadSettings(): { settings: Settings } | { error: string } {
  const value = loadEnv();
  const missing = Object.values(INGRESS_ENV).filter((name) => !value(name));
  if (missing.length) return { error: `missing in .env: ${missing.join(", ")}` };

  let url: URL;
  try {
    url = new URL(value(INGRESS_ENV.url)!);
  } catch {
    return { error: `${INGRESS_ENV.url} is not a valid URL` };
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    return { error: `${INGRESS_ENV.url} must start with https://` };
  }
  return { settings: { url: url.href, secret: value(INGRESS_ENV.secret)! } };
}

/** One attempt. The confirmation, or the reason there is none and whether another attempt could help. Never includes the headers or the error's message. */
async function attempt(
  settings: Settings,
  headers: Record<string, string>,
  body: Uint8Array<ArrayBuffer>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ seq: number; duplicate: boolean } | { reason: string; retry: boolean }> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(settings.url, {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${settings.secret}` },
      body,
      redirect: "manual",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    const status = response.status;
    if (status === 200 || status === 201) {
      try {
        const seq = ((await response.json()) as { seq?: unknown }).seq;
        if (typeof seq === "number" && Number.isInteger(seq) && seq > 0) return { seq, duplicate: status === 200 };
      } catch {
        // Not ingress's reply.
      }
      return { reason: `HTTP ${status} but the reply was not ingress's confirmation`, retry: false };
    }
    await response.body?.cancel().catch(() => undefined);
    if (status >= 300 && status < 400) return { reason: `HTTP ${status}: redirects are not followed`, retry: false };
    const retry = status === 408 || status === 429 || status >= 500;
    return { reason: `HTTP ${status}${REASONS[status] ? `: ${REASONS[status]}` : ""}`, retry };
  } catch (err) {
    // Only the kind of error is reported, never its message.
    const cause = err instanceof Error && typeof (err.cause as { code?: unknown } | undefined)?.code === "string" ? ` ${(err.cause as { code: string }).code}` : "";
    return { reason: `network error or timeout (${err instanceof Error ? err.name : "unknown"}${cause})`, retry: true };
  }
}

/**
 * Sends one research report to ingress. Every attempt sends the same Idempotency-Key and the same bytes, so a retry after an answer that never arrived is
 * stored once (ingress answers it with 200 and the first number). Only a network error, a timeout, 408, 429 or a server-side failure is tried again, with
 * random waits that grow up to a cap. A refusal would be refused every time, so it fails at once. A shutdown stops further retries.
 * Never throws and never reports the secret.
 */
export async function uploadToIngress(source: IngressSource, startedAt: Date, text: string, signal?: AbortSignal, options: IngressOptions = {}): Promise<IngressResult> {
  const { maxAttempts = INGRESS_MAX_ATTEMPTS, baseMs = INGRESS_RETRY_BASE_MS, capMs = INGRESS_RETRY_CAP_MS, timeoutMs = INGRESS_REQUEST_TIMEOUT_MS } = options;
  try {
    const loaded = loadSettings();
    if ("error" in loaded) return { ok: false, error: loaded.error };
    if (Number.isNaN(startedAt.getTime())) return { ok: false, error: "the run start is not a valid date" };

    // Encoded once, so every attempt sends the same bytes (different bytes under the same key would be a 409).
    const body = new Uint8Array(Buffer.from(text, "utf8"));
    if (body.byteLength === 0) return { ok: false, error: "the report is empty" };
    if (body.byteLength > INGRESS_MAX_BODY_BYTES) return { ok: false, error: `the report is ${body.byteLength} bytes, over the ${INGRESS_MAX_BODY_BYTES} byte limit, so it was not sent` };

    const headers = {
      "content-type": "text/plain; charset=utf-8",
      "idempotency-key": ingressKey(source, startedAt),
      "x-report-time": reportTime(startedAt),
    };
    let reason = "";
    for (let n = 1; n <= maxAttempts; n++) {
      // A signal that is already aborted would not wake the wait, so the wait is skipped.
      if (n > 1 && !signal?.aborted) await sleep(Math.random() * Math.min(capMs, baseMs * 2 ** (n - 2)), signal);
      if (signal?.aborted) return { ok: false, error: n === 1 ? "stopped by shutdown before the first attempt" : `${reason} (retries stopped by shutdown after ${n - 1} attempt${n === 2 ? "" : "s"})` };
      const result = await attempt(loaded.settings, headers, body, timeoutMs, signal);
      if ("seq" in result) return { ok: true, seq: result.seq, duplicate: result.duplicate };
      reason = result.reason;
      if (!result.retry) return { ok: false, error: reason };
    }
    return { ok: false, error: `${reason} (after ${maxAttempts} attempts)` };
  } catch (err) {
    return { ok: false, error: `unexpected error (${err instanceof Error ? err.name : "unknown"})` };
  }
}
