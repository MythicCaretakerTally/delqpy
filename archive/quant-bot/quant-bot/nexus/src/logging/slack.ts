// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { ENV_FILE, loadEnv, SLACK_REQUEST_TIMEOUT_MS, SLACK_RETRY_WAITS_MS } from "../config.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface PusherOptions {
  urlEnv: string;
  prefix: string;
  dedupeWindowMs?: number;
  retryWaitsMs?: readonly number[];
  requestTimeoutMs?: number;
  envFile?: string;
}

interface Channel {
  prefix: string;
  pending: Map<Promise<void>, string>;
  releaseHeld: () => void;
}

const channels: Channel[] = [];

// Slack reads &, < and > as markup, and tokens like <!channel> would ping people.
const escapeSlack = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function createPusher({
  urlEnv,
  prefix,
  dedupeWindowMs,
  retryWaitsMs = SLACK_RETRY_WAITS_MS,
  requestTimeoutMs = SLACK_REQUEST_TIMEOUT_MS,
  envFile = ENV_FILE,
}: PusherOptions): (message: string) => void {
  const pending = new Map<Promise<void>, string>();
  const recent = new Map<string, { repeats: number; timer: NodeJS.Timeout }>();

  async function deliver(message: string): Promise<void> {
    const url = loadEnv(envFile)(urlEnv);
    if (!url) {
      console.log(`${prefix}${message}\n(not sent to Slack: ${urlEnv} is not set)`);
      return;
    }
    const body = JSON.stringify({ text: escapeSlack(`${prefix}${message}`) });
    const attempts = retryWaitsMs.length + 1;
    let reason = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let wait = retryWaitsMs[attempt - 1] ?? 0;
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
        const { ok, status } = response;
        const retryAfter = Number(response.headers.get("retry-after"));
        await response.body?.cancel().catch(() => {});
        if (ok) return;
        reason = `HTTP ${status}`;
        if (status === 429 && retryAfter > 0) wait = Math.max(wait, Math.min(retryAfter * 1000, 120_000));
      } catch (error) {
        reason = error instanceof Error ? error.name : "error";
      }
      if (attempt < attempts) await sleep(wait);
    }
    console.log(`${prefix}${message}\n(not sent to Slack after ${attempts} attempts, last failure: ${reason})`);
  }

  function send(message: string): void {
    const job: Promise<void> = deliver(message)
      .catch(() => {})
      .finally(() => pending.delete(job));
    pending.set(job, message);
  }

  function closeWindow(message: string): void {
    const seen = recent.get(message);
    recent.delete(message);
    if (seen && seen.repeats > 0) {
      send(`${message}\n(repeated ${seen.repeats} more times in the last ${(dedupeWindowMs ?? 0) / 60000} minutes)`);
    }
  }

  channels.push({
    prefix,
    pending,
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
      try {
        console.log(`${prefix}${String(message)}`);
      } catch {
        // Nothing left to report with.
      }
    }
  };
}

export async function flushSlack(timeoutMs = 15_000): Promise<void> {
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
    for (const { prefix, pending } of channels) {
      for (const message of pending.values()) {
        console.log(`${prefix}${message}\n(not sent to Slack: the program is exiting)`);
      }
    }
  }
}
