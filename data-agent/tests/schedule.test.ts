// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { test } from "node:test";
import { etClock, sessionAt } from "../src/schedule.ts";

const at = (iso: string) => new Date(iso);

test("etClock follows daylight saving", () => {
  assert.deepEqual(etClock(at("2026-11-09T11:30:00Z")), { date: "2026-11-09", weekday: 1, secondOfDay: 6.5 * 3600 });
  assert.deepEqual(etClock(at("2026-07-15T10:30:00Z")), { date: "2026-07-15", weekday: 3, secondOfDay: 6.5 * 3600 });
  assert.equal(etClock(at("2026-03-09T10:30:00Z")).secondOfDay, 6.5 * 3600);
  assert.equal(etClock(at("2026-03-08T06:30:00Z")).secondOfDay, 1.5 * 3600);
  assert.equal(etClock(at("2026-11-02T11:30:00Z")).secondOfDay, 6.5 * 3600);
});

test("sessionAt names the sessions in Eastern time and is closed at weekends", () => {
  assert.equal(sessionAt(at("2026-11-09T08:59:59Z")), "closed");
  assert.equal(sessionAt(at("2026-11-09T09:00:00Z")), "pre_market");
  assert.equal(sessionAt(at("2026-11-09T14:29:59Z")), "pre_market");
  assert.equal(sessionAt(at("2026-11-09T14:30:00Z")), "regular");
  assert.equal(sessionAt(at("2026-11-09T20:59:59Z")), "regular");
  assert.equal(sessionAt(at("2026-11-09T21:00:00Z")), "after_hours");
  assert.equal(sessionAt(at("2026-11-10T00:59:59Z")), "after_hours");
  assert.equal(sessionAt(at("2026-11-10T01:00:00Z")), "closed");
  assert.equal(sessionAt(at("2026-11-07T15:00:00Z")), "closed");
});
