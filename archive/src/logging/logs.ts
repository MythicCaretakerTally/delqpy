// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { LOG_PREFIX, SLACK_LOG_URL_ENV } from "../config.ts";
import { createPusher } from "./slack.ts";

const push = createPusher({ urlEnv: SLACK_LOG_URL_ENV, prefix: LOG_PREFIX });

/**
 * Every log message in the program goes through here, the same way pushError works but to the log channel in Slack.
 * Returns at once: the caller never waits, and any number of calls can be in flight together. Up to 5 attempts, then the console.
 * Every message is sent, even a repeat, and no order is promised. Never throws.
 */
export function pushLog(message: string): void {
  push(message);
}
