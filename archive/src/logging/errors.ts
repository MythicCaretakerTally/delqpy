// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { ERROR_DEDUPE_WINDOW_MS, ERROR_PREFIX, SLACK_ERROR_URL_ENV } from "../config.ts";
import { createPusher } from "./slack.ts";

const push = createPusher({ urlEnv: SLACK_ERROR_URL_ENV, prefix: ERROR_PREFIX, dedupeWindowMs: ERROR_DEDUPE_WINDOW_MS });

/**
 * Every error in the program goes through here. Returns at once: the caller never waits, and any number of calls can be in
 * flight together. The message goes to the error channel in Slack with up to 5 attempts, and to the console if they all fail.
 * The same message again within a few minutes is counted and reported once when the window closes. Never throws.
 */
export function pushError(message: string): void {
  push(message);
}
