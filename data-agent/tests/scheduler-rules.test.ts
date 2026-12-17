// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSOCIATION_SPEC, SENTIMENT_SPEC, WORLD_SPEC } from "../src/schedule.ts";
import { backupRules, listingsRules, nextBackupSlot, pruneRules, researcherRules } from "../src/scheduler/rules.ts";
import type { Planned } from "../src/scheduler/rules.ts";
import { addDays, etInstant, etStamp, isWeekdayDate, nextSundayAt, weekdayOf } from "../src/scheduler/time.ts";

// Monday 2026-11-09 is Eastern standard time: 06:30 ET = 11:30Z, 09:00 ET = 14:00Z, 15:30 ET = 20:30Z, 17:30 ET = 22:30Z, 19:30 ET = 00:30Z.
const at = (iso: string) => new Date(iso);
const MIN = 60_000;
const show = (planned: Planned) => `${planned.runAt.toISOString().slice(0, 19)}Z ${planned.kind}`;
const sentiment = researcherRules({ label: "sentiment", spec: SENTIMENT_SPEC });
const world = researcherRules({ label: "world", spec: WORLD_SPEC });
const run = (startedAt: string, endedAt: string) => ({ startedAt: at(startedAt), endedAt: at(endedAt) });

// ---- the Eastern time helpers

test("an Eastern wall time becomes the right UTC instant, in winter, in summer and across both changes", () => {
  assert.equal(etInstant("2026-11-08", "18:00").toISOString(), "2026-11-08T23:00:00.000Z");
  assert.equal(etInstant("2026-07-12", "18:00").toISOString(), "2026-07-12T22:00:00.000Z");
  assert.equal(etInstant("2026-03-08", "01:30").toISOString(), "2026-03-08T06:30:00.000Z", "before the spring change");
  assert.equal(etInstant("2026-03-08", "18:00").toISOString(), "2026-03-08T22:00:00.000Z", "after the spring change");
  assert.equal(etInstant("2026-11-01", "18:00").toISOString(), "2026-11-01T23:00:00.000Z", "after the autumn change");
  assert.equal(etInstant("2026-11-09", "06:15").toISOString(), "2026-11-09T11:15:00.000Z");
});

test("calendar helpers: adding days across a month, weekdays, the next Sunday and the Eastern stamp", () => {
  assert.equal(addDays("2026-11-29", 3), "2026-12-02");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(weekdayOf("2026-11-08"), 0);
  assert.equal(isWeekdayDate("2026-11-08"), false);
  assert.equal(isWeekdayDate("2026-11-09"), true);
  assert.equal(nextSundayAt(at("2026-11-11T15:00:00Z"), "18:00").toISOString(), "2026-11-15T23:00:00.000Z");
  assert.equal(nextSundayAt(at("2026-11-08T22:59:59Z"), "18:00").toISOString(), "2026-11-08T23:00:00.000Z");
  assert.equal(nextSundayAt(at("2026-11-08T23:00:00Z"), "18:00").toISOString(), "2026-11-15T23:00:00.000Z", "strictly after");
  assert.equal(etStamp(at("2026-11-09T14:05:00Z")), "2026-11-09 09:05");
});

// ---- the researchers: the first entry

test("the first entry is the next fixed slot, or the window if it is open or opens before the next slot", () => {
  assert.equal(show(sentiment.initial(at("2026-11-07T15:00:00Z"))), "2026-11-09T11:30:00Z slot", "Saturday: Monday's first slot");
  assert.equal(show(sentiment.initial(at("2026-11-09T05:00:00Z"))), "2026-11-09T11:30:00Z slot");
  assert.equal(show(sentiment.initial(at("2026-11-09T11:30:00Z"))), "2026-11-09T11:30:00Z slot", "a slot exactly now");
  assert.equal(show(sentiment.initial(at("2026-11-09T11:30:01Z"))), "2026-11-09T13:00:00Z slot", "the 06:30 slot is missed");
  assert.equal(show(sentiment.initial(at("2026-11-09T13:30:00Z"))), "2026-11-09T14:00:00Z window", "opens at 09:00");
  assert.equal(show(sentiment.initial(at("2026-11-09T14:00:00Z"))), "2026-11-09T14:00:00Z window");
  assert.equal(show(sentiment.initial(at("2026-11-09T16:00:00Z"))), "2026-11-09T16:00:00Z window", "inside the window: start at once");
  assert.equal(show(sentiment.initial(at("2026-11-09T20:29:59Z"))), "2026-11-09T20:29:59Z window");
  assert.equal(show(sentiment.initial(at("2026-11-09T20:30:00Z"))), "2026-11-09T22:30:00Z slot", "no window run from 15:30");
  assert.equal(show(sentiment.initial(at("2026-11-09T23:00:00Z"))), "2026-11-10T00:30:00Z slot");
  assert.equal(show(sentiment.initial(at("2026-11-14T01:00:00Z"))), "2026-11-16T11:30:00Z slot", "Friday after the last slot: Monday");
});

