// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createValidator } from "../src/sentiment/rankings.ts";
import { worldKickoffMessage, worldWrapUpMessage } from "../src/world/kickoff.ts";
import { checkTopics, dueSoon, isOverdue, recentBreaking } from "../src/world/topics.ts";

type Loose = any;

const schema = JSON.parse(readFileSync(new URL("../schemas/trending-topics.schema.json", import.meta.url), "utf8")) as { [key: string]: unknown };
const validate = createValidator(schema);
const NOW = new Date("2026-11-05T15:00:00Z");
const RUN = "2026-11-05_14-40-00";

const entry = (o: Loose = {}): Loose => ({
  rank: 1, id: "fed-decision", title: "Fed rate decision", category: "monetary_policy", affects: "both",
  channel: { tickers: [], sectors: ["banks"], themes: [], regions: [], commodities: [] },
  status: "scheduled", verification: "confirmed_primary", materiality: 3, summary: "The Fed decides on rates.",
  impact: { text: null, direction: null, basis: null }, next_development: null, stage: null,
  expected_at: null, expected_precision: null, started_at: null, occurred_at: null, last_development_at: null,
  resolved_at: null, outcome: null, outcome_vs_expectation: null, flags: [], evidence: [], independent_sources: null,
  already_moved: "unknown", notes: null, first_seen: null, last_seen: null, run_count: null, change: null,
  overdue: null, held: null, entered_resolved_at: null, ...o,
});
const file = (o: Loose = {}): Loose => ({
  schema_version: 1, as_of: "2026-11-05T14:40:00Z", run_id: RUN, coverage: { passes: ["general", "penny"], gaps: [] },
  breaking: null, breaking_check: null, breaking_log: [], pending: [], current: [], resolved: [], unverified: [],
  observations: null, dropped: null, ...o,
});
const check = (data: Loose, extra: Loose = {}) => checkTopics(typeof data === "string" ? data : JSON.stringify(data), { runId: RUN, previous: undefined, cutShort: false, schema, validate, collectedAt: NOW, ...extra });
const saved = (verdict: ReturnType<typeof checkTopics>): Loose => {
  assert.ok(verdict.ok, verdict.ok ? "" : verdict.reason);
  return JSON.parse(verdict.text);
};
const ids = (list: Loose[]) => list.map((item) => item.id);
const many = (prefix: string, count: number, o: (i: number) => Loose = () => ({})) => Array.from({ length: count }, (_, i) => entry({ id: `${prefix}-${i + 1}`, rank: i + 1, ...o(i) }));
const breakingEntry = (o: Loose = {}) => entry({ id: "boj-surprise", title: "BOJ surprise", status: "confirmed", verification: "confirmed_primary", occurred_at: "2026-11-05T14:30:00Z", independent_sources: 1, ...o });

test("a valid file is saved, and code stamps its own fields", () => {
  const data = saved(check(file({ pending: [entry()] })));
  const [one] = data.pending;
  assert.equal(data.pending.length, 1);
  assert.deepEqual([one.first_seen, one.last_seen, one.run_count, one.change, one.overdue, one.held, one.entered_resolved_at], ["2026-11-05T15:00:00Z", "2026-11-05T15:00:00Z", 1, "new", false, false, null]);
});

test("code fields the agent wrote are ignored", () => {
  const data = saved(check(file({ pending: [entry({ first_seen: "2020-01-01T00:00:00Z", run_count: 9, change: "unchanged", held: true, overdue: true })] })));
  assert.deepEqual([data.pending[0].first_seen, data.pending[0].run_count, data.pending[0].change, data.pending[0].held, data.pending[0].overdue], ["2026-11-05T15:00:00Z", 1, "new", false, false]);
});

test("an entry seen before keeps first_seen and counts runs, and is unchanged or changed by its content", () => {
  const first = saved(check(file({ pending: [entry()] })));
  const later = new Date("2026-11-05T15:30:00Z");
  const same = saved(check(file({ pending: [entry()] }), { previous: first, collectedAt: later })).pending[0];
  assert.deepEqual([same.first_seen, same.last_seen, same.run_count, same.change], ["2026-11-05T15:00:00Z", "2026-11-05T15:30:00Z", 2, "unchanged"]);
  const edited = saved(check(file({ pending: [entry({ summary: "The Fed postponed the decision." })] }), { previous: first, collectedAt: later })).pending[0];
  assert.deepEqual([edited.change, edited.run_count], ["changed", 2]);
});

