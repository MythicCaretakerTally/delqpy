// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { ERROR_DEDUPE_WINDOW_MS, ERROR_PREFIX, SLACK_ERROR_URL_ENV } from "../config.ts";
import { createPusher } from "./slack.ts";

const push = createPusher({ urlEnv: SLACK_ERROR_URL_ENV, prefix: ERROR_PREFIX, dedupeWindowMs: ERROR_DEDUPE_WINDOW_MS });

export function pushError(message: string): void {
  push(message);
}

export function describeError(error: unknown): string {
  return error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);
}
