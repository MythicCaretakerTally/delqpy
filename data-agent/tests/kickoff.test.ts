// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlockedList } from "../src/db/stocks.ts";
import { describeGap, kickoffMessage, runIdFor, wrapUpMessage } from "../src/sentiment/kickoff.ts";

test("describeGap spells out days, hours and minutes", () => {
  assert.equal(describeGap(0), "0 minutes");
  assert.equal(describeGap(60_000), "1 minute");
  assert.equal(describeGap(101 * 60_000), "1 hour 41 minutes");
  assert.equal(describeGap((24 * 60 + 5 * 60 + 2) * 60_000), "1 day 5 hours 2 minutes");
  assert.equal(describeGap(-5), "0 minutes");
});

test("runIdFor is the UTC start time with dashes", () => {
  assert.equal(runIdFor(new Date("2026-11-05T14:03:09.456Z")), "2026-11-05_14-03-09");
});

test("the kickoff message carries everything the prompt promises", () => {
  const text = kickoffMessage({
    now: new Date("2026-11-05T14:00:00.500Z"),
    runId: "2026-11-05_14-00-00",
    session: "pre_market",
    lastCompletedAt: "2026-11-04T22:15:00Z",
    penny: 6,
    regular: 5,
    ledgerSources: 27,
    lessons: 9,
    blocked: { symbols: ["AEHL", "LABT"], total: 2 },
  });
  assert.equal(
    text,
    [
      "Current time (UTC): 2026-11-05T14:00:00Z",
      "Run id: 2026-11-05_14-00-00",
      "US market session: pre_market",
      "Last completed run (UTC): 2026-11-04T22:15:00Z",
      "Time since the last completed run: 15 hours 45 minutes",
      "Current snapshot: 6 penny signals and 5 regular signals (limit 8 per kind).",
      "Source ledger: 27 of 30 sources. Lessons: 9 of 10.",
      "Tickers our traders cannot buy (2): AEHL, LABT. Do not research, rank or list them. If one is in your previous snapshot, drop it with reason out_of_scope.",
      "Begin your research run now.",
    ].join("\n"),
  );
});

test("a first run and unreadable memory files are described plainly", () => {
  const text = kickoffMessage({ now: new Date("2026-11-05T14:00:00Z"), runId: "r", session: "closed", lastCompletedAt: undefined, penny: 0, regular: 0, ledgerSources: undefined, lessons: undefined, blocked: undefined });
  assert.match(text, /Last completed run \(UTC\): none, this is the first run/);
  assert.doesNotMatch(text, /Time since/);
  assert.match(text, /Source ledger: could not be read\. Lessons: could not be read\./);
});

const withBlocked = (blocked: BlockedList | undefined) =>
  kickoffMessage({ now: new Date("2026-11-05T14:00:00Z"), runId: "r", session: "closed", lastCompletedAt: undefined, penny: 0, regular: 0, ledgerSources: 1, lessons: 1, blocked });
const blockedLineOf = (text: string) => text.split("\n").filter((line) => line.startsWith("Tickers our traders cannot buy"));

test("the blocked tickers are one line, just before the closing line", () => {
  const text = withBlocked({ symbols: ["AEHL"], total: 1 });
  const lines = text.split("\n");
  assert.deepEqual(blockedLineOf(text), ["Tickers our traders cannot buy (1): AEHL. Do not research, rank or list them. If one is in your previous snapshot, drop it with reason out_of_scope."]);
  assert.equal(lines.at(-1), "Begin your research run now.");
  assert.ok(lines.at(-2)?.startsWith("Tickers our traders cannot buy"));
});

test("a list cut at the cap says how many of how many it shows", () => {
  assert.match(blockedLineOf(withBlocked({ symbols: ["AAA", "BBB", "CCC"], total: 412 }))[0] ?? "", /^Tickers our traders cannot buy \(newest 3 of 412\): AAA, BBB, CCC\. /);
});

test("an empty list and an unreadable list are said plainly, with no instruction to drop anything", () => {
  assert.deepEqual(blockedLineOf(withBlocked({ symbols: [], total: 0 })), ["Tickers our traders cannot buy: none right now."]);
  assert.deepEqual(blockedLineOf(withBlocked(undefined)), ["Tickers our traders cannot buy: could not be read, research as usual."]);
});

test("the wrap-up message gives 8 minutes", () => {
  assert.match(wrapUpMessage(), /You have 8 minutes to finish/);
  assert.match(wrapUpMessage(), /write sentiment-rankings\.json now/);
});
