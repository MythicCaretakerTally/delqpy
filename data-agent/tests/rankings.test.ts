import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { carryOverHeld, checkRankings, cleanupRankings, countKinds, createValidator, parseRankings } from "../src/sentiment/rankings.ts";
import type { CheckInput } from "../src/sentiment/rankings.ts";

type Loose = any;

const schema = JSON.parse(readFileSync(new URL("../schemas/sentiment-rankings.schema.json", import.meta.url), "utf8")) as { [key: string]: unknown };
const validate = createValidator(schema);
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8");
const load = (name: string): Loose => JSON.parse(fixture(name));
const input = (over: Partial<CheckInput> = {}): CheckInput => ({ runId: "run-1", previous: undefined, cutShort: false, schema, validate, ...over });
const withRun = (data: Loose) => JSON.stringify({ ...data, run_id: "run-1" });
const freshPrevious = (): Loose => {
  const previous = JSON.parse(fixture("high"));
  for (const signal of previous.signals) signal.status = "reconfirmed";
  return previous;
};
const tickers = (data: Loose) => data.signals.map((signal: Loose) => signal.ticker);

test("every real agent output from the model tests passes after cleanup, and cleanup is stable", () => {
  for (const name of ["medium", "high", "high2", "fast"]) {
    const raw = load(name);
    const verdict = checkRankings(withRun(raw), input());
    assert.ok(verdict.ok, `${name}: ${verdict.ok ? "" : verdict.reason}`);
    if (!verdict.ok) continue;
    assert.deepEqual(validate(JSON.parse(verdict.text)), []);
    const again = checkRankings(verdict.text, input());
    assert.ok(again.ok && again.text === verdict.text, `${name}: a second cleanup changed the file`);
  }
});

test("cleanup fixes the slips seen in real runs: duplicate list items, a bad enum value, an over-long URL", () => {
  const high = cleanupRankings(load("high"), schema);
  assert.ok(high && high.stats.deduped > 0);
  const medium = cleanupRankings(load("medium"), schema);
  assert.ok(medium && medium.stats.dropped >= 1);
  assert.ok(!JSON.stringify(medium.data).includes('"blog"'));
  const high2 = cleanupRankings(load("high2"), schema);
  assert.ok(high2 && high2.stats.nulled >= 1);
});

test("a file that is not JSON, or is missing, is discarded", () => {
  const broken = fixture("medium").replace('"signals": [', '"signals": [,');
  assert.deepEqual(checkRankings(broken, input()), { ok: false, reason: "sentiment-rankings.json is not valid JSON" });
  assert.deepEqual(checkRankings(undefined, input()), { ok: false, reason: "sentiment-rankings.json is missing" });
  assert.deepEqual(checkRankings("[1,2]", input()), { ok: false, reason: "sentiment-rankings.json is not valid JSON" });
});

