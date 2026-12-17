// free signals: https://194-242-56-10.sslip.io/m/gh
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  LEDGER_FILE_NAME, LESSONS_FILE_NAME,
  RANKING_DIRECTIONS, RANKING_FLAGS, RANKING_SECTIONS, RANKING_STAGES, RANKINGS_FILE_NAME,
  STOCK_TYPES, TOPICS_FILE_NAME,
} from "../config.ts";
import type { AgentMemory, MemoryBudget, RankingsBudget, StockType } from "../config.ts";
import { pushError } from "../logging/errors.ts";

/** Raw contents of an agent's memory files as they were before a run. Undefined when the file did not exist. */
export interface MemorySnapshot {
  lessons?: string;
  ledger?: string;
  topics?: string;
  rankings?: string;
}

interface Lesson {
  added: string;
  text: string;
}

type Ledger = Record<string, unknown>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");
const isoSeconds = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");
const kilobytes = (bytes: number) => (bytes / 1024).toFixed(1);
const trimmed = (value: unknown) => (typeof value === "string" ? value.trim() : "");
/** Lower case with words joined by underscores, the form of the fixed values agents write. */
const token = (value: unknown) => trimmed(value).toLowerCase().replace(/[\s/-]+/g, "_");

/** The stock type an agent wrote, or undefined when it is not one. "large cap" is accepted for regular. */
function stockType(value: unknown): StockType | undefined {
  const text = token(value);
  const mapped = text === "large_cap" || text === "largecap" ? "regular" : text;
  return STOCK_TYPES.find((type) => type === mapped);
}

/** "affects: penny 1, regular 9, both 5", plus the untagged count when there is one. */
function describeTypes(types: (StockType | undefined)[], field: string, remedy = ""): string {
  const counts = STOCK_TYPES.map((type) => `${type} ${types.filter((t) => t === type).length}`);
  const untagged = types.filter((t) => t === undefined).length;
  return `${field}: ${counts.join(", ")}${untagged > 0 ? `, ${untagged} untagged, set ${field} on each${remedy}` : ""}`;
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

async function writeText(file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, file);
}

/** One entry per line, so the files stay small and diff cleanly. */
function serializeLessons(lessons: Lesson[]): string {
  return lessons.length ? `[\n${lessons.map((lesson) => `  ${JSON.stringify(lesson)}`).join(",\n")}\n]\n` : "[]\n";
}

/** Top-level keys on their own lines, and lists of objects with one object per line. */
function serializeLedger(ledger: Ledger): string {
  const members = Object.entries(ledger).map(([key, value]) => {
    if (Array.isArray(value) && value.length > 0 && value.every(isObject)) {
      return `  ${JSON.stringify(key)}: [\n${value.map((item) => `    ${JSON.stringify(item)}`).join(",\n")}\n  ]`;
    }
    return `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`;
  });
  return `{\n${members.join(",\n")}\n}\n`;
}

/** Entries that are plain strings or objects with a `text` string are kept. Anything else is counted as dropped. */
function parseLessons(raw: string): { lessons: Lesson[]; dropped: number } | undefined {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(data)) return undefined;

  const lessons: Lesson[] = [];
  let dropped = 0;
  for (const item of data) {
    const text = typeof item === "string" ? item : isObject(item) && typeof item.text === "string" ? item.text : "";
    if (!text.trim()) {
      dropped++;
      continue;
    }
    const added = isObject(item) && typeof item.added === "string" ? item.added : "";
    lessons.push({ added, text: text.trim() });
  }
  return { lessons, dropped };
}

function parseLedger(raw: string): { ledger: Ledger; sources: Record<string, unknown>[]; dropped: number } | undefined {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(data) || !Array.isArray(data.sources)) return undefined;
  const sources = data.sources.filter(isObject);
  return { ledger: data, sources, dropped: data.sources.length - sources.length };
}