test("the world researcher has its own slots", () => {
  assert.equal(show(world.initial(at("2026-11-09T05:00:00Z"))), "2026-11-09T11:15:00Z slot");
  assert.equal(show(world.initial(at("2026-11-09T11:16:00Z"))), "2026-11-09T12:45:00Z slot");
  assert.equal(show(world.initial(at("2026-11-09T21:00:00Z"))), "2026-11-09T22:15:00Z slot");
  assert.equal(show(world.initial(at("2026-11-09T23:00:00Z"))), "2026-11-10T00:15:00Z slot");
});

// ---- the researchers: the entry after a run

test("in the window the next run waits 5 minutes (sentiment) or 10 minutes (world) from the run's END", () => {
  assert.equal(show(sentiment.after(run("2026-11-09T14:00:00Z", "2026-11-09T14:12:00Z"))), "2026-11-09T14:17:00Z window");
  assert.equal(show(world.after(run("2026-11-09T14:00:00Z", "2026-11-09T14:12:00Z"))), "2026-11-09T14:22:00Z window");
  assert.equal(show(sentiment.after(run("2026-11-09T14:00:00Z", "2026-11-09T14:30:00Z"))), "2026-11-09T14:35:00Z window", "counted from the end, not the start");
});

test("a run that ends after 15:30 minus the gap starts no more window runs that day", () => {
  assert.equal(show(sentiment.after(run("2026-11-09T20:15:00Z", "2026-11-09T20:28:00Z"))), "2026-11-09T22:30:00Z slot");
  assert.equal(show(sentiment.after(run("2026-11-09T20:15:00Z", "2026-11-09T20:25:00Z"))), "2026-11-09T22:30:00Z slot", "20:30 is not before 20:30");
  assert.equal(show(sentiment.after(run("2026-11-09T20:15:00Z", "2026-11-09T20:24:59Z"))), "2026-11-09T20:29:59Z window");
});

test("after a slot run the next entry is the earlier of the next slot and the window", () => {
  assert.equal(show(sentiment.after(run("2026-11-09T11:30:00Z", "2026-11-09T11:50:00Z"))), "2026-11-09T13:00:00Z slot");
  assert.equal(show(sentiment.after(run("2026-11-09T13:00:00Z", "2026-11-09T13:50:00Z"))), "2026-11-09T14:00:00Z window", "the window opens at 09:00 sharp");
  assert.equal(show(sentiment.after(run("2026-11-09T13:00:00Z", "2026-11-09T14:10:00Z"))), "2026-11-09T14:15:00Z window", "a long slot run delays the window by the gap");
  assert.equal(show(sentiment.after(run("2026-11-09T22:30:00Z", "2026-11-09T22:50:00Z"))), "2026-11-10T00:30:00Z slot");
  assert.equal(show(sentiment.after(run("2026-11-10T00:30:00Z", "2026-11-10T00:55:00Z"))), "2026-11-10T11:30:00Z slot", "after the last slot of the day");
});

test("a slot that came due during a run is still pending when it ends", () => {
  assert.equal(show(sentiment.after(run("2026-11-09T22:20:00Z", "2026-11-09T22:50:00Z"))), "2026-11-09T22:30:00Z slot", "17:30 fell inside 17:20 to 17:50");
  assert.equal(show(world.after(run("2026-11-09T12:40:00Z", "2026-11-09T13:05:00Z"))), "2026-11-09T12:45:00Z slot");
});

