// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { applyAssociations, dueStocks, latestWorldRun, mergeLinks, worldEvents } from "../src/association/store.ts";
import { memory, all, one, NOW, HOUR, agoIso, addSentiment, signal, addStock, event, addWorld, setup } from "./helpers/association.ts";

type Loose = any;

const due = (db: DatabaseSync, mode: "poll" | "pass", extra: Record<string, unknown> = {}) => dueStocks(db, { mode, now: NOW, limit: 5, latestRunId: "w2", ...extra });
const symbolsOf = (result: { stocks: { symbol: string }[] }) => result.stocks.map((stock) => stock.symbol);

// ---- the world events

test("the newest world run is found by its time; none gives undefined", () => {
  const db = memory();
  assert.equal(latestWorldRun(db), undefined);
  addWorld(db, "w1", "2026-11-09T10:00:00Z");
  addWorld(db, "w3", "2026-11-09T14:00:00Z");
  addWorld(db, "w2", "2026-11-09T12:00:00Z");
  assert.deepEqual(latestWorldRun(db), { runId: "w3", asOf: "2026-11-09T14:00:00Z" });
});

test("the events are breaking, current, pending and resolved in that order and each section's stored order, without held entries and unverified claims", () => {
  const db = memory();
  addWorld(db, "w1", "2026-11-09T14:00:00Z", {
    breaking: { b1: event("b1") },
    current: { c1: event("c1"), c2: event("c2", { held: true }), c3: event("c3") },
    pending: { p1: event("p1"), p2: event("p2") },
    resolved: { r1: event("r1") },
    unverified: { u1: event("u1") },
  });
  addWorld(db, "w0", "2026-11-09T13:00:00Z", { current: { old1: event("old1") } });
  assert.deepEqual(worldEvents(db, "w1").map((e) => `${e.section}:${e.id}`), ["breaking:b1", "current:c1", "current:c3", "pending:p1", "pending:p2", "resolved:r1"]);
  assert.deepEqual(worldEvents(db, "w0").map((e) => e.id), ["old1"], "only the run asked for");
  assert.deepEqual(worldEvents(db, "missing"), []);
});

test("an event is cut down to id, section, title, category, affects, channel, summary and impact (text and direction)", () => {
  const db = memory();
  addWorld(db, "w1", "2026-11-09T14:00:00Z", { current: { c1: event("c1", { channel: { tickers: ["TSLA"], sectors: ["autos"], themes: [], regions: [], commodities: [] } }) } });
  const [slim] = worldEvents(db, "w1");
  assert.deepEqual(Object.keys(slim!), ["id", "section", "title", "category", "affects", "channel", "summary", "impact"]);
  assert.deepEqual(slim!.impact, { text: "Impact of c1", direction: "mixed" });
  assert.deepEqual((slim!.channel as Loose).tickers, ["TSLA"]);
  const text = JSON.stringify(slim);
  for (const gone of ["evidence", "materiality", "next_development", "basis", "verification", "held", "rank"]) assert.ok(!text.includes(gone), `${gone} is left out`);
});

// ---- the stocks that are due

test("a ready stock comes back with the profile columns and the newest signal, in the order the message needs", () => {
  const db = setup();
  addSentiment(db, "s2", agoIso(1 * HOUR), { DJT: signal("regular", "Post-election political risk", "macro_political") });
  addStock(db, "DJT", { runs: ["s2", "s1"], company: "Trump Media", sector: "Technology", industry: "Software", country: "United States" });
  const result = due(db, "poll");
  assert.deepEqual(result.stocks, [
    { symbol: "DJT", company: "Trump Media", sector: "Technology", industry: "Software", country: "United States", kind: "regular", catalyst: "Post-election political risk", catalyst_type: "macro_political", signal_as_of: agoIso(1 * HOUR) },
  ]);
  assert.deepEqual(Object.keys(result.stocks[0]!), ["symbol", "company", "sector", "industry", "country", "kind", "catalyst", "catalyst_type", "signal_as_of"]);
  assert.deepEqual(result.unreadable, []);
});

test("etf is added last, and only for an ETF; a missing sector or catalyst comes as null or is left out", () => {
  const db = setup();
  addSentiment(db, "s2", agoIso(1 * HOUR), { SPY: { kind: "regular", direction: "bullish" } });
  addStock(db, "SPY", { runs: ["s2"], etf: 1, sector: null, industry: null });
  addStock(db, "ABC", { runs: ["s1"], etf: 0 });
  addSentiment(db, "s1b", agoIso(2 * HOUR), {});
  const result = due(db, "poll");
  assert.deepEqual(symbolsOf(result), ["SPY"], "ABC has no signal in s1, so it is unreadable");
  assert.deepEqual(result.unreadable, ["ABC"]);
  assert.equal(JSON.stringify(result.stocks[0]), '{"symbol":"SPY","company":"SPY Inc.","sector":null,"industry":null,"country":"United States","kind":"regular","signal_as_of":"' + agoIso(1 * HOUR) + '","etf":true}');
});

