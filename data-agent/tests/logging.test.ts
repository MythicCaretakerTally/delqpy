import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { ENV_FILE } from "../src/config.ts";
import { pushError } from "../src/logging/errors.ts";
import { pushLog } from "../src/logging/logs.ts";
import { createPusher, flushSlack } from "../src/logging/slack.ts";

type Reply = { status: number; headers?: Record<string, string>; delayMs?: number; hang?: boolean };

const requests: { path: string; text: string; at: number }[] = [];
let script: Reply[] = [];
const consoleLines: string[] = [];
const realLog = console.log;
let errorUrl = "";
let logUrl = "";
let port = 0;

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    requests.push({ path: req.url ?? "", text: (JSON.parse(raw) as { text: string }).text, at: Date.now() });
    const reply = script.shift() ?? { status: 200 };
    if (reply.hang) return;
    setTimeout(() => {
      res.writeHead(reply.status, reply.headers);
      res.end("ok");
    }, reply.delayMs ?? 0);
  });
});

before(async () => {
  assert.equal(ENV_FILE, "/dev/null", "refusing to run against a real .env");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  errorUrl = `http://127.0.0.1:${port}/error-secret-path`;
  logUrl = `http://127.0.0.1:${port}/log-secret-path`;
});
after(() => server.close());

beforeEach(() => {
  requests.length = 0;
  script = [];
  consoleLines.length = 0;
  process.env.SLACK_SERVER_MESSENGER_URL = errorUrl;
  process.env.SLACK_DATA_AGENT_MESSENGER_URL = logUrl;
  console.log = (...args: unknown[]) => void consoleLines.push(args.join(" "));
});
afterEach(() => {
  console.log = realLog;
});

const fastWaits = [10, 10, 10, 10];

test("pushError sends one message with the prefix, to the error webhook", async () => {
  pushError("something broke");
  await flushSlack();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.path, "/error-secret-path");
  assert.equal(requests[0]!.text, "[ DATA-AGENT-ERROR ] : something broke");
  assert.deepEqual(consoleLines, []);
});

test("pushLog sends the message as is, to the log webhook", async () => {
  pushLog("run finished");
  await flushSlack();
  assert.equal(requests[0]!.path, "/log-secret-path");
  assert.equal(requests[0]!.text, "run finished");
});

test("&, < and > are escaped so <!channel> cannot ping", async () => {
  pushError("a < b & c > d <!channel>");
  await flushSlack();
  assert.equal(requests[0]!.text, "[ DATA-AGENT-ERROR ] : a &lt; b &amp; c &gt; d &lt;!channel&gt;");
});

test("empty and whitespace messages become (empty message)", async () => {
  pushError("   ");
  await flushSlack();
  assert.equal(requests[0]!.text, "[ DATA-AGENT-ERROR ] : (empty message)");
});

test("never throws and never waits, even for non-string input", async () => {
  const start = Date.now();
  assert.doesNotThrow(() => {
    pushError(undefined as unknown as string);
    pushError({} as unknown as string);
    pushError(null as unknown as string);
  });
  assert.ok(Date.now() - start < 50);
  await flushSlack();
});

test("pushError: the same message 3 times is sent once, then one summary on flush", async () => {
  pushError("dup");
  pushError("dup");
  pushError("dup");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(requests.length, 1);
  await flushSlack();
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.text, "[ DATA-AGENT-ERROR ] : dup\n(repeated 2 more times in the last 5 minutes)");
});

test("pushLog is never de-duplicated", async () => {
  pushLog("same");
  pushLog("same");
  await flushSlack();
  assert.equal(requests.length, 2);
});

test("a 500 then a 200: two requests, nothing reported", async () => {
  const failures: string[] = [];
  const push = createPusher({ urlEnv: "SLACK_SERVER_MESSENGER_URL", prefix: "", retryWaitsMs: fastWaits, onFailure: (_m, reason) => void failures.push(reason) });
  script = [{ status: 500 }, { status: 200 }];
  push("retry me");
  await flushSlack();
  assert.equal(requests.length, 2);
  assert.deepEqual(failures, []);
});