test("nothing is planned for a weekend: after Friday's last run the next entry is Monday's first slot", () => {
  assert.equal(show(sentiment.after(run("2026-11-14T00:30:00Z", "2026-11-14T00:50:00Z"))), "2026-11-16T11:30:00Z slot");
  assert.equal(show(world.after(run("2026-11-14T00:15:00Z", "2026-11-14T00:40:00Z"))), "2026-11-16T11:15:00Z slot");
});

test("the schedule follows Eastern daylight time in summer and across the March change", () => {
  assert.equal(show(sentiment.initial(at("2026-07-15T10:00:00Z"))), "2026-07-15T10:30:00Z slot", "06:30 EDT");
  assert.equal(show(sentiment.initial(at("2026-07-15T12:30:00Z"))), "2026-07-15T13:00:00Z window", "09:00 EDT");
  assert.equal(show(sentiment.after(run("2026-07-15T17:00:00Z", "2026-07-15T17:10:00Z"))), "2026-07-15T17:15:00Z window");
  assert.equal(show(sentiment.initial(at("2026-07-15T19:29:59Z"))), "2026-07-15T19:29:59Z window", "15:29:59 EDT is inside the window");
  assert.equal(show(sentiment.initial(at("2026-07-15T19:30:00Z"))), "2026-07-15T21:30:00Z slot", "15:30 EDT: the window is closed, 17:30 EDT is next");
  assert.equal(show(sentiment.after(run("2026-03-07T00:30:00Z", "2026-03-07T00:50:00Z"))), "2026-03-09T10:30:00Z slot", "Friday 19:30 EST, then Monday 06:30 EDT");
  assert.equal(show(world.initial(at("2026-03-09T09:00:00Z"))), "2026-03-09T10:15:00Z slot");
});

// ---- the researchers: what is due

test("an entry that is not yet due waits, and a start within a minute of the last start waits", () => {
  const slot = { runAt: at("2026-11-09T11:30:00Z"), kind: "slot" as const };
  assert.deepEqual(sentiment.due(slot, at("2026-11-09T11:29:59Z")), { action: "wait" });
  assert.deepEqual(sentiment.due(slot, at("2026-11-09T11:30:00Z")), { action: "start" });
  assert.deepEqual(sentiment.due({ ...slot, lastStartedAt: at("2026-11-09T11:30:00Z") }, at("2026-11-09T11:30:30Z")), { action: "wait" });
  assert.deepEqual(sentiment.due({ ...slot, lastStartedAt: at("2026-11-09T11:29:00Z") }, at("2026-11-09T11:30:00Z")), { action: "start" });
});

test("a fixed slot still runs up to 30 minutes late and is skipped, with an error, after that", () => {
  const slot = { runAt: at("2026-11-09T11:30:00Z"), kind: "slot" as const };
  assert.deepEqual(sentiment.due(slot, at("2026-11-09T11:59:59Z")), { action: "start" });
  assert.deepEqual(sentiment.due(slot, at("2026-11-09T12:00:00Z")), { action: "start" }, "exactly 30 minutes late");
  const late = sentiment.due(slot, at("2026-11-09T12:01:00Z"));
  assert.equal(late.action, "skip");
  if (late.action === "skip") {
    assert.equal(late.error, "sentiment slot 06:30 ET skipped: 31 min late, grace 30 min");
    assert.equal(show(late.next), "2026-11-09T13:00:00Z slot", "the entry moves to the next slot");
  }
});

test("a skipped slot that leaves the window open starts a window run at once", () => {
  const slot = { runAt: at("2026-11-09T13:00:00Z"), kind: "slot" as const };
  const late = world.due({ runAt: at("2026-11-09T12:45:00Z"), kind: "slot" }, at("2026-11-09T14:30:00Z"));
  assert.equal(late.action, "skip");
  if (late.action === "skip") assert.equal(show(late.next), "2026-11-09T14:30:00Z window");
  assert.equal(slot.kind, "slot");
});