/** A `covers` that is not a stock type is removed, so the source counts as untagged. The order of the other fields is kept. */
function normalizeCovers(sources: Record<string, unknown>[]): Record<string, unknown>[] {
  return sources.map((source) => {
    if (!("covers" in source)) return source;
    const type = stockType(source.covers);
    return Object.fromEntries(Object.entries(source).flatMap(([key, value]) => (key !== "covers" ? [[key, value]] : type ? [[key, type]] : [])));
  });
}

/**
 * Removes the oldest items, in order of `age` (ties go to the earlier item), until the items fit the budget.
 * `serialize` gives the size of what would be written.
 */
function pruneOldest<T>(items: T[], age: (item: T) => number, serialize: (items: T[]) => string, budget: MemoryBudget): { kept: T[]; removed: T[] } {
  const order = items.map((_, index) => index).sort((a, b) => age(items[a]) - age(items[b]) || a - b);
  const removedIndexes = new Set<number>();
  const remaining = () => items.filter((_, index) => !removedIndexes.has(index));

  let kept = items;
  while (kept.length > 0 && (kept.length > budget.maxEntries || byteLength(serialize(kept)) > budget.maxBytes)) {
    removedIndexes.add(order[removedIndexes.size]);
    kept = remaining();
  }
  return { kept, removed: order.slice(0, removedIndexes.size).map((index) => items[index]) };
}

async function restore(file: string, snapshot: string | undefined, fallback: string, task: string, what: string): Promise<void> {
  const usable = snapshot !== undefined && snapshot.trim() !== "";
  await writeText(file, usable ? snapshot : fallback);
  pushError(`memory (${task}): ${what} was not valid after the run, ${usable ? "restored the version from before the run" : "reset it to an empty one"}`);
}

/** Stamps lessons (code-owned), removes duplicates, and prunes the oldest to the limits. Returns how many were pruned. */
async function enforceLessons(memory: AgentMemory, before: string | undefined, runTime: Date): Promise<number> {
  const file = path.join(memory.dir, LESSONS_FILE_NAME);
  const raw = await readText(file);
  if (raw === undefined) return 0;

  const after = parseLessons(raw);
  if (!after) {
    await restore(file, before, "[]\n", memory.name, LESSONS_FILE_NAME);
    return 0;
  }

  // A lesson whose text is unchanged keeps its old time. New or reworded ones are stamped with this run's time.
  const previous = new Map<string, string>();
  for (const lesson of before === undefined ? [] : (parseLessons(before)?.lessons ?? [])) {
    if (Number.isFinite(Date.parse(lesson.added))) previous.set(lesson.text, lesson.added);
  }
  const stamp = isoSeconds(runTime);
  const seen = new Set<string>();
  const lessons: Lesson[] = [];
  for (const { text } of after.lessons) {
    if (seen.has(text)) continue;
    seen.add(text);
    lessons.push({ added: previous.get(text) ?? stamp, text });
  }

  const { kept, removed } = pruneOldest(lessons, (lesson) => Date.parse(lesson.added), serializeLessons, memory.lessons);
  const text = serializeLessons(kept);
  if (text !== raw) await writeText(file, text);
  if (after.dropped > 0) pushError(`memory (${memory.name}): ${LESSONS_FILE_NAME}: dropped ${after.dropped} malformed entries`);
  return removed.length;
}

