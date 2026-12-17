// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { etClock } from "../schedule.ts";

// Eastern calendar dates are "YYYY-MM-DD" strings. These helpers turn Eastern wall times into UTC instants and walk the calendar.
// The fixed Eastern times used by the schedule (06:15 to 19:30, Sunday 18:00) are never inside a daylight saving change.

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;

export const hhmmSeconds = (clock: string): number => {
  const [hours, minutes] = clock.split(":").map(Number);
  return (hours ?? 0) * 3600 + (minutes ?? 0) * 60;
};

// The UTC instant of an Eastern wall time on an Eastern calendar date. Starts from the standard-time offset and corrects by what the clock shows.
export function etInstant(date: string, hhmm: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const [hours, minutes] = hhmm.split(":").map(Number);
  const wall = Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1, hours ?? 0, minutes ?? 0);
  let guess = wall + 5 * HOUR_MS;
  for (let i = 0; i < 3; i++) {
    const shown = etClock(new Date(guess));
    const shownWall = Date.parse(`${shown.date}T00:00:00Z`) + shown.secondOfDay * 1000;
    if (shownWall === wall) break;
    guess += wall - shownWall;
  }
  return new Date(guess);
}

export function addDays(date: string, days: number): string {
  const at = new Date(`${date}T12:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

export const weekdayOf = (date: string): number => new Date(`${date}T12:00:00Z`).getUTCDay();

// The trading-day check the schedule rules use. Weekdays for now; a market holiday and early-close calendar plugs in here later.
export const isWeekdayDate = (date: string): boolean => {
  const weekday = weekdayOf(date);
  return weekday >= 1 && weekday <= 5;
};

// The next Sunday at the given Eastern time that is strictly after the moment given.
export function nextSundayAt(after: Date, hhmm: string): Date {
  let date = etClock(after).date;
  for (let i = 0; i < 9; i++, date = addDays(date, 1)) {
    if (weekdayOf(date) !== 0) continue;
    const at = etInstant(date, hhmm);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error("no Sunday found in the next 9 days");
}

// "2026-11-09 09:00" in Eastern time, for messages.
export function etStamp(at: Date): string {
  const clock = etClock(at);
  const minutes = Math.floor(clock.secondOfDay / 60);
  return `${clock.date} ${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
