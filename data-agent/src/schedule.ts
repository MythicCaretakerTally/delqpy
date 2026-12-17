// free signals: https://194-242-56-10.sslip.io/m/gh
import {
  ASSOCIATION_FIXED_SLOTS,
  SENTIMENT_FIXED_SLOTS,
  SENTIMENT_WINDOW_END,
  SENTIMENT_WINDOW_GAP_MS,
  SENTIMENT_WINDOW_START,
  TIME_ZONE,
  WORLD_FIXED_SLOTS,
  WORLD_WINDOW_END,
  WORLD_WINDOW_GAP_MS,
  WORLD_WINDOW_START,
} from "./config.ts";

export type SessionName = "pre_market" | "regular" | "after_hours" | "closed";

export interface EtClock {
  date: string;
  weekday: number;
  secondOfDay: number;
}

// windowGapMs: how long after the previous run ENDED the window may start the next one (0 = straight away).
export interface ScheduleSpec {
  fixedSlots: string[];
  windowStart: string;
  windowEnd: string;
  windowGapMs: number;
}

// The associator's passes are fixed slots only: a window that starts and ends at the same time never opens.
export const ASSOCIATION_SPEC: ScheduleSpec = { fixedSlots: ASSOCIATION_FIXED_SLOTS, windowStart: "00:00", windowEnd: "00:00", windowGapMs: 0 };

export const SENTIMENT_SPEC: ScheduleSpec = { fixedSlots: SENTIMENT_FIXED_SLOTS, windowStart: SENTIMENT_WINDOW_START, windowEnd: SENTIMENT_WINDOW_END, windowGapMs: SENTIMENT_WINDOW_GAP_MS };
export const WORLD_SPEC: ScheduleSpec = { fixedSlots: WORLD_FIXED_SLOTS, windowStart: WORLD_WINDOW_START, windowEnd: WORLD_WINDOW_END, windowGapMs: WORLD_WINDOW_GAP_MS };

const formatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const seconds = (clock: string) => {
  const [hours, minutes] = clock.split(":").map(Number);
  return (hours ?? 0) * 3600 + (minutes ?? 0) * 60;
};

const isWeekday = (clock: EtClock) => clock.weekday >= 1 && clock.weekday <= 5;

export function etClock(now: Date): EtClock {
  const parts = Object.fromEntries(formatter.formatToParts(now).map((part) => [part.type, part.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: WEEKDAYS[parts.weekday ?? ""] ?? 0,
    secondOfDay: Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second),
  };
}

export function sessionAt(now: Date): SessionName {
  const clock = etClock(now);
  if (!isWeekday(clock)) return "closed";
  const second = clock.secondOfDay;
  if (second >= seconds("04:00") && second < seconds("09:30")) return "pre_market";
  if (second >= seconds("09:30") && second < seconds("16:00")) return "regular";
  if (second >= seconds("16:00") && second < seconds("20:00")) return "after_hours";
  return "closed";
}