test("an id in two sections is kept once, in the most advanced section", () => {
  const data = saved(check(file({ current: [entry({ id: "x-event" })], pending: [entry({ id: "x-event" })], unverified: [entry({ id: "x-event" })] })));
  assert.deepEqual([data.pending.length, data.current.length, data.unverified.length], [0, 1, 0]);
});

test("an entry with no channel is deleted, whether the lists are empty or null", () => {
  const empty = { tickers: [], sectors: [], themes: [], regions: [], commodities: [] };
  const nulls = { tickers: null, sectors: null, themes: null, regions: null, commodities: null };
  const data = saved(check(file({ pending: [entry({ id: "no-channel-a", channel: empty }), entry({ id: "no-channel-b", channel: nulls }), entry({ id: "has-channel" })] })));
  assert.deepEqual(ids(data.pending), ["has-channel"]);
});

test("a resolved entry needs an outcome and a time, and is stamped when it first appears", () => {
  const done = { resolved_at: "2026-11-05T14:00:00Z", outcome: "Rates held.", outcome_vs_expectation: "as_expected", status: "confirmed" };
  const data = saved(check(file({ resolved: [entry({ id: "fed-held", ...done }), entry({ id: "no-outcome", resolved_at: "2026-11-05T14:00:00Z" }), entry({ id: "no-time", outcome: "x" })] })));
  assert.deepEqual(ids(data.resolved), ["fed-held"]);
  assert.equal(data.resolved[0].entered_resolved_at, "2026-11-05T15:00:00Z");
});

test("repair drops unknown keys and bad optional values, and deletes an entry whose required value is unusable", () => {
  const data = saved(check(file({ pending: [{ ...entry({ id: "ok-entry", stage: "weird" }), invented: 1 }, entry({ id: "bad-category", category: "banana" })] })));
  assert.deepEqual(ids(data.pending), ["ok-entry"]);
  assert.equal(data.pending[0].stage, null);
  assert.ok(!("invented" in data.pending[0]));
});

