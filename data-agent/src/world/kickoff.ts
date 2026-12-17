// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { LEDGER_MAX_SOURCES, LESSONS_MAX, WORLD_CAPS, WRAP_UP_MINUTES } from "../config.ts";
import type { SessionName } from "../schedule.ts";
import { describeGap } from "../sentiment/kickoff.ts";
import type { JsonObject } from "../sentiment/rankings.ts";
import { countSections, dueSoon, recentBreaking } from "./topics.ts";

export interface WorldKickoffInput {
  now: Date;
  runId: string;
  session: SessionName;
  previous: JsonObject | undefined;
  ledgerSources: number | undefined;
  lessons: number | undefined;
}

const MAX_LISTED = 10;
const seconds = (date: Date) => `${date.toISOString().slice(0, 19)}Z`;
const text = (value: unknown) => (typeof value === "string" ? value : "?");

function list(heading: string, items: string[]): string[] {
  if (!items.length) return [];
  const shown = items.slice(0, MAX_LISTED);
  return [heading, ...shown.map((item) => `- ${item}`), ...(items.length > shown.length ? [`- and ${items.length - shown.length} more`] : [])];
}

export function worldKickoffMessage(input: WorldKickoffInput): string {
  const lastAt = typeof input.previous?.as_of === "string" ? input.previous.as_of : undefined;
  const last = lastAt ? Date.parse(lastAt) : Number.NaN;
  const counts = countSections(input.previous);
  const { overdue, soon } = dueSoon(input.previous, input.now);
  const describe = (entry: JsonObject) => `${text(entry.id)} | ${text(entry.title)} | expected ${text(entry.expected_at)}`;
  const flagged = recentBreaking(input.previous, input.now).map((item) => `${item.id} | flagged ${item.flaggedAt} | ${item.title}`);
  const ledger = input.ledgerSources === undefined ? "Source ledger: could not be read." : `Source ledger: ${input.ledgerSources} of ${LEDGER_MAX_SOURCES} sources.`;
  const lessons = input.lessons === undefined ? "Lessons: could not be read." : `Lessons: ${input.lessons} of ${LESSONS_MAX}.`;
  const caps = WORLD_CAPS;
  return [
    `Current time (UTC): ${seconds(input.now)}`,
    `Run id: ${input.runId}`,
    `US market session: ${input.session}`,
    `Last completed run (UTC): ${lastAt ?? "none, this is the first run"}`,
    ...(Number.isNaN(last) ? [] : [`Time since the last completed run: ${describeGap(input.now.getTime() - last)}`]),
    `Current snapshot: ${counts.pending} pending, ${counts.current} current, ${counts.resolved} resolved, ${counts.unverified} unverified.`,
    `Limits: pending ${caps.pending.penny} penny, ${caps.pending.regular} regular, ${caps.pending.both} both; current ${caps.current.penny}, ${caps.current.regular}, ${caps.current.both}; unverified ${caps.unverified}; breaking ${caps.breaking}.`,
    ...list("Pending items whose expected time has passed (check these first):", overdue.map(describe)),
    ...list("Pending items expected within the next 24 hours:", soon.map(describe)),
    ...list("Breaking events already flagged in the last 24 hours (never flag these again; follow-ups are not breaking):", flagged),
    `${ledger} ${lessons}`,
    "Begin your research run now.",
  ].join("\n");
}

export function worldWrapUpMessage(): string {
  return `Time is nearly up. You have ${WRAP_UP_MINUTES} minutes to finish. Stop researching now, write trending-topics.json now as a complete snapshot following your instructions, then update the source ledger and lessons, then reply "done".`;
}