/** Cleans each source's `covers` tag, prunes the sources with the oldest timestamp, and trims the other capped lists. Returns how many entries were pruned. */
async function enforceLedger(memory: AgentMemory, before: string | undefined, runTime: Date): Promise<number> {
  const file = path.join(memory.dir, LEDGER_FILE_NAME);
  const raw = await readText(file);
  if (raw === undefined) return 0;

  const parsed = parseLedger(raw);
  if (!parsed) {
    await restore(file, before, '{\n  "sources": []\n}\n', memory.name, LEDGER_FILE_NAME);
    return 0;
  }

  const { ledger } = parsed;
  const sources = normalizeCovers(parsed.sources);
  const { timestampKey } = memory.ledger;
  const age = (source: Record<string, unknown>) => {
    const time = typeof source[timestampKey] === "string" ? Date.parse(source[timestampKey]) : Number.NaN;
    return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
  };

  const removedEntries: unknown[] = [];
  const trimmed: Ledger = { ...ledger };
  for (const [key, max] of Object.entries(memory.ledger.trimmedLists ?? {})) {
    const list = trimmed[key];
    if (Array.isArray(list) && list.length > max) {
      removedEntries.push(...list.slice(0, list.length - max));
      trimmed[key] = list.slice(list.length - max);
    }
  }

  const { kept, removed } = pruneOldest(sources, age, (items) => serializeLedger({ ...trimmed, sources: items }), memory.ledger);
  removedEntries.push(...removed);

  const text = serializeLedger({ ...trimmed, sources: kept });
  if (text !== raw) await writeText(file, text);
  if (parsed.dropped > 0) pushError(`memory (${memory.name}): ${LEDGER_FILE_NAME}: dropped ${parsed.dropped} malformed sources`);
  return removedEntries.length;
}

interface Topic {
  updated: string;
  topic: string;
  /** The kind of stock the topic could affect. Undefined when the agent left it out or wrote something else. */
  affects?: StockType;
  text: string;
}

const topicKey = (topic: string) => topic.trim().toLowerCase();

/** One topic per line. The key order is fixed. */
function serializeTopics(topics: Topic[]): string {
  const line = (t: Topic) => JSON.stringify({ updated: t.updated, topic: t.topic, ...(t.affects ? { affects: t.affects } : {}), text: t.text });
  return topics.length ? `[\n${topics.map((t) => `  ${line(t)}`).join(",\n")}\n]\n` : "[]\n";
}

/** Entries without a topic name and text are counted as dropped. */
function parseTopics(raw: string): { topics: Topic[]; dropped: number } | undefined {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(data)) return undefined;

  const topics: Topic[] = [];
  let dropped = 0;
  for (const item of data) {
    const topic = isObject(item) && typeof item.topic === "string" ? item.topic.trim() : "";
    const text = isObject(item) && typeof item.text === "string" ? item.text.trim() : "";
    if (!topic || !text) {
      dropped++;
      continue;
    }
    topics.push({ updated: isObject(item) && typeof item.updated === "string" ? item.updated : "", topic, affects: isObject(item) ? stockType(item.affects) : undefined, text });
  }
  return { topics, dropped };
}

/**
 * Stamps topics (code-owned), keeps the last of any duplicate name, and prunes the topics changed longest ago to the limits.
 * A topic with the same name and unchanged text keeps its old time. Returns how many were pruned.
 */
async function enforceTopics(memory: AgentMemory, before: string | undefined, runTime: Date): Promise<number> {
  const budget = memory.topics;
  if (!budget) return 0;
  const file = path.join(memory.dir, TOPICS_FILE_NAME);
  const raw = await readText(file);
  if (raw === undefined) return 0;

  const after = parseTopics(raw);
  if (!after) {
    await restore(file, before, "[]\n", memory.name, TOPICS_FILE_NAME);
    return 0;
  }

  const previous = new Map<string, Topic>();
  for (const topic of before === undefined ? [] : (parseTopics(before)?.topics ?? [])) {
    if (Number.isFinite(Date.parse(topic.updated))) previous.set(topicKey(topic.topic), topic);
  }
  const unique = new Map<string, Topic>();
  for (const topic of after.topics) unique.set(topicKey(topic.topic), topic);

  const stamp = isoSeconds(runTime);
  const topics = [...unique.entries()].map(([key, topic]) => {
    const old = previous.get(key);
    return { updated: old && old.text === topic.text ? old.updated : stamp, topic: topic.topic, affects: topic.affects, text: topic.text };
  });

  const { kept, removed } = pruneOldest(topics, (topic) => Date.parse(topic.updated), serializeTopics, budget);
  const text = serializeTopics(kept);
  if (text !== raw) await writeText(file, text);
  if (after.dropped > 0) pushError(`memory (${memory.name}): ${TOPICS_FILE_NAME}: dropped ${after.dropped} malformed entries`);
  return removed.length;
}

