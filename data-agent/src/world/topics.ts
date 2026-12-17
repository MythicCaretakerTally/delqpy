// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import {
  BREAKING_FUTURE_TOLERANCE_MS,
  BREAKING_LOG_RETENTION_MS,
  BREAKING_MIN_INDEPENDENT_SOURCES,
  BREAKING_WINDOW_MS,
  RESOLVED_RETENTION_MS,
  WORLD_CAPS,
} from "../config.ts";
import type { AgentCheckInput, CheckVerdict } from "../cycle.ts";
import { emptyStats, isObject, parseRankings, repairToSchema } from "../sentiment/rankings.ts";
import type { CleanupStats, Json, JsonObject } from "../sentiment/rankings.ts";

export const parseTopics = parseRankings;

const SECTIONS = ["pending", "current", "resolved", "unverified"] as const;
const LIST_KEYS = ["breaking", ...SECTIONS] as const;
const BUCKETS = ["penny", "regular", "both"] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const CODE_FIELDS = ["first_seen", "last_seen", "run_count", "change", "overdue", "held", "entered_resolved_at"] as const;

export interface WorldStats extends CleanupStats {
  expired: number;
  kept: number;
}

const iso = (date: Date) => `${date.toISOString().slice(0, 19)}Z`;
const numberOr = (value: Json | undefined, fallback: number) => (typeof value === "number" ? value : fallback);
const timeOf = (value: Json | undefined): number | undefined => {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? undefined : ms;
};

export function entriesOf(data: JsonObject | undefined, key: string): JsonObject[] {
  const list = data?.[key];
  return Array.isArray(list) ? list.filter(isObject) : [];
}

const idOf = (entry: JsonObject) => (typeof entry.id === "string" ? entry.id : undefined);

function hasChannel(entry: JsonObject): boolean {
  const channel = entry.channel;
  return isObject(channel) && Object.values(channel).some((list) => Array.isArray(list) && list.length > 0);
}

export function isOverdue(entry: JsonObject, now: Date): boolean {
  const expected = typeof entry.expected_at === "string" ? entry.expected_at : undefined;
  if (!expected) return false;
  const dateOnly = !expected.includes("T");
  const precision = entry.expected_precision;
  if (precision === "exact" && !dateOnly) return Date.parse(expected) < now.getTime();
  if (precision === "exact" || precision === "day") return Date.parse(expected.slice(0, 10)) + DAY_MS < now.getTime();
  return false;
}

// Entries the next run should look at first: overdue ones, and those due within a day.
export function dueSoon(previous: JsonObject | undefined, now: Date): { overdue: JsonObject[]; soon: JsonObject[] } {
  const overdue: JsonObject[] = [];
  const soon: JsonObject[] = [];
  for (const entry of entriesOf(previous, "pending")) {
    if (isOverdue(entry, now)) {
      overdue.push(entry);
      continue;
    }
    const expected = typeof entry.expected_at === "string" ? Date.parse(entry.expected_at.includes("T") ? entry.expected_at : `${entry.expected_at}T00:00:00Z`) : Number.NaN;
    if (!Number.isNaN(expected) && expected >= now.getTime() && expected - now.getTime() <= DAY_MS) soon.push(entry);
  }
  return { overdue, soon };
}

export function recentBreaking(previous: JsonObject | undefined, now: Date): { id: string; title: string; flaggedAt: string }[] {
  return entriesOf(previous, "breaking_log").flatMap((item) => {
    const at = timeOf(item.flagged_at);
    const id = idOf(item);
    if (at === undefined || id === undefined || now.getTime() - at > BREAKING_LOG_RETENTION_MS) return [];
    return [{ id, title: typeof item.title === "string" ? item.title : "", flaggedAt: String(item.flagged_at) }];
  });
}

export function countSections(data: JsonObject | undefined): { pending: number; current: number; resolved: number; unverified: number } {
  return { pending: entriesOf(data, "pending").length, current: entriesOf(data, "current").length, resolved: entriesOf(data, "resolved").length, unverified: entriesOf(data, "unverified").length };
}

