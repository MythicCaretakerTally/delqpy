// free signals: https://194-242-56-10.sslip.io/m/gh
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { ENV_FILE } from "../config.ts";

export type UploadResult = { ok: true } | { ok: false; error: string };

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

export function loadEnv(): (name: string) => string | undefined {
  let fromFile: Record<string, string | undefined> = {};
  try {
    fromFile = parseEnv(readFileSync(ENV_FILE, "utf8"));
  } catch {
    fromFile = {};
  }
  return (name) => (process.env[name] ?? fromFile[name])?.trim() || undefined;
}
