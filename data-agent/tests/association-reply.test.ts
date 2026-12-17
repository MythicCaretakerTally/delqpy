import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseReply, readExport } from "../src/association/reply.ts";
import type { ParsedReply } from "../src/association/reply.ts";

type Loose = any;

const IDS = new Set(["e1", "e2", "e3", "e4", "e5", "e6", "e7"]);
const SYMBOLS = ["DJT", "MU", "RIOT"];
const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
const ok = (parsed: ParsedReply) => {
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.reason);
  return parsed as Extract<ParsedReply, { ok: true }>;
};

// ---- the exported session

test("the real exported session gives its reply text, tokens, cost, thinking level and model", () => {
  const read = readExport(readFileSync(new URL("./fixtures/association-export.json", import.meta.url), "utf8"));
  assert.equal(read.text, '{"ELF":[],"APP":[],"IREN":[],"PLCE":[],"ARM":[]}');
  assert.equal(read.tokens.output, 2393);
  assert.equal(read.tokens.cacheWrite, 9130);
  assert.equal(read.tokens.input, 4);
  assert.ok(Math.abs(read.costUsd - 0.00233815) < 1e-9);
  assert.equal(read.variant, "xhigh");
  assert.equal(read.modelId, "claude-haiku-5-5");
});

test("the reply is the last assistant message that has text; cost and tokens add up over the assistant messages", () => {
  const exported = {
    messages: [
      { info: { role: "user" }, parts: [{ type: "text", text: "first message" }] },
      { info: { role: "assistant", cost: 0.001, tokens: { input: 1, output: 10, reasoning: 0, cache: { read: 5, write: 6 } } }, parts: [{ type: "text", text: "an early try" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "Reply now with the JSON object only." }] },
      { info: { role: "assistant", cost: 0.002, tokens: { input: 2, output: 20, reasoning: 3, cache: { read: 7, write: 8 } } }, parts: [{ type: "reasoning", text: "thinking" }, { type: "text", text: '{"A":' }, { type: "text", text: "[]}" }] },
      { info: { role: "assistant", cost: 0.003 }, parts: [{ type: "step-start" }] },
    ],
  };
  const read = readExport(JSON.stringify(exported));
  assert.equal(read.text, '{"A":[]}');
  assert.deepEqual(read.tokens, { input: 3, output: 30, reasoning: 3, cacheRead: 12, cacheWrite: 14 });
  assert.ok(Math.abs(read.costUsd - 0.006) < 1e-9);
});