function prepare(raw: JsonObject, stats: CleanupStats): JsonObject {
  const prepared: JsonObject = { ...raw, breaking_log: [] };
  const seen = new Set<string>();
  for (const key of ["resolved", "current", "pending", "unverified"] as const) {
    const list = raw[key];
    if (!Array.isArray(list)) continue;
    prepared[key] = list.flatMap((item): Json[] => {
      if (!isObject(item)) return [item];
      const id = idOf(item);
      if (id !== undefined) {
        if (seen.has(id)) {
          stats.dropped++;
          return [];
        }
        seen.add(id);
      }
      if (!hasChannel(item)) {
        stats.dropped++;
        return [];
      }
      if (key === "resolved" && (typeof item.outcome !== "string" || typeof item.resolved_at !== "string")) {
        stats.dropped++;
        return [];
      }
      return [{ ...item, held: null, entered_resolved_at: null, first_seen: null, last_seen: null, run_count: null, change: null, overdue: null }];
    });
  }
  if (Array.isArray(raw.breaking)) {
    const breaking = raw.breaking.filter(isObject).map((item) => ({ ...item, held: null, entered_resolved_at: null, first_seen: null, last_seen: null, run_count: null, change: null, overdue: null }));
    prepared.breaking = breaking.length ? breaking : null;
  }
  return prepared;
}

function breakingProblem(entry: JsonObject, collectedAt: Date, flagged: Set<string>): string | undefined {
  const id = idOf(entry) ?? "?";
  if (flagged.has(id)) return `${id}: already flagged`;
  const occurred = timeOf(entry.occurred_at);
  if (occurred === undefined) return `${id}: no exact event time`;
  if (occurred > collectedAt.getTime() + BREAKING_FUTURE_TOLERANCE_MS) return `${id}: event time is in the future`;
  if (collectedAt.getTime() - occurred > BREAKING_WINDOW_MS) return `${id}: event is older than 45 minutes`;
  if (entry.status !== "confirmed" && entry.status !== "reported") return `${id}: status is ${String(entry.status)}`;
  if (entry.verification === "claimed_unverified") return `${id}: not verified`;
  if (entry.verification === "reported_media" && numberOr(entry.independent_sources, 0) < BREAKING_MIN_INDEPENDENT_SOURCES) return `${id}: needs ${BREAKING_MIN_INDEPENDENT_SOURCES} independent sources`;
  return undefined;
}

function pruneLog(previous: JsonObject | undefined, collectedAt: Date): JsonObject[] {
  return entriesOf(previous, "breaking_log")
    .filter((item) => {
      const at = timeOf(item.flagged_at);
      return at !== undefined && collectedAt.getTime() - at <= BREAKING_LOG_RETENTION_MS;
    })
    .slice(-40);
}

function applyBreaking(data: JsonObject, previous: JsonObject | undefined, collectedAt: Date): string[] {
  const log = pruneLog(previous, collectedAt);
  const flagged = new Set(log.map((item) => idOf(item) ?? ""));
  const notes: string[] = [];
  const kept: JsonObject[] = [];
  for (const entry of entriesOf(data, "breaking")) {
    const problem = breakingProblem(entry, collectedAt, flagged);
    if (problem) {
      notes.push(problem);
      continue;
    }
    kept.push(entry);
    flagged.add(idOf(entry) ?? "");
  }
  kept.sort((a, b) => numberOr(b.materiality, 0) - numberOr(a.materiality, 0));
  const top = kept.slice(0, WORLD_CAPS.breaking);
  for (const entry of top) log.push({ id: idOf(entry) ?? "", flagged_at: iso(collectedAt), title: typeof entry.title === "string" ? entry.title.slice(0, 100) : "" });
  data.breaking = top.length ? top : null;
  data.breaking_log = log;
  return notes;
}

function previousById(previous: JsonObject | undefined): Map<string, { section: string; entry: JsonObject }> {
  const map = new Map<string, { section: string; entry: JsonObject }>();
  for (const section of SECTIONS) for (const entry of entriesOf(previous, section)) if (idOf(entry) !== undefined && !map.has(idOf(entry)!)) map.set(idOf(entry)!, { section, entry });
  return map;
}

function renumber(list: JsonObject[]): JsonObject[] {
  return list
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => numberOr(a.entry.rank, Number.POSITIVE_INFINITY) - numberOr(b.entry.rank, Number.POSITIVE_INFINITY) || a.index - b.index)
    .map(({ entry }, index) => ({ ...entry, rank: index + 1 }));
}

// Weakest first: lowest materiality, then least recently seen (new entries count as just seen), then lowest rank.
function weakestFirst(lastSeen: (entry: JsonObject) => number) {
  return (a: JsonObject, b: JsonObject) => numberOr(a.materiality, 0) - numberOr(b.materiality, 0) || lastSeen(a) - lastSeen(b) || numberOr(b.rank, 0) - numberOr(a.rank, 0);
}

