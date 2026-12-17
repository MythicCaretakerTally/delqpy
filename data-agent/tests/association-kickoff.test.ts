// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { associationMessage, wrapUpMessage } from "../src/association/kickoff.ts";
import type { SlimEvent, StockRecord } from "../src/association/kickoff.ts";

// tests/fixtures/association-batch.json is the first message of the real test run on 2026-11-07 (batch 1: five stocks, 21 events), with the
// events and stocks it was built from. The message builder must reproduce it character for character: that is the format that was tested.
const batch = JSON.parse(readFileSync(new URL("./fixtures/association-batch.json", import.meta.url), "utf8")) as {
  worldRunId: string;
  worldAsOf: string;
  events: SlimEvent[];
  stocks: StockRecord[];
  message: string;
};

test("the message for the real test batch is exactly the message that was tested", () => {
  const time = /^Time now: (\S+) \((\w+)\)\.$/m.exec(batch.message);
  assert.ok(time, "the fixture starts with the time line");
  const message = associationMessage({
    now: new Date(time[1] as string),
    worldRunId: batch.worldRunId,
    worldAsOf: batch.worldAsOf,
    events: batch.events,
    stocks: batch.stocks,
    eventsPerStockMax: 5,
  });
  assert.equal(message, batch.message);
  assert.equal(batch.events.length, 21);
  assert.equal(batch.stocks.length, 5);
});

test("the message has the time and weekday, the batch line, one JSON object per line, and the closing line", () => {
  const events: SlimEvent[] = [
    { id: "e-one", section: "current", title: "One", category: "geopolitics", affects: "both", channel: { tickers: [], sectors: ["oil"] }, summary: "S1", impact: { text: "I1", direction: "mixed" } },
    { id: "e-two", section: "pending", title: "Two", category: "macro_data", affects: "regular", channel: { tickers: ["TSLA"] }, summary: "S2", impact: { text: "I2", direction: "headwind" } },
  ];
  const stocks: StockRecord[] = [
    { symbol: "DJT", company: "Trump Media", sector: "Technology", industry: "Software", country: "United States", kind: "regular", catalyst: "Election risk", catalyst_type: "macro_political", signal_as_of: "2026-11-05T15:22:55Z" },
    { symbol: "SPY", company: "An ETF", sector: null, industry: null, country: "United States", kind: "regular", catalyst: "Flows", catalyst_type: "squeeze_flow", signal_as_of: "2026-11-06T10:00:00Z", etf: true },
  ];
  const message = associationMessage({ now: new Date("2026-11-09T14:31:02.789Z"), worldRunId: "2026-11-09_14-15-00", worldAsOf: "2026-11-09T14:15:00Z", events, stocks, eventsPerStockMax: 5 });
  const lines = message.split("\n");
  assert.deepEqual(lines.slice(0, 6), [
    "Time now: 2026-11-09T14:31:02Z (Monday).",
    "Batch: 2 stocks, 2 world events. At most 5 events per stock.",
    "The events come from world run 2026-11-09_14-15-00 (as of 2026-11-09T14:15:00Z).",
    "",
    "EVENTS (2)",
    JSON.stringify(events[0]),
  ]);
  assert.equal(lines[6], JSON.stringify(events[1]));
  assert.deepEqual(lines.slice(7, 10), ["", "STOCKS (2)", JSON.stringify(stocks[0])]);
  assert.equal(lines[10], JSON.stringify(stocks[1]));
  assert.deepEqual(lines.slice(11), ["", "Reply now with the JSON object only."]);
  assert.ok(lines[10]!.endsWith(',"etf":true}'), "etf comes last, and only for an ETF");
  assert.ok(!lines[9]!.includes("etf"));
});

test("one stock and one event are written in the singular, and the per-stock cap is the one given", () => {
  const message = associationMessage({
    now: new Date("2026-11-08T02:42:27Z"),
    worldRunId: "r1",
    worldAsOf: "2026-11-07T00:15:00Z",
    events: [{ id: "e", section: "current", title: "T", category: "c", affects: "both", channel: {}, summary: "S", impact: { text: "I", direction: "mixed" } }],
    stocks: [{ symbol: "ABC", company: "Abc", sector: null, industry: null, country: null, kind: "penny", catalyst: null, catalyst_type: null, signal_as_of: "2026-11-07T10:00:00Z" }],
    eventsPerStockMax: 3,
  });
  assert.match(message, /^Time now: 2026-11-08T02:42:27Z \(Sunday\)\.\nBatch: 1 stock, 1 world event\. At most 3 events per stock\.\n/);
  assert.match(message, /\nEVENTS \(1\)\n/);
  assert.match(message, /\nSTOCKS \(1\)\n/);
});

test("the wrap-up message asks for the JSON object only", () => {
  assert.equal(wrapUpMessage(), "Reply now with the JSON object only.");
});
