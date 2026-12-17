// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { ENV_FILE, SLACK_REQUEST_TIMEOUT_MS, SLACK_RETRY_WAITS_MS } from "../config.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface PusherOptions {
  /** Name of the variable holding the webhook URL. The process environment is checked first, then .env. */
  urlEnv: string;
  /** Put in front of every message, in Slack and on the console. */
  prefix: string;
  /** The same message again within this long is counted and reported once. Leave out to send every message. */
  dedupeWindowMs?: number;
}

/** What flushSlack needs to know about each channel. */
interface Channel {
  prefix: string;
  /** Sends in progress, with the message each one carries. */
  pending: Map<Promise<void>, string>;
  /** Reports the repeats held back by de-duplication. */
  releaseHeld: () => void;
}

const channels: Channel[] = [];

/** Slack reads &, < and > as markup, and tokens like <!channel> would ping people. */
const escapeSlack = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * Makes one fire-and-forget channel to a Slack webhook. The function it returns never waits and never throws, and any number of
 * calls can be in flight together. Each message gets up to 5 attempts with growing waits, then goes to the console.
 * Messages are sent whole: there is no length limit here, and Slack truncates anything over 40,000 characters itself.
 */
export function createPusher({ urlEnv, prefix, dedupeWindowMs }: PusherOptions): (message: string) => void {
  const pending = new Map<Promise<void>, string>();
  /** Messages seen in the last few minutes, with how many repeats were held back. */
  const recent = new Map<string, { repeats: number; timer: NodeJS.Timeout }>();

  /** Read on every send so an edit to .env applies without a restart. The process environment wins, which tests use. */
  function webhookUrl(): string | undefined {
    const fromEnv = process.env[urlEnv]?.trim();
    if (fromEnv) return fromEnv;
    try {
      return parseEnv(readFileSync(ENV_FILE, "utf8"))[urlEnv]?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** One send: up to 5 attempts with growing waits, then the console. Never throws and never prints the webhook URL. */
  async function deliver(message: string): Promise<void> {
    const url = webhookUrl();
    if (!url) {
      console.log(`${prefix}${message}\n(not sent to Slack: ${urlEnv} is not set)`);
      return;
    }
    const body = JSON.stringify({ text: escapeSlack(`${prefix}${message}`) });
    const attempts = SLACK_RETRY_WAITS_MS.length + 1;
    let reason = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let wait = SLACK_RETRY_WAITS_MS[attempt - 1] ?? 0;
      try {
        const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(SLACK_REQUEST_TIMEOUT_MS) });
        const { ok, status } = response;
        const retryAfter = Number(response.headers.get("retry-after"));
        await response.body?.cancel().catch(() => {});
        if (ok) return;
        reason = `HTTP ${status}`;
        if (status === 429 && retryAfter > 0) wait = Math.max(wait, Math.min(retryAfter * 1000, 120_000));
      } catch (err) {
        reason = err instanceof Error ? err.name : "error";
      }
      if (attempt < attempts) await sleep(wait);
    }
    console.log(`${prefix}${message}\n(not sent to Slack after ${attempts} attempts, last failure: ${reason})`);
  }

  function send(message: string): void {
    const job: Promise<void> = deliver(message).catch(() => {}).finally(() => pending.delete(job));
    pending.set(job, message);
  }

  function closeWindow(message: string): void {
    const seen = recent.get(message);
    recent.delete(message);
    if (seen && seen.repeats > 0) send(`${message}\n(repeated ${seen.repeats} more times in the last ${(dedupeWindowMs ?? 0) / 60000} minutes)`);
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
      console.log(`${prefix}${message}`);
    }
  };
}

/**
 * For shutdown and short-lived commands: reports held-back repeats, then waits for every send in progress on every channel.
 * Sends still unfinished at the timeout go to the console.
 */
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
      for (const message of pending.values()) console.log(`${prefix}${message}\n(not sent to Slack: the program is exiting)`);
    }
  }
}