interface RankingEntry {
  ticker: string;
  strength: number;
  direction: string;
  stage: string;
  basis: string;
  seen: number;
  first: string | null;
  last: string | null;
  breadth: string;
  horizon: string;
  catalyst: string;
  risk: string;
  flags: string[];
  market: string;
  evidence: string;
  urls: string[];
}

interface Rankings {
  as_of: string;
  session: string;
  run: string;
  sections: Record<string, RankingEntry[]>;
}

const RISKS = new Set(["LOW", "ELEVATED", "HIGH"]);
const URL_PATTERN = /https?:\/\/[^\s)\]"']+/g;
const timeOrNull = (value: unknown) => {
  const text = trimmed(value);
  return text === "" || text.toLowerCase() === "unknown" ? null : text;
};
const lastTime = (entry: RankingEntry) => {
  const time = entry.last === null ? Number.NaN : Date.parse(entry.last);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
};

/** Cuts text to `max` characters at a word boundary where there is one, marking the cut with an ellipsis. */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Size of a section's entries as they are written to the file. */
const sectionBytes = (entries: unknown[]) => byteLength(entries.map((entry) => `      ${JSON.stringify(entry)}`).join(",\n"));

/** Top-level fields on their own lines, one entry per line. */
function serializeRankings(rankings: Rankings): string {
  const names = Object.keys(rankings.sections);
  const lines = ["{", `  "as_of": ${JSON.stringify(rankings.as_of)},`, `  "session": ${JSON.stringify(rankings.session)},`, `  "run": ${JSON.stringify(rankings.run)},`, '  "sections": {'];
  names.forEach((name, i) => {
    const comma = i < names.length - 1 ? "," : "";
    const entries = rankings.sections[name];
    if (entries.length === 0) {
      lines.push(`    ${JSON.stringify(name)}: []${comma}`);
      return;
    }
    lines.push(`    ${JSON.stringify(name)}: [`);
    entries.forEach((entry, j) => lines.push(`      ${JSON.stringify(entry)}${j < entries.length - 1 ? "," : ""}`));
    lines.push(`    ]${comma}`);
  });
  lines.push("  }", "}");
  return `${lines.join("\n")}\n`;
}

const emptyRankings = (runTime: Date): string =>
  serializeRankings({ as_of: isoSeconds(runTime), session: "", run: "", sections: Object.fromEntries(RANKING_SECTIONS.map((name) => [name, []])) });