test("all attempts fail: 5 requests, then onFailure with the last reason", async () => {
  const failures: string[] = [];
  const push = createPusher({ urlEnv: "SLACK_SERVER_MESSENGER_URL", prefix: "", retryWaitsMs: fastWaits, onFailure: (message, reason) => void failures.push(`${message} | ${reason}`) });
  script = Array.from({ length: 5 }, () => ({ status: 500 }));
  push("doomed");
  await flushSlack();
  assert.equal(requests.length, 5);
  assert.deepEqual(failures, ["doomed | 5 attempts failed, last failure: HTTP 500"]);
});

test("429 with Retry-After waits at least that long", async () => {
  const push = createPusher({ urlEnv: "SLACK_SERVER_MESSENGER_URL", prefix: "", retryWaitsMs: fastWaits, onFailure: () => undefined });
  script = [{ status: 429, headers: { "retry-after": "1" } }, { status: 200 }];
  push("slow down");
  await flushSlack();
  assert.equal(requests.length, 2);
  assert.ok(requests[1]!.at - requests[0]!.at >= 950);
});

test("a request that never answers times out and is retried", async () => {
  const failures: string[] = [];
  const push = createPusher({ urlEnv: "SLACK_SERVER_MESSENGER_URL", prefix: "", retryWaitsMs: [10], timeoutMs: 100, onFailure: (_m, reason) => void failures.push(reason) });
  script = [{ status: 200, hang: true }, { status: 200, hang: true }];
  push("hang");
  await flushSlack(5_000);
  assert.equal(requests.length, 2);
  assert.match(failures[0]!, /2 attempts failed, last failure: TimeoutError/);
});

test("pushError with no webhook: one console line naming the variable, no request", async () => {
  delete process.env.SLACK_SERVER_MESSENGER_URL;
  pushError("nowhere to go");
  await flushSlack();
  assert.equal(requests.length, 0);
  assert.deepEqual(consoleLines, ["[ DATA-AGENT-ERROR ] : nowhere to go\n(not sent to Slack: SLACK_SERVER_MESSENGER_URL is not set)"]);
});

test("pushLog failing is reported through pushError, and only pushError reaches the console", async () => {
  delete process.env.SLACK_DATA_AGENT_MESSENGER_URL;
  pushLog("lost log");
  await flushSlack();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.path, "/error-secret-path");
  assert.equal(requests[0]!.text, "[ DATA-AGENT-ERROR ] : pushLog could not send to Slack: SLACK_DATA_AGENT_MESSENGER_URL is not set | Message: lost log");
  assert.deepEqual(consoleLines, []);
});

test("pushLog failing while pushError is also down ends in one console line", async () => {
  delete process.env.SLACK_DATA_AGENT_MESSENGER_URL;
  delete process.env.SLACK_SERVER_MESSENGER_URL;
  pushLog("double failure");
  await flushSlack();
  assert.equal(consoleLines.length, 1);
  assert.match(consoleLines[0]!, /pushLog could not send to Slack: SLACK_DATA_AGENT_MESSENGER_URL is not set \| Message: double failure/);
});

test("flushSlack gives up after its timeout and reports what was still unsent", async () => {
  const failures: string[] = [];
  const push = createPusher({ urlEnv: "SLACK_SERVER_MESSENGER_URL", prefix: "", retryWaitsMs: fastWaits, onFailure: (message, reason) => void failures.push(`${message} | ${reason}`) });
  script = [{ status: 200, delayMs: 1_500 }];
  push("still sending");
  await flushSlack(100);
  assert.deepEqual(failures, ["still sending | the program is exiting"]);
  await new Promise((resolve) => setTimeout(resolve, 1_600));
});

test("the webhook URL never appears in any console output", async () => {
  delete process.env.SLACK_SERVER_MESSENGER_URL;
  pushError("check secrets");
  await flushSlack();
  assert.ok(consoleLines.length > 0);
  assert.ok(!consoleLines.join("\n").includes("secret-path") && !consoleLines.join("\n").includes(String(port)));
});