test("each condition on its own keeps a stock out: not verified, no company, no sentiment run, a signal older than 2 days", () => {
  const db = setup(["OK", "NOCB", "NOCO", "OLD"]);
  addSentiment(db, "old-run", agoIso(49 * HOUR), { OLD: signal("regular", "Old news") });
  addSentiment(db, "edge-run", agoIso(48 * HOUR), { EDGE: signal("regular", "Exactly two days") });
  addStock(db, "OK");
  addStock(db, "NOCB", { supported: null });
  addStock(db, "NOCO", { company: null });
  addStock(db, "NORUN", { runs: [] });
  addStock(db, "OLD", { runs: ["old-run"] });
  addStock(db, "EDGE", { runs: ["edge-run"] });
  assert.deepEqual(symbolsOf(due(db, "poll")), ["EDGE", "OK"], "exactly 48 hours old is still in play, 49 is not");
  assert.deepEqual(symbolsOf(due(db, "poll", { inPlayMs: 60 * HOUR })), ["EDGE", "OK", "OLD"]);
});

test("a linked stock is asked like any other: it has no 'no pointers yet' condition", () => {
  const db = setup(["LINKED"]);
  addStock(db, "LINKED", { pointers: [{ id: "e1", run: "w1" }] });
  assert.deepEqual(symbolsOf(due(db, "poll")), ["LINKED"]);
});

test("the poll asks only stocks never checked, whatever the age of a check", () => {
  const db = setup(["NEW", "OLDCHECK", "FRESHCHECK"]);
  addStock(db, "NEW");
  addStock(db, "OLDCHECK", { checkedRun: "w1", checkedAt: agoIso(30 * HOUR) });
  addStock(db, "FRESHCHECK", { checkedRun: "w1", checkedAt: agoIso(10 * 60_000) });
  assert.deepEqual(symbolsOf(due(db, "poll")), ["NEW"]);
});

test("a pass also asks a stock checked at least 2 hours ago against an older world run, and nothing checked later or against the newest run", () => {
  const db = setup(["NEW", "OLD", "EXACT", "RECENT", "SAMERUN", "BADTIME"]);
  addStock(db, "NEW");
  addStock(db, "OLD", { checkedRun: "w1", checkedAt: agoIso(5 * HOUR) });
  addStock(db, "EXACT", { checkedRun: "w1", checkedAt: agoIso(2 * HOUR) });
  addStock(db, "RECENT", { checkedRun: "w1", checkedAt: agoIso(2 * HOUR - 1000) });
  addStock(db, "SAMERUN", { checkedRun: "w2", checkedAt: agoIso(9 * HOUR) });
  addStock(db, "BADTIME", { checkedRun: "w1", checkedAt: "garbage" });
  const got = symbolsOf(due(db, "pass"));
  assert.equal(got[0], "NEW", "never checked comes first");
  assert.deepEqual([...got].sort(), ["BADTIME", "EXACT", "NEW", "OLD"], "exactly 2 hours is old enough; 1.99 hours, the same world run, are not");
  assert.deepEqual(symbolsOf(due(db, "pass", { recheckMs: HOUR })).sort(), ["BADTIME", "EXACT", "NEW", "OLD", "RECENT"]);
  assert.deepEqual(symbolsOf(due(db, "pass", { latestRunId: "w3" })).sort(), ["BADTIME", "EXACT", "NEW", "OLD", "SAMERUN"], "a newer world run makes the same-run stock due");
});

test("the order is never checked first, then the oldest check, then the symbol; the limit and the skip set apply", () => {
  const db = setup(["ZZ", "AA", "MM", "OLDEST", "MIDDLE", "NEWEST"]);
  addStock(db, "ZZ");
  addStock(db, "AA");
  addStock(db, "MM");
  addStock(db, "MIDDLE", { checkedRun: "w1", checkedAt: agoIso(6 * HOUR) });
  addStock(db, "NEWEST", { checkedRun: "w1", checkedAt: agoIso(3 * HOUR) });
  addStock(db, "OLDEST", { checkedRun: "w1", checkedAt: agoIso(9 * HOUR) });
  assert.deepEqual(symbolsOf(due(db, "pass", { limit: 10 })), ["AA", "MM", "ZZ", "OLDEST", "MIDDLE", "NEWEST"]);
  assert.deepEqual(symbolsOf(due(db, "pass", { limit: 4 })), ["AA", "MM", "ZZ", "OLDEST"]);
  assert.deepEqual(symbolsOf(due(db, "pass", { limit: 4, skip: new Set(["AA", "OLDEST"]) })), ["MM", "ZZ", "MIDDLE", "NEWEST"]);
});