test("a window entry runs while the window is open and moves on silently when it is not", () => {
  const window = { runAt: at("2026-11-09T20:20:00Z"), kind: "window" as const };
  assert.deepEqual(sentiment.due(window, at("2026-11-09T20:29:59Z")), { action: "start" });
  const closed = sentiment.due(window, at("2026-11-09T20:30:00Z"));
  assert.equal(closed.action, "skip");
  if (closed.action === "skip") {
    assert.equal(closed.error, undefined, "no error: a window simply ends");
    assert.equal(show(closed.next), "2026-11-09T22:30:00Z slot");
  }
  const overnight = sentiment.due({ runAt: at("2026-11-09T20:00:00Z"), kind: "window" }, at("2026-11-10T12:00:00Z"));
  assert.equal(overnight.action, "skip");
  if (overnight.action === "skip") assert.equal(show(overnight.next), "2026-11-10T13:00:00Z slot", "07:00 ET Tuesday: the 08:00 slot is next");
  const weekend = sentiment.due({ runAt: at("2026-11-13T20:00:00Z"), kind: "window" }, at("2026-11-14T16:00:00Z"));
  assert.equal(weekend.action, "skip");
});

test("the gap survives a restart: an entry saved after a run still waits out the gap", () => {
  const saved = sentiment.after(run("2026-11-09T14:00:00Z", "2026-11-09T14:12:00Z"));
  const entry = { runAt: saved.runAt, kind: saved.kind };
  assert.deepEqual(sentiment.due(entry, at("2026-11-09T14:14:00Z")), { action: "wait" }, "a restart at 14:14 does not start early");
  assert.deepEqual(sentiment.due(entry, at("2026-11-09T14:17:00Z")), { action: "start" });
});

test("a day that is not a trading day can be excluded: the hook the holiday calendar will use", () => {
  const closedMonday = researcherRules({ label: "sentiment", spec: SENTIMENT_SPEC, isTradingDay: (date) => isWeekdayDate(date) && date !== "2026-11-09" });
  assert.equal(show(closedMonday.initial(at("2026-11-09T05:00:00Z"))), "2026-11-10T11:30:00Z slot");
  assert.equal(show(closedMonday.after(run("2026-11-07T00:30:00Z", "2026-11-07T00:50:00Z"))), "2026-11-10T11:30:00Z slot");
});

// ---- the database backup

test("backup slots are the UTC hours 00, 06, 12 and 18, strictly after the moment given", () => {
  assert.equal(nextBackupSlot(at("2026-11-06T00:00:00Z")).toISOString(), "2026-11-06T06:00:00.000Z");
  assert.equal(nextBackupSlot(at("2026-11-06T05:59:59Z")).toISOString(), "2026-11-06T06:00:00.000Z");
  assert.equal(nextBackupSlot(at("2026-11-06T17:59:59Z")).toISOString(), "2026-11-06T18:00:00.000Z");
  assert.equal(nextBackupSlot(at("2026-11-06T18:00:00Z")).toISOString(), "2026-11-07T00:00:00.000Z");
  assert.equal(nextBackupSlot(at("2026-12-31T20:00:00Z")).toISOString(), "2027-01-01T00:00:00.000Z");
});

test("the backup runs at every slot, weekends included, and makes up a missed one at once however late", () => {
  const rules = backupRules();
  assert.equal(show(rules.initial(at("2026-11-07T13:00:00Z"))), "2026-11-07T18:00:00Z slot");
  assert.equal(show(rules.after(run("2026-11-08T12:00:03Z", "2026-11-08T12:00:20Z"))), "2026-11-08T18:00:00Z slot");
  assert.equal(show(rules.after(run("2026-11-08T13:30:00Z", "2026-11-08T13:30:20Z"))), "2026-11-08T18:00:00Z slot", "a catch-up run at 13:30 for the 12:00 slot");
  const entry = { runAt: at("2026-11-08T12:00:00Z"), kind: "slot" as const };
  assert.deepEqual(rules.due(entry, at("2026-11-08T11:59:59Z")), { action: "wait" });
  assert.deepEqual(rules.due(entry, at("2026-11-08T12:00:00Z")), { action: "start" });
  assert.deepEqual(rules.due(entry, at("2026-11-11T09:00:00Z")), { action: "start" }, "three days late still runs");
});

// ---- the symbol lists

test("the lists: refresh now when the cache is missing or 20 hours old, otherwise 24 hours after the oldest file", () => {
  const now = at("2026-11-07T20:00:00Z");
  const fresh = listingsRules({ oldestFetchMs: () => now.getTime() - 10 * 60 * MIN });
  assert.equal(show(fresh.initial(now)), "2026-11-08T10:00:00Z periodic", "10 hours old: due in 14 hours");
  assert.equal(show(listingsRules({ oldestFetchMs: () => now.getTime() - (20 * 60 * MIN - 1) }).initial(now)), "2026-11-08T00:00:00Z periodic", "just under 20 hours old keeps the cache");
  assert.equal(show(listingsRules({ oldestFetchMs: () => now.getTime() - 20 * 60 * MIN }).initial(now)), "2026-11-07T20:00:00Z periodic", "exactly 20 hours: now");
  assert.equal(show(listingsRules({ oldestFetchMs: () => undefined }).initial(now)), "2026-11-07T20:00:00Z periodic", "no cache: now");
});