test("a file that is missing, not JSON, or not repairable is discarded, and so is another run's id", () => {
  assert.deepEqual(checkTopics(undefined, { runId: RUN, previous: undefined, cutShort: false, schema, validate, collectedAt: NOW }), { ok: false, reason: "trending-topics.json is missing" });
  assert.deepEqual(check("{nope"), { ok: false, reason: "trending-topics.json is not valid JSON" });
  assert.deepEqual(check(file({ schema_version: 2 })), { ok: false, reason: "trending-topics.json could not be repaired" });
  const wrong = check(file({ run_id: "2026-11-05_10-00-00" }));
  assert.ok(!wrong.ok && /not this run's/.test(wrong.reason));
});

test("pending and current are capped per bucket, weakest first, and ranks are renumbered", () => {
  const penny = many("penny", 10, (i) => ({ affects: "penny", materiality: i < 2 ? 1 : 3 }));
  const regular = many("reg", 9, () => ({ affects: "regular" }));
  const both = many("both", 6, (i) => ({ affects: "both", materiality: i === 5 ? 1 : 3 }));
  const data = saved(check(file({ pending: [...penny, ...regular, ...both], current: many("cur", 7, () => ({ affects: "penny" })) })));
  const count = (list: Loose[], bucket: string) => list.filter((item) => item.affects === bucket).length;
  assert.deepEqual([count(data.pending, "penny"), count(data.pending, "regular"), count(data.pending, "both")], [8, 8, 5]);
  assert.ok(!ids(data.pending).includes("penny-1") && !ids(data.pending).includes("penny-2") && !ids(data.pending).includes("both-6"));
  assert.equal(count(data.current, "penny"), 5);
  assert.deepEqual(data.pending.map((item: Loose) => item.rank), data.pending.map((_: unknown, i: number) => i + 1));
});

test("unverified is capped at 8", () => {
  assert.equal(saved(check(file({ unverified: many("lead", 11) }))).unverified.length, 8);
});

test("a cut-short run keeps the prior pending and current entries it never reached, as held and only into free slots", () => {
  const before = saved(check(file({ pending: [entry({ id: "alpha-event", materiality: 4 }), entry({ id: "beta-event", rank: 2 }), entry({ id: "gamma-event", rank: 3 })], current: [entry({ id: "delta-event", status: "reported" })] })));
  const data = saved(check(file({ pending: [entry({ id: "alpha-event", materiality: 4 })], dropped: [{ id: "gamma-event", reason: "cancelled" }] }), { previous: before, cutShort: true, collectedAt: new Date("2026-11-05T15:30:00Z") }));
  assert.deepEqual(ids(data.pending), ["alpha-event", "beta-event"]);
  assert.equal(data.pending[1].held, true);
  assert.equal(data.pending[1].first_seen, "2026-11-05T15:00:00Z");
  assert.equal(data.pending[1].last_seen, "2026-11-05T15:00:00Z");
  assert.deepEqual(ids(data.current), ["delta-event"]);
  assert.equal(data.current[0].held, true);

  const full = many("fill", 8, () => ({ affects: "both" }));
  const crowded = saved(check(file({ pending: full.slice(0, 5) }), { previous: saved(check(file({ pending: [entry({ id: "old-event" })] }))), cutShort: true }));
  assert.ok(!ids(crowded.pending).includes("old-event"));
});

test("a cut-short run that wrote nothing is discarded, a finished one that found nothing is saved", () => {
  const before = saved(check(file({ pending: [entry()] })));
  const cut = check(file(), { previous: before, cutShort: true });
  assert.ok(!cut.ok && /wrote no topics/.test(cut.reason));
  assert.equal(saved(check(file(), { previous: before })).pending.length, 0);
});

test("isOverdue follows the precision of the expected time", () => {
  const at = (expected_at: string | null, expected_precision: string | null) => isOverdue(entry({ expected_at, expected_precision }), NOW);
  assert.equal(at("2026-11-05T14:00:00Z", "exact"), true);
  assert.equal(at("2026-11-05T16:00:00Z", "exact"), false);
  assert.equal(at("2026-11-04", "day"), true);
  assert.equal(at("2026-11-05", "day"), false);
  assert.equal(at("2026-11-04", "exact"), true);
  assert.equal(at("2026-11-01", "week"), false);
  assert.equal(at("2026-10-01", "month"), false);
  assert.equal(at("2026-11-01", "unknown"), false);
  assert.equal(at(null, null), false);
});

test("pending entries carry an overdue flag", () => {
  const data = saved(check(file({ pending: [entry({ id: "late-event", expected_at: "2026-11-05T14:00:00Z", expected_precision: "exact" }), entry({ id: "later-event", rank: 2, expected_at: "2026-11-09", expected_precision: "day" })] })));
  assert.deepEqual(data.pending.map((item: Loose) => item.overdue), [true, false]);
});

const resolvedEntry = (o: Loose = {}) => entry({ id: "fed-held", status: "confirmed", resolved_at: "2026-11-05T14:00:00Z", outcome: "Rates held.", outcome_vs_expectation: "as_expected", ...o });

test("resolved entries the agent leaves out stay for 24 hours, then code removes them", () => {
  const before = saved(check(file({ resolved: [resolvedEntry()] }), { collectedAt: new Date("2026-11-05T10:00:00Z") }));
  const within = saved(check(file(), { previous: before, collectedAt: new Date("2026-11-06T09:00:00Z") }));
  assert.deepEqual(ids(within.resolved), ["fed-held"]);
  const after = saved(check(file(), { previous: before, collectedAt: new Date("2026-11-06T10:00:01Z") }));
  assert.deepEqual(after.resolved, []);
  const rewritten = saved(check(file({ resolved: [resolvedEntry()] }), { previous: before, collectedAt: new Date("2026-11-06T10:00:01Z") }));
  assert.deepEqual(rewritten.resolved, []);
});

test("a resolved entry the agent put in dropped is not kept, and one moved from current keeps its first_seen", () => {
  const before = saved(check(file({ resolved: [resolvedEntry()], current: [entry({ id: "war-event", status: "reported" })] }), { collectedAt: new Date("2026-11-05T10:00:00Z") }));
  const dropped = saved(check(file({ dropped: [{ id: "fed-held", reason: "other" }] }), { previous: before }));
  assert.deepEqual(dropped.resolved, []);
  const moved = saved(check(file({ resolved: [resolvedEntry({ id: "war-event" })] }), { previous: before }));
  const item = moved.resolved.find((x: Loose) => x.id === "war-event");
  assert.equal(item.first_seen, "2026-11-05T10:00:00Z");
  assert.equal(item.entered_resolved_at, "2026-11-05T15:00:00Z");
  assert.equal(item.change, "changed");
});

test("resolved is capped at 15, newest first", () => {
  const data = saved(check(file({ resolved: many("done", 17, () => ({ status: "confirmed", resolved_at: "2026-11-05T14:00:00Z", outcome: "Done.", outcome_vs_expectation: "as_expected" })) })));
  assert.equal(data.resolved.length, 15);
});

test("started_at, last_development_at, resolved_at and published_at accept a date alone, occurred_at does not", () => {
  const dated = entry({ id: "dated-event", started_at: "2026-11-05", last_development_at: "2026-11-05T12:00:00Z", evidence: [{ kind: "official_statement", source: "BoE", text: "x", published_at: "2026-11-05", url: "https://example.com/a" }] });
  const data = saved(check(file({ current: [dated], resolved: [resolvedEntry({ id: "decided-event", resolved_at: "2026-11-05" })] })));
  assert.equal(data.current[0].started_at, "2026-11-05");
  assert.equal(data.current[0].evidence[0].published_at, "2026-11-05");
  assert.equal(data.resolved[0].resolved_at, "2026-11-05");
  assert.equal(saved(check(file({ current: [entry({ id: "no-exact-time", occurred_at: "2026-11-05" })] }))).current[0].occurred_at, null);
});

test("an entry carried from a hand-made seed (no run_count) counts the first real run as run 1", () => {
  const seed = file({ pending: [entry({ run_count: null, first_seen: null })] });
  const data = saved(check(file({ pending: [entry()] }), { previous: seed }));
  assert.deepEqual([data.pending[0].run_count, data.pending[0].change, data.pending[0].first_seen], [1, "unchanged", "2026-11-05T15:00:00Z"]);
});

const flag = (entries: Loose[], extra: Loose = {}) => check(file({ breaking: entries }), extra);

test("a verified event from the last 45 minutes is flagged and logged", () => {
  const data = saved(flag([breakingEntry()], { previous: undefined }));
  assert.deepEqual(ids(data.breaking), ["boj-surprise"]);
  assert.deepEqual(data.breaking_log, [{ id: "boj-surprise", flagged_at: "2026-11-05T15:00:00Z", title: "BOJ surprise" }]);
  assert.equal(data.breaking[0].change, "new");
});

test("an empty breaking list becomes null", () => {
  assert.equal(saved(flag([])).breaking, null);
});

const refused = (entries: Loose[], pattern: RegExp, extra: Loose = {}) => {
  const verdict = flag(entries, extra);
  const data = saved(verdict);
  assert.equal(data.breaking, null);
  assert.match((verdict as { summary: string }).summary, pattern);
};

test("an event is not flagged when its time is missing, a date only, in the future, or older than 45 minutes", () => {
  refused([breakingEntry({ occurred_at: null })], /no exact event time/);
  refused([breakingEntry({ occurred_at: "2026-11-05" })], /no exact event time/);
  refused([breakingEntry({ occurred_at: "2026-11-05T15:05:00Z" })], /in the future/);
  refused([breakingEntry({ occurred_at: "2026-11-05T14:14:59Z" })], /older than 45 minutes/);
  assert.equal(saved(flag([breakingEntry({ occurred_at: "2026-11-05T14:15:00Z" })])).breaking.length, 1);
});

test("an event is not flagged unless it is verified: primary, or media with 2 independent sources", () => {
  refused([breakingEntry({ verification: "claimed_unverified" })], /not verified/);
  refused([breakingEntry({ verification: "reported_media", independent_sources: 1 })], /needs 2 independent sources/);
  refused([breakingEntry({ verification: "reported_media", independent_sources: null })], /needs 2 independent sources/);
  assert.equal(saved(flag([breakingEntry({ verification: "reported_media", independent_sources: 2 })])).breaking.length, 1);
});

test("a scheduled, disputed, postponed or cancelled event is not breaking", () => {
  for (const status of ["scheduled", "disputed", "postponed", "cancelled"]) refused([breakingEntry({ status })], new RegExp(`status is ${status}`));
});

test("an event flagged in the last 24 hours is not flagged again, and the log is pruned after 24 hours", () => {
  const log = (flagged_at: string) => ({ id: "boj-surprise", flagged_at, title: "BOJ surprise" });
  const recent = file({ breaking_log: [log("2026-11-05T14:00:00Z")] });
  refused([breakingEntry()], /already flagged/, { previous: recent });
  const again = saved(flag([breakingEntry()], { previous: file({ breaking_log: [log("2026-11-04T14:59:00Z")] }) }));
  assert.deepEqual(ids(again.breaking), ["boj-surprise"]);
  assert.equal(again.breaking_log.length, 1);
  const kept = saved(flag([], { previous: recent }));
  assert.equal(kept.breaking_log.length, 1);
});

test("at most 3 events are flagged, the most material first, and breaking_check is kept", () => {
  const four = [1, 2, 3, 4].map((n) => breakingEntry({ id: `event-${n}`, rank: n, materiality: n }));
  const data = saved(check(file({ breaking: four, breaking_check: [{ event: "BOJ", decision: "flagged", note: null }] })));
  assert.deepEqual(ids(data.breaking), ["event-4", "event-3", "event-2"]);
  assert.equal(data.breaking_log.length, 3);
  assert.equal(data.breaking_check[0].decision, "flagged");
});

test("the saved file has one entry per line and round-trips through the schema", () => {
  const verdict = check(file({ pending: [entry(), entry({ id: "second-event", rank: 2 })] }));
  assert.ok(verdict.ok);
  const lines = verdict.text.split("\n");
  assert.ok(lines.filter((line) => line.startsWith('    {"rank"')).length === 2);
  assert.deepEqual(validate(JSON.parse(verdict.text)), []);
});

test("recentBreaking and dueSoon read the previous snapshot", () => {
  const previous = file({
    breaking_log: [{ id: "a-event", flagged_at: "2026-11-05T12:00:00Z", title: "A" }, { id: "b-event", flagged_at: "2026-11-03T12:00:00Z", title: "B" }],
    pending: [entry({ id: "late-event", expected_at: "2026-11-05T14:00:00Z", expected_precision: "exact" }), entry({ id: "soon-event", expected_at: "2026-11-06T10:00:00Z", expected_precision: "exact" }), entry({ id: "far-event", expected_at: "2026-11-09", expected_precision: "day" })],
  });
  assert.deepEqual(recentBreaking(previous, NOW).map((item) => item.id), ["a-event"]);
  const due = dueSoon(previous, NOW);
  assert.deepEqual([ids(due.overdue), ids(due.soon)], [["late-event"], ["soon-event"]]);
});

test("the kickoff message tells a first run from a later one and lists what to check", () => {
  const first = worldKickoffMessage({ now: NOW, runId: RUN, session: "regular", previous: undefined, ledgerSources: 3, lessons: 2 });
  assert.match(first, /Run id: 2026-11-05_14-40-00/);
  assert.match(first, /Last completed run \(UTC\): none, this is the first run/);
  assert.match(first, /Current snapshot: 0 pending, 0 current, 0 resolved, 0 unverified/);
  assert.match(first, /Limits: pending 8 penny, 8 regular, 5 both; current 5, 5, 5; unverified 8; breaking 3/);
  assert.match(first, /Source ledger: 3 of 30 sources. Lessons: 2 of 10./);
  assert.doesNotMatch(first, /expected time has passed|within the next 24 hours|already flagged/);

  const previous = file({
    as_of: "2026-11-05T14:00:00Z",
    breaking_log: [{ id: "a-event", flagged_at: "2026-11-05T12:00:00Z", title: "A big thing" }],
    pending: [entry({ id: "late-event", title: "Late thing", expected_at: "2026-11-05T14:00:00Z", expected_precision: "exact" }), entry({ id: "soon-event", title: "Soon thing", expected_at: "2026-11-06T10:00:00Z", expected_precision: "exact" })],
  });
  const later = worldKickoffMessage({ now: NOW, runId: RUN, session: "regular", previous, ledgerSources: undefined, lessons: undefined });
  assert.match(later, /Time since the last completed run: 1 hour/);
  assert.match(later, /Current snapshot: 2 pending/);
  assert.match(later, /Pending items whose expected time has passed[^\n]*\n- late-event \| Late thing \| expected 2026-11-05T14:00:00Z/);
  assert.match(later, /expected within the next 24 hours[^\n]*\n- soon-event/);
  assert.match(later, /already flagged in the last 24 hours[^\n]*\n- a-event \| flagged 2026-11-05T12:00:00Z \| A big thing/);
  assert.match(later, /Source ledger: could not be read. Lessons: could not be read./);
});

test("the kickoff lists at most 10 items of each kind", () => {
  const previous = file({ pending: many("late", 14, () => ({ expected_at: "2026-11-05T14:00:00Z", expected_precision: "exact" })) });
  const message = worldKickoffMessage({ now: NOW, runId: RUN, session: "closed", previous, ledgerSources: 1, lessons: 1 });
  assert.equal(message.split("\n").filter((line) => line.startsWith("- late-")).length, 10);
  assert.match(message, /- and 4 more/);
});

test("the wrap-up message names the world file", () => {
  assert.match(worldWrapUpMessage(), /You have 8 minutes to finish/);
  assert.match(worldWrapUpMessage(), /trending-topics\.json/);
});