test("the signal comes from sentiment_runs[0], even when a later run holds the stock as a held signal that sentiment_runs does not list", () => {
  const db = setup();
  addSentiment(db, "s2", agoIso(2 * HOUR), { DJT: signal("regular", "Fresh evidence", "earnings", { status: "reconfirmed" }) });
  addSentiment(db, "s3", agoIso(1 * HOUR), { DJT: signal("regular", "Carried one more run", "earnings", { status: "held" }) });
  addStock(db, "DJT", { runs: ["s2", "s1"] });
  const [record] = due(db, "poll").stocks;
  assert.equal(record?.catalyst, "Fresh evidence");
  assert.equal(record?.signal_as_of, agoIso(2 * HOUR));
});

test("a ticker with a dot is read from its run's signals; a stock whose signal is missing from its run is reported as unreadable, not asked", () => {
  const db = memory();
  addSentiment(db, "s1", agoIso(HOUR), { "BRK.B": signal("regular", "Berkshire news"), GOOD: signal("penny", "Good") });
  addStock(db, "BRK.B");
  addStock(db, "GOOD");
  addStock(db, "GONE");
  const result = due(db, "poll");
  assert.deepEqual(symbolsOf(result), ["BRK.B", "GOOD"]);
  assert.equal(result.stocks[0]?.catalyst, "Berkshire news");
  assert.equal(result.stocks[1]?.kind, "penny");
  assert.deepEqual(result.unreadable, ["GONE"]);
});

// ---- the merge

const ptr = (id: string, run: string, why?: string) => (why === undefined ? { id, run } : { id, run, why });

test("mergeLinks: new links go first in the agent's order, an already linked event keeps its place with the run and reason refreshed, the rest stays behind", () => {
  const current = [ptr("e1", "R1"), ptr("e2", "R1", "why a")];
  const merged = mergeLinks(current, [{ event: "e2", why: "why b" }, { event: "e3", why: "why c" }], "R2");
  assert.deepEqual(merged, [ptr("e3", "R2", "why c"), ptr("e1", "R1"), ptr("e2", "R2", "why b")]);
  assert.deepEqual(current, [ptr("e1", "R1"), ptr("e2", "R1", "why a")], "the input is not changed");
});

test("mergeLinks: the list is cut to 6 from the end, so the oldest pointers fall off", () => {
  const current = ["a", "b", "c", "d", "e"].map((id) => ptr(id, "R1"));
  const merged = mergeLinks(current, [{ event: "x", why: "1" }, { event: "y", why: "2" }, { event: "z", why: "3" }], "R2");
  assert.deepEqual(merged.map((p) => p.id), ["x", "y", "z", "a", "b", "c"]);
  assert.equal(mergeLinks(current, [], "R2", 3).length, 3, "the cap is a parameter");
});

test("mergeLinks: the same link against the same run changes nothing, an empty answer changes nothing, and a world pointer gains the reason", () => {
  const current = [ptr("e1", "R2", "same reason"), ptr("e2", "R1")];
  assert.deepEqual(mergeLinks(current, [{ event: "e1", why: "same reason" }], "R2"), current);
  assert.deepEqual(mergeLinks(current, [], "R2"), current);
  assert.deepEqual(mergeLinks([], [], "R2"), []);
  assert.deepEqual(mergeLinks([ptr("e2", "R1")], [{ event: "e2", why: "now explained" }], "R2"), [ptr("e2", "R2", "now explained")]);
});

// ---- writing an answer