test("a file from another run (nothing new was written) is discarded", () => {
  const verdict = checkRankings(fixture("medium"), input({ runId: "some-other-run" }));
  assert.ok(!verdict.ok && /run_id .* not this run's "some-other-run"/.test(verdict.reason));
});

test("a signal with an unusable enum value is removed and the ranks stay 1..n", () => {
  const data = load("medium");
  data.signals[1].direction = "up";
  const verdict = checkRankings(withRun(data), input());
  assert.ok(verdict.ok);
  if (!verdict.ok) return;
  const out = JSON.parse(verdict.text);
  assert.equal(out.signals.length, data.signals.length - 1);
  assert.deepEqual(out.signals.map((signal: Loose) => signal.rank), [1, 2, 3, 4, 5]);
  assert.ok(!tickers(out).includes(data.signals[1].ticker));
});

test("a missing nullable key becomes null, a missing required key drops the signal", () => {
  const data = load("medium");
  delete data.signals[0].notes;
  delete data.signals[1].strength;
  const verdict = checkRankings(withRun(data), input());
  assert.ok(verdict.ok);
  if (!verdict.ok) return;
  const out = JSON.parse(verdict.text);
  assert.equal(out.signals[0].notes, null);
  assert.equal(out.signals.length, data.signals.length - 1);
});

test("unknown keys and a repeated ticker are dropped", () => {
  const data = load("medium");
  data.sections = { penny: [] };
  data.signals.push({ ...data.signals[0], rank: 99 });
  const verdict = checkRankings(withRun(data), input());
  assert.ok(verdict.ok);
  if (!verdict.ok) return;
  const out = JSON.parse(verdict.text);
  assert.equal(out.sections, undefined);
  assert.equal(out.signals.length, data.signals.length - 1);
});

test("company, exchange and instrument are not part of the report: a report that still carries them is accepted and they are dropped", () => {
  const props = (schema as Loose).$defs.signal.properties;
  assert.deepEqual(["company", "exchange", "instrument"].filter((key) => key in props), []);
  assert.deepEqual(["company", "exchange", "instrument"].filter((key) => (schema as Loose).$defs.signal.required.includes(key)), []);

  const data = JSON.parse(fixture("legacy"));
  assert.ok("company" in data.signals[0]);
  data.signals[0].company = "Curis, Inc.";
  data.signals[0].exchange = "NASDAQ";
  data.signals[0].instrument = "stock";
  const verdict = checkRankings(withRun(data), input());
  assert.ok(verdict.ok);
  if (!verdict.ok) return;
  const out = JSON.parse(verdict.text);
  assert.equal(out.signals.length, data.signals.length);
  for (const signal of out.signals) assert.deepEqual(["company", "exchange", "instrument"].filter((key) => key in signal), []);
  assert.ok(!/"(company|exchange|instrument)"/.test(verdict.text));
});

test("a new-format report with none of the three is accepted as it is", () => {
  const data = load("medium");
  assert.ok(!("company" in data.signals[0]));
  const verdict = checkRankings(withRun(data), input());
  assert.ok(verdict.ok);
  assert.equal(verdict.ok && JSON.parse(verdict.text).signals.length, data.signals.length);
});
test("an over-long URL becomes null, long text is cut", () => {
  const data = load("medium");
  data.signals[0].evidence[0].url = `https://example.com/${"a".repeat(400)}`;
  data.signals[0].notes = "x".repeat(500);
  const verdict = checkRankings(withRun(data), input());
  assert.ok(verdict.ok);
  if (!verdict.ok) return;
  const out = JSON.parse(verdict.text);
  assert.equal(out.signals[0].evidence[0].url, null);
  assert.equal(out.signals[0].notes.length, 200);
});

test("more than 8 of a kind: the weakest are removed", () => {
  const data = load("medium");
  const penny = data.signals.find((signal: Loose) => signal.kind === "penny");
  for (let i = 0; i < 6; i++) data.signals.push({ ...penny, ticker: `TK${String.fromCharCode(65 + i)}`, rank: 20 + i, strength: i === 0 ? 1 : 4 });
  assert.equal(data.signals.filter((signal: Loose) => signal.kind === "penny").length, 9);
  const cleaned = cleanupRankings(data, schema);
  assert.ok(cleaned);
  if (!cleaned) return;
  assert.equal(cleaned.stats.capped, 1);
  assert.equal(countKinds(cleaned.data).penny, 8);
  assert.ok(!tickers(cleaned.data).includes("TKA"));
});

test("ranks are renumbered 1..n in the agent's own order", () => {
  const data = load("medium");
  const ranks = [10, 3, 7, 1, 40, 5];
  data.signals.forEach((signal: Loose, index: number) => (signal.rank = ranks[index]));
  const verdict = checkRankings(withRun(data), input());
  assert.ok(verdict.ok);
  if (!verdict.ok) return;
  const out = JSON.parse(verdict.text);
  assert.deepEqual(out.signals.map((signal: Loose) => signal.ticker), [3, 1, 5, 2, 0, 4].map((index) => data.signals[index].ticker));
  assert.deepEqual(out.signals.map((signal: Loose) => signal.rank), [1, 2, 3, 4, 5, 6]);
});

test("a cut-short run that wrote no signals is discarded", () => {
  const data = { ...load("medium"), signals: [] };
  const verdict = checkRankings(withRun(data), input({ cutShort: true }));
  assert.deepEqual(verdict, { ok: false, reason: "the run was cut short and wrote no signals" });
  assert.ok(checkRankings(withRun(data), input({ cutShort: false })).ok);
});

test("a cut-short run keeps the prior tickers it never reached, as held, in free slots", () => {
  const previous = freshPrevious();
  const data = load("medium");
  data.dropped = [{ ticker: "DJT", reason: "faded" }];
  const verdict = checkRankings(withRun(data), input({ cutShort: true, previous }));
  assert.ok(verdict.ok);
  if (!verdict.ok) return;
  const out = JSON.parse(verdict.text);
  const held = out.signals.filter((signal: Loose) => signal.status === "held");
  assert.deepEqual(held.map((signal: Loose) => signal.ticker).sort(), ["FTCI", "JOBY", "SCAG", "SMCI", "VRAX"]);
  assert.ok(held.every((signal: Loose) => signal.stage === "cooling" && signal.trend === "cooling"));
  assert.ok(!tickers(out).includes("DJT"));
  assert.deepEqual(out.signals.slice(-5).map((signal: Loose) => signal.status), ["held", "held", "held", "held", "held"]);
  assert.deepEqual(out.signals.map((signal: Loose) => signal.rank), out.signals.map((_: unknown, index: number) => index + 1));
  assert.match(verdict.summary, /carried over 5/);
});

test("a ticker that was already held last time is not held a second time", () => {
  const previous = freshPrevious();
  previous.signals.find((signal: Loose) => signal.ticker === "SMCI").status = "held";
  const data = { ...load("medium"), dropped: [] };
  const verdict = checkRankings(withRun(data), input({ cutShort: true, previous }));
  assert.ok(verdict.ok);
  if (!verdict.ok) return;
  const held = JSON.parse(verdict.text).signals.filter((signal: Loose) => signal.status === "held").map((signal: Loose) => signal.ticker);
  assert.ok(!held.includes("SMCI"));
  assert.ok(held.includes("DJT") && held.includes("FTCI"));
});

test("carry-over never exceeds 8 per kind", () => {
  const previous = freshPrevious();
  const data = load("medium");
  const penny = data.signals.find((signal: Loose) => signal.kind === "penny");
  for (let i = 0; i < 4; i++) data.signals.push({ ...penny, ticker: `TK${String.fromCharCode(65 + i)}`, rank: 20 + i });
  const stats = cleanupRankings(data, schema)!;
  carryOverHeld(stats.data, previous, stats.stats);
  assert.equal(countKinds(stats.data).penny, 8);
  assert.ok(stats.stats.carried >= 1);
});

test("a finished run does not carry anything over", () => {
  const previous = freshPrevious();
  const verdict = checkRankings(withRun(load("medium")), input({ cutShort: false, previous }));
  assert.ok(verdict.ok && JSON.parse(verdict.text).signals.length === 6);
});

test("the saved layout is stable: one signal per line", () => {
  const verdict = checkRankings(withRun(load("high2")), input());
  assert.ok(verdict.ok);
  if (!verdict.ok) return;
  assert.ok(verdict.text.startsWith('{\n  "schema_version": 1,\n'));
  assert.ok(verdict.text.endsWith("\n}\n"));
  assert.equal(verdict.text.split("\n").filter((line) => line.startsWith('    {"rank":')).length, 13);
});