test("the lists: 24 hours after a success, then 10, 30 and 60 minutes after failures, and hourly after that", () => {
  const rules = listingsRules({ oldestFetchMs: () => undefined });
  assert.equal(show(rules.after(run("2026-11-07T20:00:00Z", "2026-11-07T20:00:05Z"))), "2026-11-08T20:00:05Z periodic");
  const now = at("2026-11-08T20:00:00Z");
  assert.deepEqual([1, 2, 3, 4, 9].map((failures) => (rules.retry(failures, now).runAt.getTime() - now.getTime()) / MIN), [10, 30, 60, 60, 60]);
  const entry = { runAt: at("2026-11-08T20:00:00Z"), kind: "periodic" as const };
  assert.deepEqual(rules.due(entry, at("2026-11-08T19:59:59Z")), { action: "wait" });
  assert.deepEqual(rules.due(entry, at("2026-11-09T20:00:00Z")), { action: "start" });
});

// ---- the blacklist cleanup

test("the cleanup is planned for the coming Sunday 18:00 Eastern, never for now, and never twice in one Sunday", () => {
  const rules = pruneRules();
  assert.equal(show(rules.initial(at("2026-11-11T15:00:00Z"))), "2026-11-15T23:00:00Z periodic", "a Wednesday start waits for Sunday");
  assert.equal(show(rules.initial(at("2026-11-08T22:59:59Z"))), "2026-11-08T23:00:00Z periodic", "Sunday just before 18:00");
  assert.equal(show(rules.initial(at("2026-11-08T23:30:00Z"))), "2026-11-15T23:00:00Z periodic", "Sunday evening: next week");
  assert.equal(show(rules.after(run("2026-11-08T23:00:00Z", "2026-11-08T23:00:02Z"))), "2026-11-15T23:00:00Z periodic");
  assert.equal(show(rules.retry(1, at("2026-11-08T23:00:02Z"))), "2026-11-08T23:10:02Z periodic", "a failure retries in 10 minutes");
});

test("the cleanup follows daylight saving, and runs when overdue at the next start", () => {
  const rules = pruneRules();
  assert.equal(show(rules.initial(at("2026-07-08T15:00:00Z"))), "2026-07-12T22:00:00Z periodic", "18:00 EDT");
  assert.equal(show(rules.initial(at("2026-03-04T15:00:00Z"))), "2026-03-08T22:00:00Z periodic", "the Sunday the clocks change: 18:00 EDT");
  assert.equal(show(rules.initial(at("2026-02-25T15:00:00Z"))), "2026-03-01T23:00:00Z periodic", "18:00 EST");
  const entry = { runAt: at("2026-11-08T23:00:00Z"), kind: "periodic" as const };
  assert.deepEqual(rules.due(entry, at("2026-11-08T22:59:59Z")), { action: "wait" });
  assert.deepEqual(rules.due(entry, at("2026-11-11T15:00:00Z")), { action: "start" }, "a Sunday missed while the service was off");
});

// ---- the associator's passes: two fixed slots (10:30 and 13:30 ET) on trading days, no window

