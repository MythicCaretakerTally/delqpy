// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { ENV_FILE, FLUSH_TIMEOUT_MS, SLACK_REQUEST_TIMEOUT_MS, SLACK_RETRY_AFTER_CAP_MS, SLACK_RETRY_WAITS_MS } from "../config.ts";

export interface PusherOptions {
  urlEnv: string;
  prefix: string;
  onFailure: (message: string, reason: string) => void;
  dedupeWindowMs?: number;
  retryWaitsMs?: readonly number[];
  timeoutMs?: number;
}

interface Channel {
  pending: Map<Promise<void>, string>;
  releaseHeld: () => void;
  fail: (message: string, reason: string) => void;
}

const channels: Channel[] = [];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Slack reads &, < and > as markup, and <!channel> would ping people.
const escapeSlack = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function createPusher(options: PusherOptions): (message: string) => void {
  const { urlEnv, prefix, dedupeWindowMs, retryWaitsMs = SLACK_RETRY_WAITS_MS, timeoutMs = SLACK_REQUEST_TIMEOUT_MS } = options;
  const pending = new Map<Promise<void>, string>();
  const recent = new Map<string, { repeats: number; timer: NodeJS.Timeout }>();

  function fail(message: string, reason: string): void {
    try {
      options.onFailure(message, reason);
    } catch {
      return;
    }
  }

  function webhookUrl(): string | undefined {
    const fromEnv = process.env[urlEnv]?.trim();
    if (fromEnv) return fromEnv;
    try {
      return parseEnv(readFileSync(ENV_FILE, "utf8"))[urlEnv]?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async function deliver(message: string): Promise<void> {
    const url = webhookUrl();
    if (!url) return fail(message, `${urlEnv} is not set`);
    const body = JSON.stringify({ text: escapeSlack(`${prefix}${message}`) });
    const attempts = retryWaitsMs.length + 1;
    let reason = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let wait = retryWaitsMs[attempt - 1] ?? 0;
      try {
        const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(timeoutMs) });
        const retryAfter = Number(response.headers.get("retry-after"));
        await response.body?.cancel().catch(() => undefined);
        if (response.ok) return;
        reason = `HTTP ${response.status}`;
        if (response.status === 429 && retryAfter > 0) wait = Math.max(wait, Math.min(retryAfter * 1000, SLACK_RETRY_AFTER_CAP_MS));
      } catch (err) {
        reason = err instanceof Error ? err.name : "error";
      }
      if (attempt < attempts) await sleep(wait);
    }
    fail(message, `${attempts} attempts failed, last failure: ${reason}`);
  }

  function send(message: string): void {
    const job: Promise<void> = deliver(message).catch(() => undefined).finally(() => pending.delete(job));
    pending.set(job, message);
  }

  function closeWindow(message: string): void {
    const seen = recent.get(message);
    recent.delete(message);
    if (seen && seen.repeats > 0) send(`${message}\n(repeated ${seen.repeats} more times in the last ${(dedupeWindowMs ?? 0) / 60_000} minutes)`);
  }

  channels.push({
    pending,
    fail,
    releaseHeld() {
      for (const [message, seen] of [...recent]) {
        clearTimeout(seen.timer);
        closeWindow(message);
      }
    },
  });

  return function push(message: string): void {
    try {
      const text = String(message).trim() || "(empty message)";
      if (dedupeWindowMs) {
        const seen = recent.get(text);
        if (seen) {
          seen.repeats++;
          return;
        }
        const timer = setTimeout(() => closeWindow(text), dedupeWindowMs);
        timer.unref();
        recent.set(text, { repeats: 0, timer });
      }
      send(text);
    } catch {
      fail(typeof message === "string" ? message : "(message could not be read)", "unexpected error");
    }
  };
}

export async function flushSlack(timeoutMs: number = FLUSH_TIMEOUT_MS): Promise<void> {
  for (const channel of channels) channel.releaseHeld();
  const jobs = channels.flatMap((channel) => [...channel.pending.keys()]);
  if (jobs.length === 0) return;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    Promise.allSettled(jobs).then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  if (timedOut) {
    for (const channel of channels) {
      for (const message of channel.pending.values()) channel.fail(message, "the program is exiting");
    }
  }
}
