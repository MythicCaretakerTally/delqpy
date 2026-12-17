import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { ENV_FILE } from "../config.ts";

export type UploadResult = { ok: true } | { ok: false; error: string };

/** Waits, and wakes early if the signal aborts. */
export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

/** Reads .env now, so an edit applies without a restart. The process environment wins, which tests use. Gives each value trimmed, or undefined when it is missing or empty. */
export function loadEnv(): (name: string) => string | undefined {
  let fromFile: Record<string, string | undefined> = {};
  try {
    fromFile = parseEnv(readFileSync(ENV_FILE, "utf8"));
  } catch {
    // A missing .env only matters if the process environment lacks the values too.
  }
  return (name) => (process.env[name] ?? fromFile[name])?.trim() || undefined;
}