test("applyAssociations writes the links and the marker, and moves updated_at only for a stock whose list changed", () => {
  const db = setup(["DJT", "MU", "RIOT"]);
  addStock(db, "DJT");
  addStock(db, "MU", { pointers: [ptr("e1", "w1", "kept reason")] });
  addStock(db, "RIOT");
  const applied = applyAssociations(db, {
    worldRunId: "w2",
    now: NOW,
    results: [
      { symbol: "DJT", links: [{ event: "e9", why: "election" }, { event: "e8", why: "second" }] },
      { symbol: "MU", links: [{ event: "e1", why: "kept reason" }] },
      { symbol: "RIOT", links: [] },
    ],
  });
  assert.deepEqual(applied, { linked: 2, none: 1, links: 3, changed: ["DJT", "MU"], missing: [] });
  const rows = Object.fromEntries(all(db, "SELECT symbol, associated_world_events AS w, updated_at, world_checked_run AS r, world_checked_at AS t FROM stocks").map((row) => [row.symbol, row]));
  assert.deepEqual(JSON.parse(rows.DJT.w), [ptr("e9", "w2", "election"), ptr("e8", "w2", "second")]);
  assert.deepEqual(JSON.parse(rows.MU.w), [ptr("e1", "w2", "kept reason")], "the run is refreshed in place");
  assert.equal(rows.RIOT.w, "[]");
  assert.equal(rows.DJT.updated_at, "2026-11-09T15:00:00Z");
  assert.equal(rows.MU.updated_at, "2026-11-09T15:00:00Z");
  assert.equal(rows.RIOT.updated_at, "2026-11-05T10:00:00Z", "an answer of nothing related changes only the marker");
  for (const symbol of ["DJT", "MU", "RIOT"]) assert.deepEqual([rows[symbol].r, rows[symbol].t], ["w2", "2026-11-09T15:00:00Z"], `${symbol} is marked checked`);
});

test("an answer that leaves the list as it is still sets the marker, but does not move updated_at or count as changed", () => {
  const db = setup(["DJT"]);
  addStock(db, "DJT", { pointers: [ptr("e1", "w2", "why")] });
  const applied = applyAssociations(db, { worldRunId: "w2", now: NOW, results: [{ symbol: "DJT", links: [{ event: "e1", why: "why" }] }] });
  assert.deepEqual(applied.changed, []);
  assert.equal(applied.linked, 1);
  assert.deepEqual(one(db, "SELECT updated_at, world_checked_run AS r, world_checked_at AS t FROM stocks"), { updated_at: "2026-11-05T10:00:00Z", r: "w2", t: "2026-11-09T15:00:00Z" });
});

test("a stock deleted in the meantime is reported as missing and the others are still written", () => {
  const db = setup(["DJT"]);
  addStock(db, "DJT");
  const applied = applyAssociations(db, { worldRunId: "w2", now: NOW, results: [{ symbol: "GONE", links: [{ event: "e1", why: "x" }] }, { symbol: "DJT", links: [] }] });
  assert.deepEqual(applied, { linked: 0, none: 1, links: 0, changed: [], missing: ["GONE"] });
  assert.equal(one(db, "SELECT world_checked_run AS r FROM stocks WHERE symbol = 'DJT'").r, "w2");
});

test("with a full list of 6 a new link goes first and the last pointer falls off", () => {
  const db = setup(["DJT"]);
  addStock(db, "DJT", { pointers: ["a", "b", "c", "d", "e", "f"].map((id) => ptr(id, "w1")) });
  applyAssociations(db, { worldRunId: "w2", now: NOW, results: [{ symbol: "DJT", links: [{ event: "new", why: "n" }] }] });
  assert.deepEqual(JSON.parse(one(db, "SELECT associated_world_events AS w FROM stocks").w).map((p: Loose) => p.id), ["new", "a", "b", "c", "d", "e"]);
});

test("a failure in the middle rolls the whole answer back: no links and no marker for any stock", () => {
  const db = setup(["GOOD", "BAD"]);
  addStock(db, "GOOD");
  addStock(db, "BAD");
  db.exec("CREATE TRIGGER boom BEFORE UPDATE ON stocks WHEN NEW.symbol = 'BAD' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(
    () =>
      applyAssociations(db, {
        worldRunId: "w2",
        now: NOW,
        results: [{ symbol: "GOOD", links: [{ event: "e1", why: "x" }] }, { symbol: "BAD", links: [{ event: "e1", why: "x" }] }],
      }),
    /boom/,
  );
  assert.deepEqual(all(db, "SELECT symbol, associated_world_events AS w, world_checked_run AS r, world_checked_at AS t FROM stocks ORDER BY symbol"), [
    { symbol: "BAD", w: "[]", r: null, t: null },
    { symbol: "GOOD", w: "[]", r: null, t: null },
  ]);
  db.exec("DROP TRIGGER boom");
  assert.equal(applyAssociations(db, { worldRunId: "w2", now: NOW, results: [{ symbol: "GOOD", links: [] }] }).none, 1, "the connection is usable after the rollback");
});