test("the associator plans only the 10:30 and 13:30 slots on weekdays, never a window", () => {
  const rules = researcherRules({ label: "association", spec: ASSOCIATION_SPEC });
  assert.deepEqual(ASSOCIATION_SPEC.fixedSlots, ["10:30", "13:30"]);
  assert.equal(show(rules.initial(at("2026-11-07T15:00:00Z"))), "2026-11-09T15:30:00Z slot", "Saturday: Monday 10:30 ET");
  assert.equal(show(rules.initial(at("2026-11-09T14:00:00Z"))), "2026-11-09T15:30:00Z slot", "Monday 09:00 ET: 10:30 today");
  assert.equal(show(rules.initial(at("2026-11-09T16:00:00Z"))), "2026-11-09T18:30:00Z slot", "Monday 11:00 ET: 13:30 today");
  assert.equal(show(rules.initial(at("2026-11-09T19:00:00Z"))), "2026-11-10T15:30:00Z slot", "Monday 14:00 ET: Tuesday 10:30");
  // After a pass the next entry is the next slot after its start, however long it took, and never a window time.
  assert.equal(show(rules.after(run("2026-11-09T15:30:02Z", "2026-11-09T15:34:00Z"))), "2026-11-09T18:30:00Z slot");
  assert.equal(show(rules.after(run("2026-11-09T18:30:02Z", "2026-11-09T18:36:00Z"))), "2026-11-10T15:30:00Z slot");
  assert.equal(show(rules.after(run("2026-11-13T18:30:02Z", "2026-11-13T18:36:00Z"))), "2026-11-16T15:30:00Z slot", "Friday 13:30: Monday 10:30");
  for (let hour = 0; hour < 24; hour++) {
    const planned = rules.initial(at(`2026-11-10T${String(hour).padStart(2, "0")}:00:00Z`));
    assert.equal(planned.kind, "slot", `a Tuesday ${hour}:00Z start plans a slot`);
  }
});

test("the associator's slot starts within its grace and is skipped when later; the slots follow daylight saving", () => {
  const rules = researcherRules({ label: "association", spec: ASSOCIATION_SPEC });
  const entry = { runAt: at("2026-11-09T15:30:00Z"), kind: "slot" as const };
  assert.deepEqual(rules.due(entry, at("2026-11-09T15:29:59Z")), { action: "wait" });
  assert.deepEqual(rules.due(entry, at("2026-11-09T15:30:00Z")), { action: "start" });
  assert.deepEqual(rules.due(entry, at("2026-11-09T15:59:59Z")), { action: "start" }, "29 minutes late is still inside the 30-minute grace");
  const late = rules.due(entry, at("2026-11-09T16:10:00Z"));
  assert.equal(late.action, "skip");
  if (late.action === "skip") {
    assert.equal(show(late.next), "2026-11-09T18:30:00Z slot", "the next slot is 13:30");
    assert.match(late.error ?? "", /association slot 10:30 ET skipped: 40 min late/);
  }
  assert.equal(show(rules.initial(at("2026-07-12T15:00:00Z"))), "2026-07-13T14:30:00Z slot", "Monday in summer: 10:30 EDT");
  assert.equal(show(rules.initial(at("2026-07-13T15:00:00Z"))), "2026-07-13T17:30:00Z slot", "13:30 EDT");
});

// ---- the stock cleanup: the backup rules with its own UTC hours (10:00, 16:00 and 22:00)

test("the cleanup plans 10:00, 16:00 and 22:00 UTC every day, never now, and makes up a missed slot at once", () => {
  const rules = backupRules([10, 16, 22]);
  assert.equal(show(rules.initial(at("2026-11-10T09:00:00Z"))), "2026-11-10T10:00:00Z slot");
  assert.equal(show(rules.initial(at("2026-11-10T10:00:00Z"))), "2026-11-10T16:00:00Z slot", "strictly after");
  assert.equal(show(rules.initial(at("2026-11-10T22:30:00Z"))), "2026-11-11T10:00:00Z slot");
  assert.equal(show(rules.after(run("2026-11-10T16:00:01Z", "2026-11-10T16:00:03Z"))), "2026-11-10T22:00:00Z slot");
  assert.equal(show(rules.after(run("2026-11-14T22:00:01Z", "2026-11-14T22:00:03Z"))), "2026-11-15T10:00:00Z slot", "weekends are not skipped: the rule counts runs, not days");
  const entry = { runAt: at("2026-11-10T10:00:00Z"), kind: "slot" as const };
  assert.deepEqual(rules.due(entry, at("2026-11-10T09:59:59Z")), { action: "wait" });
  assert.deepEqual(rules.due(entry, at("2026-11-10T10:00:00Z")), { action: "start" });
  assert.deepEqual(rules.due(entry, at("2026-11-10T23:00:00Z")), { action: "start" }, "hours late, it still runs");
  assert.equal(show(rules.after(run("2026-11-10T23:00:00Z", "2026-11-10T23:00:02Z"))), "2026-11-11T10:00:00Z slot", "one late run covers every missed slot");
});
