// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { ERROR_DEDUPE_WINDOW_MS, ERROR_PREFIX, SLACK_ERROR_URL_ENV } from "../config.ts";
import { createPusher } from "./slack.ts";

// The only console output for an error in the program: pushError itself could not reach Slack.
const push = createPusher({
  urlEnv: SLACK_ERROR_URL_ENV,
  prefix: ERROR_PREFIX,
  dedupeWindowMs: ERROR_DEDUPE_WINDOW_MS,
  onFailure: (message, reason) => console.log(`${ERROR_PREFIX}${message}\n(not sent to Slack: ${reason})`),
});

export function pushError(message: string): void {
  push(message);
}
