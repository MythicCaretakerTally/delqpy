import { LEDGER_MAX_SOURCES, LESSONS_MAX, SIGNALS_PER_KIND, WRAP_UP_MINUTES } from "../config.ts";
import type { BlockedList } from "../db/stocks.ts";
import type { SessionName } from "../schedule.ts";

export interface KickoffInput {
  now: Date;
  runId: string;
  session: SessionName;
  lastCompletedAt: string | undefined;
  penny: number;
  regular: number;
  ledgerSources: number | undefined;
  lessons: number | undefined;
  blocked: BlockedList | undefined;
}

// Models are poor at date arithmetic across a night or a weekend, so the message does it.
export function describeGap(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
  return [days ? unit(days, "day") : "", hours ? unit(hours, "hour") : "", rest || (!days && !hours) ? unit(rest, "minute") : ""].filter(Boolean).join(" ");
}

export function runIdFor(startedAt: Date): string {
  const iso = startedAt.toISOString();
  return `${iso.slice(0, 10)}_${iso.slice(11, 19).replaceAll(":", "-")}`;
}

const seconds = (date: Date) => `${date.toISOString().slice(0, 19)}Z`;

// The tickers our traders cannot buy (the database refuses them). The system prompt says what to do with them; the line repeats the two rules that matter.
function blockedLine(blocked: BlockedList | undefined): string {
  const label = "Tickers our traders cannot buy";
  if (!blocked) return `${label}: could not be read, research as usual.`;
  if (blocked.total === 0) return `${label}: none right now.`;
  const count = blocked.total > blocked.symbols.length ? `newest ${blocked.symbols.length} of ${blocked.total}` : String(blocked.total);
  return `${label} (${count}): ${blocked.symbols.join(", ")}. Do not research, rank or list them. If one is in your previous snapshot, drop it with reason out_of_scope.`;
}

export function kickoffMessage(input: KickoffInput): string {
  const last = input.lastCompletedAt ? Date.parse(input.lastCompletedAt) : Number.NaN;
  const ledger = input.ledgerSources === undefined ? "Source ledger: could not be read." : `Source ledger: ${input.ledgerSources} of ${LEDGER_MAX_SOURCES} sources.`;
  const lessons = input.lessons === undefined ? "Lessons: could not be read." : `Lessons: ${input.lessons} of ${LESSONS_MAX}.`;
  return [
    `Current time (UTC): ${seconds(input.now)}`,
    `Run id: ${input.runId}`,
    `US market session: ${input.session}`,
    `Last completed run (UTC): ${input.lastCompletedAt ?? "none, this is the first run"}`,
    ...(Number.isNaN(last) ? [] : [`Time since the last completed run: ${describeGap(input.now.getTime() - last)}`]),
    `Current snapshot: ${input.penny} penny signals and ${input.regular} regular signals (limit ${SIGNALS_PER_KIND} per kind).`,
    `${ledger} ${lessons}`,
    blockedLine(input.blocked),
    "Begin your research run now.",
  ].join("\n");
}

export function wrapUpMessage(): string {
  return `Time is nearly up. You have ${WRAP_UP_MINUTES} minutes to finish. Stop researching now, write sentiment-rankings.json now as a complete snapshot following your instructions, then update the source ledger and lessons, then reply "done".`;
}
