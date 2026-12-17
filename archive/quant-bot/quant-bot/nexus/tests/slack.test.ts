// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it, mock } from "node:test";
import { createPusher, flushSlack } from "../src/logging/slack.ts";

const PREFIX = "P: ";
const SECRET_PATH = "T0KEN-SECRET-PART";
const dir = mkdtempSync(path.join(tmpdir(), "nexus-slack-test-"));
const hooks: { close(): Promise<void> }[] = [];
after(async () => {
  for (const hook of hooks) await hook.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Hook {
  url: string;
  requests: { body: string; headers: IncomingMessage["headers"]; at: number }[];
  close(): Promise<void>;
}

type Responder = (index: number, request: IncomingMessage, response: ServerResponse) => void;

async function startHook(respond: Responder = (_i, _req, res) => res.end("ok")): Promise<Hook> {
  const requests: Hook["requests"] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({ body: Buffer.concat(chunks).toString("utf8"), headers: request.headers, at: Date.now() });
      respond(requests.length - 1, request, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const hook: Hook = {
    url: `http://127.0.0.1:${port}/services/${SECRET_PATH}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  hooks.push(hook);
  return hook;
}

let counter = 0;
function envFor(name: string, url?: string): string {
  const file = path.join(dir, `env-${++counter}`);
  writeFileSync(file, url === undefined ? "UNRELATED=1\n" : `${name}=${url}\n`);
  return file;
}

function captureConsole() {
  const lines: string[] = [];
  const spy = mock.method(console, "log", (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  return { lines, restore: () => spy.mock.restore() };
}

const fast = { retryWaitsMs: [5, 5, 5, 5], requestTimeoutMs: 500 };
const sentText = (hook: Hook, index = 0): string => (JSON.parse(hook.requests[index]!.body) as { text: string }).text;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("pusher: sending", () => {
  it("returns before any network call completes and never throws, even for odd input", async () => {
    const hook = await startHook((_i, _req, res) => void setTimeout(() => res.end("ok"), 150));
    const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: envFor("HOOK", hook.url), ...fast });

    const started = performance.now();
    const result = push("hello");
    const elapsed = performance.now() - started;
    assert.equal(result, undefined);
    assert.ok(elapsed < 50, `push took ${elapsed} ms`);
    assert.equal(hook.requests.length, 0);

    const odd = [undefined, null, 42, {}, [], Symbol("s"), Object.create(null), { toString: () => { throw new Error("nope"); } }];
    for (const value of odd) assert.doesNotThrow(() => push(value as never));

    await flushSlack();
    await hook.close();
  });

  it("sends a JSON { text } with the prefix, trims the message, and escapes & < >", async () => {
    const hook = await startHook();
    const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: envFor("HOOK", hook.url), ...fast });

    push("  a & b <c> <!channel>  \n");
    await flushSlack();

    assert.equal(hook.requests.length, 1);
    assert.equal(hook.requests[0]!.headers["content-type"], "application/json");
    assert.equal(sentText(hook), "P: a &amp; b &lt;c&gt; &lt;!channel&gt;");
    await hook.close();
  });

  it("an empty or blank message becomes (empty message)", async () => {
    const hook = await startHook();
    const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: envFor("HOOK", hook.url), ...fast });

    push("");
    push("   \n\t ");
    await flushSlack();

    assert.deepEqual(hook.requests.map((_, i) => sentText(hook, i)), ["P: (empty message)", "P: (empty message)"]);
    await hook.close();
  });

  it("a 500 then a 200 sends two requests and prints nothing", async () => {
    const hook = await startHook((i, _req, res) => {
      res.statusCode = i === 0 ? 500 : 200;
      res.end();
    });
    const capture = captureConsole();
    try {
      const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: envFor("HOOK", hook.url), ...fast });
      push("flaky");
      await flushSlack();
      assert.equal(hook.requests.length, 2);
      assert.deepEqual(capture.lines, []);
    } finally {
      capture.restore();
      await hook.close();
    }
  });

  it("when every attempt fails it makes 5 requests and prints one console line naming the last failure", async () => {
    const hook = await startHook((_i, _req, res) => {
      res.statusCode = 500;
      res.end();
    });
    const capture = captureConsole();
    try {
      const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: envFor("HOOK", hook.url), ...fast });
      push("doomed");
      await flushSlack();
      assert.equal(hook.requests.length, 5);
      assert.equal(capture.lines.length, 1);
      assert.match(capture.lines[0]!, /^P: doomed\n\(not sent to Slack after 5 attempts, last failure: HTTP 500\)$/);
    } finally {
      capture.restore();
      await hook.close();
    }
  });

  it("names a timeout (not its message) as the last failure", async () => {
    const hook = await startHook(() => undefined);
    const capture = captureConsole();
    try {
      const push = createPusher({
        urlEnv: "HOOK",
        prefix: PREFIX,
        envFile: envFor("HOOK", hook.url),
        retryWaitsMs: [1],
        requestTimeoutMs: 40,
      });
      push("slow");
      await flushSlack();
      assert.equal(hook.requests.length, 2);
      assert.match(capture.lines[0]!, /last failure: TimeoutError\)$/);
    } finally {
      capture.restore();
      await hook.close();
    }
  });

  it("honours Retry-After on a 429: the retry waits at least that long", async () => {
    const hook = await startHook((i, _req, res) => {
      if (i === 0) {
        res.statusCode = 429;
        res.setHeader("Retry-After", "1");
      }
      res.end();
    });
    const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: envFor("HOOK", hook.url), ...fast });
    push("rate limited");
    await flushSlack();
    assert.equal(hook.requests.length, 2);
    assert.ok(hook.requests[1]!.at - hook.requests[0]!.at >= 900, "the retry came too soon");
    await hook.close();
  });

  it("with no URL set it prints one console line naming the variable and sends nothing", async () => {
    const capture = captureConsole();
    try {
      const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: envFor("HOOK"), ...fast });
      push("nowhere to go");
      await flushSlack();
      assert.deepEqual(capture.lines, ["P: nowhere to go\n(not sent to Slack: HOOK is not set)"]);
    } finally {
      capture.restore();
    }
  });

  it("re-reads the env file on every send, so an edit applies without a restart", async () => {
    const first = await startHook();
    const second = await startHook();
    const file = envFor("HOOK", first.url);
    const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: file, ...fast });

    push("one");
    await flushSlack();
    writeFileSync(file, `HOOK=${second.url}\n`);
    push("two");
    await flushSlack();

    assert.equal(first.requests.length, 1);
    assert.equal(second.requests.length, 1);
    await first.close();
    await second.close();
  });

  it("never prints the webhook URL, whatever goes wrong", async () => {
    const failing = await startHook((_i, _req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const dead = await startHook();
    const deadUrl = dead.url;
    await dead.close();
    const capture = captureConsole();
    try {
      for (const url of [failing.url, deadUrl]) {
        const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: envFor("HOOK", url), retryWaitsMs: [1, 1], requestTimeoutMs: 100 });
        push("trouble");
        await flushSlack();
      }
      assert.ok(capture.lines.length >= 2);
      for (const line of capture.lines) {
        assert.ok(!line.includes(SECRET_PATH), `a console line leaked the webhook URL: ${line}`);
        assert.ok(!line.includes("127.0.0.1"), `a console line leaked the webhook host: ${line}`);
      }
    } finally {
      capture.restore();
      await failing.close();
    }
  });

  it("sends concurrently: a slow send does not hold up another", async () => {
    const hook = await startHook((i, _req, res) => {
      setTimeout(() => res.end(), i === 0 ? 300 : 0);
    });
    const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: envFor("HOOK", hook.url), ...fast });
    push("slow one");
    await wait(30);
    push("quick one");
    await wait(60);
    assert.equal(hook.requests.length, 2);
    await flushSlack();
    await hook.close();
  });
});

describe("pusher: de-duplication", () => {
  it("sends the first message now and a repeat summary when the window closes, then starts a fresh window", async () => {
    const hook = await startHook();
    const push = createPusher({
      urlEnv: "HOOK",
      prefix: PREFIX,
      dedupeWindowMs: 120,
      envFile: envFor("HOOK", hook.url),
      ...fast,
    });

    push("same");
    push("same");
    push("same");
    await wait(60);
    assert.equal(hook.requests.length, 1);
    assert.equal(sentText(hook, 0), "P: same");

    await wait(200);
    assert.equal(hook.requests.length, 2);
    assert.match(sentText(hook, 1), /^P: same\n\(repeated 2 more times in the last [\d.e-]+ minutes\)$/);

    push("same");
    await wait(60);
    assert.equal(hook.requests.length, 3);
    assert.equal(sentText(hook, 2), "P: same");
    await flushSlack();
    await hook.close();
  });

  it("a window with no repeats sends no summary", async () => {
    const hook = await startHook();
    const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, dedupeWindowMs: 60, envFile: envFor("HOOK", hook.url), ...fast });
    push("once");
    await wait(200);
    assert.equal(hook.requests.length, 1);
    await hook.close();
  });

  it("messages that differ at all are never merged", async () => {
    const hook = await startHook();
    const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, dedupeWindowMs: 5_000, envFile: envFor("HOOK", hook.url), ...fast });
    push("failed at 10:00:01");
    push("failed at 10:00:02");
    await flushSlack();
    assert.equal(hook.requests.length, 2);
    await hook.close();
  });

  it("without a window every message is sent, even exact repeats", async () => {
    const hook = await startHook();
    const push = createPusher({ urlEnv: "HOOK", prefix: PREFIX, envFile: envFor("HOOK", hook.url), ...fast });
    push("again");
    push("again");
    push("again");
    await flushSlack();
    assert.equal(hook.requests.length, 3);
    await hook.close();
  });
});

describe("flushSlack", () => {
  it("sends held repeat summaries at once and waits for sends in progress", async () => {
    const hook = await startHook((_i, _req, res) => void setTimeout(() => res.end(), 50));
    const push = createPusher({
      urlEnv: "HOOK",
      prefix: PREFIX,
      dedupeWindowMs: 60_000,
      envFile: envFor("HOOK", hook.url),
      ...fast,
    });
    push("held");
    push("held");
    push("held");

    const started = Date.now();
    await flushSlack();
    assert.ok(Date.now() - started < 5_000, "flush waited for the whole window");
    assert.equal(hook.requests.length, 2);
    assert.match(sentText(hook, 1), /\(repeated 2 more times/);
    await hook.close();
  });

  it("gives up after its timeout and prints what was still unsent, saying the program is exiting", async () => {
    const hook = await startHook(() => undefined);
    const capture = captureConsole();
    try {
      const push = createPusher({
        urlEnv: "HOOK",
        prefix: PREFIX,
        envFile: envFor("HOOK", hook.url),
        retryWaitsMs: [],
        requestTimeoutMs: 400,
      });
      push("stuck in flight");

      const started = Date.now();
      await flushSlack(60);
      const took = Date.now() - started;
      assert.ok(took >= 50 && took < 350, `flush took ${took} ms`);
      assert.ok(capture.lines.includes("P: stuck in flight\n(not sent to Slack: the program is exiting)"));

      await wait(500);
    } finally {
      capture.restore();
      await hook.close();
    }
  });

  it("returns at once when nothing is pending", async () => {
    const started = Date.now();
    await flushSlack(10_000);
    assert.ok(Date.now() - started < 1_000);
  });
});