test("an unreadable, empty or message-less export has no text and zero usage", () => {
  for (const text of [undefined, "", "not json", "{}", '{"messages":"x"}', '{"messages":[{"info":{"role":"assistant"},"parts":[]}]}']) {
    const read = readExport(text);
    assert.equal(read.text, undefined, String(text));
    assert.equal(read.costUsd, 0);
    assert.deepEqual(read.tokens, { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
  }
});

// ---- the reply

test("a valid reply gives every stock its links in the agent's order, and [] is a valid answer", () => {
  const reply = JSON.stringify({
    DJT: [{ event: "e2", why: "Its catalyst is the election result." }, { event: "e1", why: "A second link." }],
    MU: [],
    RIOT: [{ event: "e3", why: "Same story." }],
  });
  const parsed = ok(parseReply(reply, SYMBOLS, IDS));
  assert.deepEqual([...parsed.answers.keys()], SYMBOLS);
  assert.deepEqual(parsed.answers.get("DJT")?.links, [{ event: "e2", why: "Its catalyst is the election result." }, { event: "e1", why: "A second link." }]);
  assert.deepEqual(parsed.answers.get("MU"), { links: [], rejected: [] });
  assert.equal(parsed.failed.size, 0);
  assert.deepEqual(parsed.ignoredKeys, []);
});

test("surrounding whitespace is fine, but a code fence, prose around the JSON, an array, a number or nothing is not a reply", () => {
  const body = '{"DJT":[],"MU":[],"RIOT":[]}';
  ok(parseReply(`\n  ${body}\n`, SYMBOLS, IDS));
  for (const text of ["```json\n" + body + "\n```", "Here is the answer: " + body, body + "\nDone.", "[]", "42", '"text"', "null", "", "   ", undefined]) {
    const parsed = parseReply(text, SYMBOLS, IDS);
    assert.equal(parsed.ok, false, String(text));
  }
  const reason = (text: string | undefined) => (parseReply(text, SYMBOLS, IDS) as Loose).reason as string;
  assert.match(reason(undefined), /no reply/);
  assert.match(reason("```json\n{}\n```"), /not valid JSON/);
  assert.match(reason("[]"), /not an object/);
});

test("a stock whose key is missing or whose value is not an array fails alone; the others are still usable", () => {
  const parsed = ok(parseReply(JSON.stringify({ DJT: [{ event: "e1", why: "ok" }], MU: "none" }), SYMBOLS, IDS));
  assert.deepEqual([...parsed.answers.keys()], ["DJT"]);
  assert.deepEqual([...parsed.failed], [["MU", "its value is not an array"], ["RIOT", "the reply has no key for it"]]);
});

test("an item is dropped (and named) when its event is unknown, repeated, has no usable why, or is not an object; the good ones stay", () => {
  const reply = JSON.stringify({
    DJT: [
      { event: "e1", why: "fine" },
      { event: "nope", why: "unknown id" },
      { event: "e1", why: "same event again" },
      { event: "e2", why: "   " },
      { event: "e3" },
      "e4",
      { event: 5, why: "number id" },
      { event: "e5", why: "kept", extra: "ignored" },
    ],
    MU: [],
    RIOT: [],
  });
  const answer = ok(parseReply(reply, SYMBOLS, IDS)).answers.get("DJT")!;
  assert.deepEqual(answer.links, [{ event: "e1", why: "fine" }, { event: "e5", why: "kept" }]);
  assert.equal(answer.rejected.length, 6);
  assert.ok(answer.rejected.some((line) => line.includes('unknown event id "nope"')));
  assert.ok(answer.rejected.some((line) => line === "e1 appears twice"));
  assert.ok(answer.rejected.some((line) => line === "e2 has an empty why"));
});

test("a why of exactly 25 words is accepted and 26 is dropped; at most 5 events are kept per stock", () => {
  const parsed = ok(
    parseReply(
      JSON.stringify({
        DJT: [{ event: "e1", why: words(25) }, { event: "e2", why: words(26) }],
        MU: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"].map((event) => ({ event, why: "link" })),
        RIOT: [],
      }),
      SYMBOLS,
      IDS,
    ),
  );
  assert.deepEqual(parsed.answers.get("DJT")?.links.map((l) => l.event), ["e1"]);
  assert.match(parsed.answers.get("DJT")!.rejected[0]!, /e2 has a why of 26 words \(the limit is 25\)/);
  assert.deepEqual(parsed.answers.get("MU")?.links.map((l) => l.event), ["e1", "e2", "e3", "e4", "e5"]);
  assert.deepEqual(parsed.answers.get("MU")?.rejected, ["e6 is over the cap of 5 events", "e7 is over the cap of 5 events"]);
  const small = ok(parseReply(JSON.stringify({ DJT: [{ event: "e1", why: "a b c" }, { event: "e2", why: "a b c d" }], MU: [], RIOT: [] }), SYMBOLS, IDS, { perStockMax: 1, whyMaxWords: 3 }));
  assert.deepEqual(small.answers.get("DJT")?.links.map((l) => l.event), ["e1"]);
});

test("keys that are not in the batch are ignored and reported", () => {
  const parsed = ok(parseReply(JSON.stringify({ DJT: [], MU: [], RIOT: [], TSLA: [{ event: "e1", why: "x" }] }), SYMBOLS, IDS));
  assert.deepEqual(parsed.ignoredKeys, ["TSLA"]);
  assert.equal(parsed.answers.has("TSLA"), false);
});

test("a ticker with a dot, and tickers named like object properties, are read like any other key", () => {
  const symbols = ["BRK.B", "constructor", "toString"];
  const parsed = ok(parseReply(JSON.stringify({ "BRK.B": [{ event: "e1", why: "x" }], constructor: [], toString: [] }), symbols, IDS));
  assert.deepEqual(parsed.answers.get("BRK.B")?.links, [{ event: "e1", why: "x" }]);
  const missing = ok(parseReply("{}", symbols, IDS));
  assert.deepEqual([...missing.failed.keys()], symbols, "an inherited property is not an answer");
});