function capSections(data: JsonObject, stats: CleanupStats, lastSeen: (entry: JsonObject) => number): void {
  const weakest = weakestFirst(lastSeen);
  for (const section of ["pending", "current"] as const) {
    const all = entriesOf(data, section);
    const removed = new Set<JsonObject>();
    for (const bucket of BUCKETS) {
      const inBucket = all.filter((entry) => entry.affects === bucket);
      const cap = WORLD_CAPS[section][bucket];
      if (inBucket.length > cap) for (const entry of [...inBucket].sort(weakest).slice(0, inBucket.length - cap)) removed.add(entry);
    }
    stats.capped += removed.size;
    data[section] = renumber(all.filter((entry) => !removed.has(entry)));
  }
  const unverified = entriesOf(data, "unverified");
  if (unverified.length > WORLD_CAPS.unverified) {
    const removed = new Set([...unverified].sort(weakest).slice(0, unverified.length - WORLD_CAPS.unverified));
    stats.capped += removed.size;
    data.unverified = unverified.filter((entry) => !removed.has(entry));
  }
  data.unverified = renumber(entriesOf(data, "unverified"));
  data.resolved = renumber(entriesOf(data, "resolved"));
}

function mentionedIds(data: JsonObject): Set<string> {
  const ids = new Set<string>();
  for (const section of SECTIONS) for (const entry of entriesOf(data, section)) if (idOf(entry) !== undefined) ids.add(idOf(entry)!);
  for (const item of entriesOf(data, "dropped")) if (idOf(item) !== undefined) ids.add(idOf(item)!);
  return ids;
}

// Prior pending and current entries the run never mentioned stay as held, into free slots only.
function carryOverHeld(data: JsonObject, previous: JsonObject | undefined, stats: CleanupStats): void {
  if (!previous) return;
  const mentioned = mentionedIds(data);
  for (const section of ["pending", "current"] as const) {
    const list = entriesOf(data, section);
    const free: Record<string, number> = {};
    for (const bucket of BUCKETS) free[bucket] = WORLD_CAPS[section][bucket] - list.filter((entry) => entry.affects === bucket).length;
    const candidates = entriesOf(previous, section)
      .filter((entry) => idOf(entry) !== undefined && !mentioned.has(idOf(entry)!) && entry.held !== true)
      .sort((a, b) => numberOr(b.materiality, 0) - numberOr(a.materiality, 0) || numberOr(a.rank, 0) - numberOr(b.rank, 0));
    for (const entry of candidates) {
      const bucket = String(entry.affects);
      if ((free[bucket] ?? 0) <= 0) continue;
      free[bucket]!--;
      list.push({ ...entry, rank: null, held: true });
      stats.carried++;
    }
    data[section] = renumber(list);
  }
}

// Resolved entries are removed by code only: a prior one the run left out stays until it is 24 hours old.
function keepResolved(data: JsonObject, previous: JsonObject | undefined, collectedAt: Date, stats: WorldStats): void {
  const mentioned = mentionedIds(data);
  const list = entriesOf(data, "resolved");
  for (const entry of entriesOf(previous, "resolved")) {
    const id = idOf(entry);
    const entered = timeOf(entry.entered_resolved_at);
    if (id === undefined || mentioned.has(id) || entered === undefined || collectedAt.getTime() - entered > RESOLVED_RETENTION_MS) continue;
    list.push({ ...entry, rank: null });
    stats.kept++;
  }
  data.resolved = renumber(list);
}

const contentKey = (entry: JsonObject) => {
  const copy: JsonObject = { ...entry, rank: null };
  for (const field of CODE_FIELDS) delete copy[field];
  return JSON.stringify(copy);
};

function stamp(data: JsonObject, previous: JsonObject | undefined, collectedAt: Date): void {
  const before = previousById(previous);
  const now = iso(collectedAt);
  const stampList = (key: (typeof LIST_KEYS)[number]) => {
    data[key] = entriesOf(data, key).map((entry) => {
      if (entry.held === true) return entry;
      const id = idOf(entry);
      const prior = id === undefined ? undefined : before.get(id);
      const priorRuns = prior ? numberOr(prior.entry.run_count, 0) : 0;
      return {
        ...entry,
        first_seen: typeof prior?.entry.first_seen === "string" ? prior.entry.first_seen : now,
        last_seen: now,
        run_count: priorRuns + 1,
        change: !prior ? "new" : contentKey(entry) === contentKey(prior.entry) ? "unchanged" : "changed",
        overdue: key === "pending" ? isOverdue(entry, collectedAt) : false,
        held: false,
        entered_resolved_at: key === "resolved" ? (prior?.section === "resolved" && typeof prior.entry.entered_resolved_at === "string" ? prior.entry.entered_resolved_at : (typeof entry.entered_resolved_at === "string" ? entry.entered_resolved_at : now)) : null,
      };
    });
  };
  for (const key of LIST_KEYS) if (Array.isArray(data[key])) stampList(key);
}