/** Cleans one entry: fixed fields, strength 1 to 5, a known risk, direction, stage and flags, URLs moved out of the evidence, texts cut to size. Undefined when it has no usable ticker or strength. */
function normalizeEntry(raw: unknown, budget: RankingsBudget, fixes: string[]): RankingEntry | undefined {
  if (!isObject(raw)) return undefined;
  const ticker = trimmed(raw.ticker).replace(/^\$/, "").toUpperCase();
  const given = typeof raw.strength === "number" ? raw.strength : Number.parseInt(trimmed(raw.strength), 10);
  if (!ticker || !Number.isFinite(given)) return undefined;

  const strength = Math.min(5, Math.max(1, Math.round(given)));
  if (strength !== given) fixes.push(`${ticker}: strength ${given} set to ${strength}`);
  let risk = trimmed(raw.risk).toUpperCase();
  if (!RISKS.has(risk)) {
    fixes.push(`${ticker}: risk "${trimmed(raw.risk)}" set to ELEVATED`);
    risk = "ELEVATED";
  }
  let direction = token(raw.direction);
  if (!RANKING_DIRECTIONS.includes(direction)) {
    fixes.push(`${ticker}: direction "${trimmed(raw.direction)}" set to contested`);
    direction = "contested";
  }
  // An unknown stage is treated as late, the cautious reading.
  let stage = token(raw.stage);
  if (!RANKING_STAGES.includes(stage)) {
    fixes.push(`${ticker}: stage "${trimmed(raw.stage)}" set to peaking`);
    stage = "peaking";
  }
  const writtenFlags = Array.isArray(raw.flags) ? raw.flags.map(token).filter(Boolean) : [];
  const flags = [...new Set(writtenFlags.filter((flag) => RANKING_FLAGS.includes(flag)))];
  const unknownFlags = writtenFlags.filter((flag) => !RANKING_FLAGS.includes(flag));
  if (unknownFlags.length > 0) fixes.push(`${ticker}: unknown flags dropped (${unknownFlags.join(", ")})`);
  const market = cutText(trimmed(raw.market).replace(/\s+/g, " ") || "unchecked", budget.maxMarketChars);

  const evidenceText = trimmed(raw.evidence);
  const listed = Array.isArray(raw.urls) ? raw.urls.map(trimmed).filter(Boolean) : [];
  const urls = [...new Set([...listed, ...(evidenceText.match(URL_PATTERN) ?? [])])].slice(0, budget.maxUrls);
  const evidence = cutText(evidenceText.replace(URL_PATTERN, "").replace(/\s+/g, " ").trim(), budget.maxEvidenceChars);

  const seen = typeof raw.seen === "number" ? raw.seen : Number.parseInt(trimmed(raw.seen), 10);
  return {
    ticker,
    strength,
    direction,
    stage,
    basis: trimmed(raw.basis),
    seen: Number.isInteger(seen) && seen >= 1 ? seen : 1,
    first: timeOrNull(raw.first),
    last: timeOrNull(raw.last),
    breadth: trimmed(raw.breadth),
    horizon: trimmed(raw.horizon),
    catalyst: trimmed(raw.catalyst),
    risk,
    flags,
    market,
    evidence,
    urls,
  };
}

/** Normalizes the snapshot and applies the limits. Undefined when it is not valid JSON with a `sections` object. */
function limitRankings(raw: string, budget: RankingsBudget, runTime: Date): { rankings: Rankings; fixes: string[]; removed: unknown[] } | undefined {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(data) || !isObject(data.sections)) return undefined;

  const fixes: string[] = [];
  const removed: unknown[] = [];
  const sections: Record<string, RankingEntry[]> = {};
  RANKING_SECTIONS.forEach((name) => {
    sections[name] = [];
    const list = (data.sections as Record<string, unknown>)[name];
    if (list === undefined) return;
    if (!Array.isArray(list)) {
      fixes.push(`section "${name}" was not a list`);
      return;
    }
    for (const item of list) {
      const entry = normalizeEntry(item, budget, fixes);
      if (entry) sections[name].push(entry);
      else {
        removed.push(item);
        fixes.push(`an entry in "${name}" had no usable ticker or strength and was dropped`);
      }
    }
  });
  for (const [name, list] of Object.entries(data.sections)) {
    if (RANKING_SECTIONS.includes(name)) continue;
    removed.push(...(Array.isArray(list) ? list : [list]));
    fixes.push(`unknown section "${name}" was removed`);
  }

  const all = () => RANKING_SECTIONS.flatMap((name) => sections[name].map((entry) => ({ entry, name })));
  const drop = (entry: RankingEntry, name: string) => {
    sections[name] = sections[name].filter((other) => other !== entry);
    removed.push(entry);
  };

  // A ticker stays in one section: the strongest entry wins, and on a tie the earlier section.
  const best = new Map<string, RankingEntry>();
  for (const { entry } of all()) {
    const current = best.get(entry.ticker);
    if (!current || entry.strength > current.strength) best.set(entry.ticker, entry);
  }
  for (const { entry, name } of all()) {
    if (best.get(entry.ticker) !== entry) drop(entry, name);
  }

  // Per section, the strongest and most recent entries stay, then the weakest go until the section fits its size.
  // Each section has its own limits, so a crowd of strong regular entries cannot push out the penny ones.
  for (const name of RANKING_SECTIONS) {
    const ranked = [...sections[name]].sort((a, b) => b.strength - a.strength || lastTime(b) - lastTime(a));
    for (const entry of ranked.slice(budget.maxPerSection)) drop(entry, name);
    while (sections[name].length > 0 && sectionBytes(sections[name]) > budget.maxSectionBytes) {
      const weakest = sections[name].map((entry, index) => ({ entry, index })).sort((a, b) => a.entry.strength - b.entry.strength || lastTime(a.entry) - lastTime(b.entry) || b.index - a.index)[0];
      drop(weakest.entry, name);
    }
  }

  const rankings: Rankings = { as_of: trimmed(data.as_of), session: trimmed(data.session), run: trimmed(data.run), sections };
  if (Number.isNaN(Date.parse(rankings.as_of))) {
    fixes.push("as_of was missing or not a time and was set to the end of the run");
    rankings.as_of = isoSeconds(runTime);
  }
  return { rankings, fixes, removed };
}

