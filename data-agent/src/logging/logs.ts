// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { LOG_PREFIX, SLACK_LOG_URL_ENV } from "../config.ts";
import { pushError } from "./errors.ts";
import { createPusher } from "./slack.ts";

const push = createPusher({
  urlEnv: SLACK_LOG_URL_ENV,
  prefix: LOG_PREFIX,
  onFailure: (message, reason) => pushError(`pushLog could not send to Slack: ${reason} | Message: ${message}`),
});

export function pushLog(message: string): void {
  push(message);
}