function expireResolved(data: JsonObject, collectedAt: Date, stats: WorldStats): void {
  const list = entriesOf(data, "resolved");
  const live = list.filter((entry) => {
    const entered = timeOf(entry.entered_resolved_at);
    return entered === undefined || collectedAt.getTime() - entered <= RESOLVED_RETENTION_MS;
  });
  stats.expired += list.length - live.length;
  const newestFirst = [...live].sort((a, b) => (timeOf(b.entered_resolved_at) ?? 0) - (timeOf(a.entered_resolved_at) ?? 0) || numberOr(a.rank, 0) - numberOr(b.rank, 0));
  const kept = newestFirst.slice(0, WORLD_CAPS.resolved);
  stats.capped += newestFirst.length - kept.length;
  data.resolved = renumber(kept);
}

export function serializeTopics(data: JsonObject): string {
  const parts = Object.entries(data).map(([key, value]) => {
    if ((LIST_KEYS as readonly string[]).includes(key) && Array.isArray(value)) {
      return value.length ? `  ${JSON.stringify(key)}: [\n${value.map((entry) => `    ${JSON.stringify(entry)}`).join(",\n")}\n  ]` : `  ${JSON.stringify(key)}: []`;
    }
    return `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`;
  });
  return `{\n${parts.join(",\n")}\n}\n`;
}

const emptyWorldStats = (): WorldStats => ({ ...emptyStats(), expired: 0, kept: 0 });

// The same checks for a finished run and a cut-short one; a cut-short run also keeps what it never reached.
export function checkTopics(text: string | undefined, input: AgentCheckInput): CheckVerdict {
  const file = "trending-topics.json";
  if (text === undefined) return { ok: false, reason: `${file} is missing` };
  const parsed = parseTopics(text);
  if (!parsed) return { ok: false, reason: `${file} is not valid JSON` };
  const stats = emptyWorldStats();
  const repaired = repairToSchema(prepare(parsed, stats), input.schema, stats);
  if (!repaired) return { ok: false, reason: `${file} could not be repaired` };
  const data = repaired;

  const before = previousById(input.previous);
  const lastSeen = (entry: JsonObject) => {
    const id = idOf(entry);
    return (id === undefined ? undefined : timeOf(before.get(id)?.entry.last_seen)) ?? input.collectedAt.getTime();
  };
  const breakingNotes = applyBreaking(data, input.previous, input.collectedAt);
  capSections(data, stats, lastSeen);

  const errors = input.validate(data);
  if (errors.length) return { ok: false, reason: `schema check failed: ${errors.join("; ")}` };
  if (data.run_id !== input.runId) return { ok: false, reason: `run_id is ${JSON.stringify(data.run_id)}, not this run's ${JSON.stringify(input.runId)}, so nothing new was written` };

  const total = [...SECTIONS, "breaking" as const].reduce((sum, key) => sum + entriesOf(data, key).length, 0);
  if (input.cutShort) {
    if (total === 0) return { ok: false, reason: "the run was cut short and wrote no topics" };
    carryOverHeld(data, input.previous, stats);
  }
  keepResolved(data, input.previous, input.collectedAt, stats);
  stamp(data, input.previous, input.collectedAt);
  expireResolved(data, input.collectedAt, stats);

  const afterErrors = input.validate(data);
  if (afterErrors.length) return { ok: false, reason: `schema check failed after stamping: ${afterErrors.join("; ")}` };

  const counts = countSections(data);
  const flagged = entriesOf(data, "breaking").length;
  const summary =
    `${counts.pending} pending, ${counts.current} current, ${counts.resolved} resolved, ${counts.unverified} unverified, breaking ${flagged}` +
    `${breakingNotes.length ? ` (not flagged: ${breakingNotes.join("; ")})` : ""}` +
    `, cleanup: deduped ${stats.deduped}, truncated ${stats.truncated}, dropped ${stats.dropped}, nulled ${stats.nulled}, capped ${stats.capped}, carried over ${stats.carried}, kept resolved ${stats.kept}, expired ${stats.expired}`;
  return { ok: true, text: serializeTopics(data), summary };
}