/** Normalizes the sentiment snapshot and applies the limits. Returns how many entries were removed by them. */
async function enforceRankings(memory: AgentMemory, before: string | undefined, runTime: Date): Promise<number> {
  const budget = memory.rankings;
  if (!budget) return 0;
  const file = path.join(memory.dir, RANKINGS_FILE_NAME);
  const raw = await readText(file);
  if (raw === undefined) return 0;

  const result = limitRankings(raw, budget, runTime);
  if (!result) {
    await restore(file, before, emptyRankings(runTime), memory.name, RANKINGS_FILE_NAME);
    return 0;
  }

  const text = serializeRankings(result.rankings);
  if (text !== raw) await writeText(file, text);
  const problems = result.fixes.filter((fix) => /strength|risk|direction|stage|unknown flags|no usable|unknown section|not a list|as_of/.test(fix));
  if (problems.length > 0) pushError(`memory (${memory.name}): ${RANKINGS_FILE_NAME}: ${problems.length} fixes (${problems.slice(0, 3).join("; ")})`);
  return result.removed.length;
}

/** Reads the memory files before a run, so an invalid result can be undone and lesson ages carried over. */
export async function snapshotMemory(memory: AgentMemory): Promise<MemorySnapshot> {
  try {
    return {
      lessons: await readText(path.join(memory.dir, LESSONS_FILE_NAME)),
      ledger: await readText(path.join(memory.dir, LEDGER_FILE_NAME)),
      topics: memory.topics ? await readText(path.join(memory.dir, TOPICS_FILE_NAME)) : undefined,
      rankings: memory.rankings ? await readText(path.join(memory.dir, RANKINGS_FILE_NAME)) : undefined,
    };
  } catch (err) {
    pushError(`memory (${memory.name}): could not snapshot memory files: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
}

/** Lines for the agent's first message: its limits and how much of them it is using, and how its entries split between the stock types. */
export async function describeMemoryUsage(memory: AgentMemory): Promise<string[]> {
  const usage = async (name: string, noun: string, budget: MemoryBudget, inspect: (raw: string) => { entries: number; note?: string } | undefined) => {
    let raw: string | undefined;
    try {
      raw = await readText(path.join(memory.dir, name));
    } catch {
      return `- ${name}: could not be read`;
    }
    const found = raw === undefined ? { entries: 0 } : inspect(raw);
    if (found === undefined) return `- ${name}: not valid JSON, fix it`;
    const bytes = raw === undefined ? 0 : byteLength(raw);
    const note = "note" in found && found.note ? `; ${found.note}` : "";
    return `- ${name}: ${found.entries} of ${budget.maxEntries} ${noun}, ${kilobytes(bytes)} of ${kilobytes(budget.maxBytes)} KB${note}`;
  };

  const lines = [
    "Memory limits (after your run, a deterministic check removes entries from any file over its limit, the oldest first and, within each section of the sentiment rankings, the weakest first, so merge and prune yourself first, and aim for about 80%):",
    await usage(LESSONS_FILE_NAME, "lessons", memory.lessons, (raw) => {
      const parsed = parseLessons(raw);
      return parsed && { entries: parsed.lessons.length };
    }),
    await usage(LEDGER_FILE_NAME, "sources", memory.ledger, (raw) => {
      const parsed = parseLedger(raw);
      return parsed && { entries: parsed.sources.length, note: describeTypes(parsed.sources.map((source) => stockType(source.covers)), "covers") };
    }),
  ];
  if (memory.topics) {
    lines.push(await usage(TOPICS_FILE_NAME, "topics", memory.topics, (raw) => {
      const parsed = parseTopics(raw);
      return parsed && { entries: parsed.topics.length, note: describeTypes(parsed.topics.map((topic) => topic.affects), "affects", " (or delete a topic with no named stock channel)") };
    }));
  }
  if (memory.rankings) {
    const budget = memory.rankings;
    try {
      const raw = await readText(path.join(memory.dir, RANKINGS_FILE_NAME));
      const data: unknown = raw === undefined ? { sections: {} } : JSON.parse(raw);
      if (!isObject(data) || !isObject(data.sections)) throw new Error("no sections");
      const sections = data.sections;
      const parts = RANKING_SECTIONS.map((name) => {
        const list = Array.isArray(sections[name]) ? (sections[name] as unknown[]) : [];
        return { name, count: list.length, bytes: sectionBytes(list) };
      });
      const notes: string[] = [];
      const byCount = [...parts].sort((a, b) => a.count - b.count);
      const thin = byCount[0];
      if (thin.count * 2 < byCount[byCount.length - 1].count) notes.push(`${thin.name} is thin, give its search pass a full run`);
      const unknown = Object.keys(sections).filter((name) => !RANKING_SECTIONS.includes(name));
      if (unknown.length > 0) notes.push(`sections ${unknown.join(", ")} will be removed, use only ${RANKING_SECTIONS.join(" and ")}`);
      const sizes = parts.map((part) => `${part.name} ${part.count} of ${budget.maxPerSection} entries (${kilobytes(part.bytes)} of ${kilobytes(budget.maxSectionBytes)} KB)`).join(", ");
      lines.push(`- ${RANKINGS_FILE_NAME}: ${sizes}${notes.length > 0 ? `; ${notes.join("; ")}` : ""}`);
    } catch {
      lines.push(`- ${RANKINGS_FILE_NAME}: not valid JSON, fix it`);
    }
  }
  return lines;
}

/**
 * Runs after every run. Undoes an invalid lessons or ledger file, stamps new lessons, and prunes both files to their limits.
 * Pruned entries are discarded. Never throws.
 */
export async function enforceMemory(memory: AgentMemory, snapshot: MemorySnapshot, runTime: Date): Promise<void> {
  for (const [label, enforce, before] of [
    ["lessons", enforceLessons, snapshot.lessons],
    ["ledger entries", enforceLedger, snapshot.ledger],
    ["topics", enforceTopics, snapshot.topics],
    ["ranking entries", enforceRankings, snapshot.rankings],
  ] as const) {
    try {
      const pruned = await enforce(memory, before, runTime);
      if (pruned > 0) console.log(`[${new Date().toISOString()}] memory check ${memory.name}: pruned ${pruned} ${label}`);
    } catch (err) {
      pushError(`memory (${memory.name}): ${label} check failed: ${err instanceof Error ? err.stack : String(err)}`);
    }
  }
}
