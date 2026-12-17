// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { runSession } from "../src/opencode.ts";
import type { OpencodeServer, SessionInput, SessionTimers } from "../src/opencode.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

interface Fake {
  prompts: string[];
  aborts: number;
  busy: boolean;
  onPrompt: (text: string, count: number) => void;
  messages: unknown[];
  unauthorized: number;
}

const fake: Fake = { prompts: [], aborts: 0, busy: false, onPrompt: () => undefined, messages: [], unauthorized: 0 };
const AUTH = "Basic dGVzdDp0ZXN0";
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    if (req.headers.authorization !== AUTH) {
      fake.unauthorized++;
      res.writeHead(401);
      return res.end();
    }
    const url = req.url ?? "";
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && url === "/session") return json(200, { id: "ses_fake" });
    if (req.method === "POST" && url === "/session/ses_fake/prompt_async") {
      const text = (JSON.parse(raw) as { parts: { text: string }[] }).parts[0]!.text;
      fake.prompts.push(text);
      fake.onPrompt(text, fake.prompts.length);
      res.writeHead(204);
      return res.end();
    }
    if (req.method === "GET" && url === "/session/status") return json(200, fake.busy ? { ses_fake: { type: "busy" } } : {});
    if (req.method === "GET" && url === "/session/ses_fake/message") return json(200, fake.messages);
    if (req.method === "POST" && url === "/session/ses_fake/abort") {
      fake.aborts++;
      fake.busy = false;
      return json(200, true);
    }
    json(404, {});
  });
});

let sink: Sink;
let handle: OpencodeServer;
before(async () => {
  sink = await startSink();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  handle = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, authorization: AUTH, stop: async () => undefined };
});
after(async () => {
  server.close();
  await sink.close();
});

const input: SessionInput = { title: "t", agent: "a", model: { providerID: "p", modelID: "m" }, variant: "high", kickoff: "KICKOFF", wrapUp: "WRAP-UP: you have 8 minutes" };
const timers = (over: Partial<SessionTimers> = {}): SessionTimers => ({ wrapUpAfterMs: 400, abortAfterMs: 1_500, pollMs: 25, startTimeoutMs: 600, settleMs: 300, ...over });
const reset = (onPrompt: Fake["onPrompt"]) => {
  Object.assign(fake, { prompts: [], aborts: 0, busy: false, onPrompt, messages: [], unauthorized: 0 });
};

test("a run that finishes by itself: kickoff sent once, no wrap-up, no abort", async () => {
  reset((text, count) => {
    if (count === 1) {
      fake.busy = true;
      setTimeout(() => (fake.busy = false), 150);
    }
  });
  const outcome = await runSession(handle, input, new AbortController().signal, timers());
  assert.deepEqual(outcome, { sessionId: "ses_fake", how: "finished", wrapUpSent: false, error: undefined });
  assert.deepEqual(fake.prompts, ["KICKOFF"]);
  assert.equal(fake.aborts, 0);
  assert.equal(fake.unauthorized, 0);
});

test("a run still busy at the wrap-up time gets exactly one wrap-up message, then finishes", async () => {
  reset((text, count) => {
    if (count === 1) fake.busy = true;
    if (text.startsWith("WRAP-UP")) setTimeout(() => (fake.busy = false), 100);
  });
  const outcome = await runSession(handle, input, new AbortController().signal, timers());
  assert.equal(outcome.how, "finished");
  assert.equal(outcome.wrapUpSent, true);
  assert.deepEqual(fake.prompts, ["KICKOFF", "WRAP-UP: you have 8 minutes"]);
  assert.equal(fake.aborts, 0);
});

test("a run that ignores the wrap-up is aborted at the abort time", async () => {
  reset((text, count) => {
    if (count === 1) fake.busy = true;
  });
  const started = Date.now();
  const outcome = await runSession(handle, input, new AbortController().signal, timers());
  assert.equal(outcome.how, "aborted");
  assert.equal(outcome.wrapUpSent, true);
  assert.equal(fake.aborts, 1);
  assert.equal(fake.prompts.length, 2);
  assert.ok(Date.now() - started >= 1_500);
});

test("a shutdown signal aborts the session at once and reports it as interrupted", async () => {
  reset((text, count) => {
    if (count === 1) fake.busy = true;
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const outcome = await runSession(handle, input, controller.signal, timers());
  assert.equal(outcome.how, "interrupted");
  assert.equal(outcome.wrapUpSent, false);
  assert.equal(fake.aborts, 1);
});

test("a session that never becomes busy is an error", async () => {
  reset(() => undefined);
  await assert.rejects(runSession(handle, input, new AbortController().signal, timers()), /the session never started/);
});

test("an assistant error left in the session is returned with the outcome", async () => {
  reset((text, count) => {
    if (count === 1) {
      fake.busy = true;
      fake.messages = [{ info: { role: "assistant", error: { name: "ProviderAuthError", data: { message: "bad key" } } } }];
      setTimeout(() => (fake.busy = false), 100);
    }
  });
  const outcome = await runSession(handle, input, new AbortController().signal, timers());
  assert.equal(outcome.error, "ProviderAuthError: bad key");
});

test("a wrong password is refused by the server and surfaces as an error", async () => {
  reset(() => undefined);
  await assert.rejects(runSession({ ...handle, authorization: "Basic nope" }, input, new AbortController().signal, timers()), /HTTP 401/);
});
