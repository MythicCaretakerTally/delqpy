import { Ajv2020 } from "ajv/dist/2020.js";
import { SIGNALS_PER_KIND } from "../config.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };
export type Schema = { [key: string]: unknown };

export interface CleanupStats {
  deduped: number;
  truncated: number;
  dropped: number;
  nulled: number;
  capped: number;
  carried: number;
}

export type Verdict =
  | { ok: true; text: string; summary: string; counts: { penny: number; regular: number } }
  | { ok: false; reason: string };

export interface CheckInput {
  runId: string;
  previous: JsonObject | undefined;
  cutShort: boolean;
  schema: Schema;
  validate: (data: unknown) => string[];
}

const INVALID = Symbol("invalid");
const KINDS = ["penny", "regular"] as const;

export const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

export function parseRankings(text: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function createValidator(schema: Schema): (data: unknown) => string[] {
  const validate = new Ajv2020({ allErrors: true, strict: true }).compile(schema);
  return (data) => (validate(data) ? [] : (validate.errors ?? []).slice(0, 6).map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`));
}

function resolve(schema: Schema, root: Schema): Schema {
  let current = schema;
  while (typeof current.$ref === "string") {
    let node: unknown = root;
    for (const part of current.$ref.replace(/^#\//, "").split("/")) node = (node as Schema)[part];
    current = node as Schema;
  }
  return current;
}

const typesOf = (schema: Schema): string[] => (schema.type === undefined ? [] : ([] as string[]).concat(schema.type as string | string[]));
const allowsNull = (schema: Schema) => typesOf(schema).includes("null") || (Array.isArray(schema.enum) && schema.enum.includes(null));

// Returns the value repaired to fit the schema, or INVALID when it cannot be repaired. Repairs never invent data: they cut, dedupe, drop, or set to null.
function repair(value: Json | undefined, rawSchema: Schema, root: Schema, stats: CleanupStats): Json | typeof INVALID {
  const schema = resolve(rawSchema, root);
  const nullOrInvalid = (): Json | typeof INVALID => {
    if (!allowsNull(schema)) return INVALID;
    stats.nulled++;
    return null;
  };

  if (value === undefined) return nullOrInvalid();
  if (value === null) return allowsNull(schema) ? null : INVALID;
  if ("const" in schema) return value === schema.const ? value : INVALID;
  if (Array.isArray(schema.enum)) return schema.enum.includes(value) ? value : nullOrInvalid();
  const types = typesOf(schema);

  if (Array.isArray(value) && types.includes("array")) {
    const items = schema.items as Schema | undefined;
    let out: Json[] = [];
    for (const item of value) {
      const repaired = items ? repair(item, items, root, stats) : item;
      if (repaired === INVALID) stats.dropped++;
      else out.push(repaired);
    }
    if (schema.uniqueItems) {
      const seen = new Set<string>();
      out = out.filter((item) => {
        const key = JSON.stringify(item);
        if (seen.has(key)) {
          stats.deduped++;
          return false;
        }
        seen.add(key);
        return true;
      });
    }
    if (typeof schema.maxItems === "number" && out.length > schema.maxItems) {
      stats.truncated++;
      out = out.slice(0, schema.maxItems);
    }
    return out;
  }

  if (isObject(value) && types.includes("object")) {
    const out: JsonObject = {};
    for (const [key, propSchema] of Object.entries((schema.properties ?? {}) as Record<string, Schema>)) {
      const repaired = repair(value[key], propSchema, root, stats);
      if (repaired === INVALID) return INVALID;
      out[key] = repaired;
    }
    return out;
  }

  if (typeof value === "string" && types.includes("string")) {
    const pattern = typeof schema.pattern === "string" ? new RegExp(schema.pattern) : undefined;
    if (pattern && !pattern.test(value)) return nullOrInvalid();
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      if (pattern) return nullOrInvalid();
      stats.truncated++;
      return value.slice(0, schema.maxLength);
    }
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return INVALID;
    return value;
  }

  if (typeof value === "number" && (types.includes("integer") || types.includes("number"))) {
    if (!types.includes("number") && !Number.isInteger(value)) return nullOrInvalid();
    if ((typeof schema.minimum === "number" && value < schema.minimum) || (typeof schema.maximum === "number" && value > schema.maximum)) return nullOrInvalid();
    return value;
  }

  if (typeof value === "boolean" && types.includes("boolean")) return value;
  return nullOrInvalid();
}

const numberOr = (value: Json | undefined, fallback: number) => (typeof value === "number" ? value : fallback);

function signalsOf(data: JsonObject): JsonObject[] {
  return Array.isArray(data.signals) ? data.signals.filter(isObject) : [];
}

function renumber(data: JsonObject): void {
  const ordered = signalsOf(data)
    .map((signal, index) => ({ signal, index }))
    .sort((a, b) => numberOr(a.signal.rank, Number.POSITIVE_INFINITY) - numberOr(b.signal.rank, Number.POSITIVE_INFINITY) || a.index - b.index);
  data.signals = ordered.map(({ signal }, index) => ({ ...signal, rank: index + 1 }));
}

// Weakest first: lowest strength, then oldest last_seen (unknown counts as oldest), then lowest rank.
function weakest(a: JsonObject, b: JsonObject): number {
  const seen = (signal: JsonObject) => (typeof signal.last_seen === "string" ? Date.parse(signal.last_seen) : Number.NEGATIVE_INFINITY);
  return numberOr(a.strength, 0) - numberOr(b.strength, 0) || seen(a) - seen(b) || numberOr(b.rank, 0) - numberOr(a.rank, 0);
}

function capPerKind(data: JsonObject, stats: CleanupStats): void {
  const signals = signalsOf(data);
  const removed = new Set<JsonObject>();
  for (const kind of KINDS) {
    const ofKind = signals.filter((signal) => signal.kind === kind);
    if (ofKind.length <= SIGNALS_PER_KIND) continue;
    for (const signal of [...ofKind].sort(weakest).slice(0, ofKind.length - SIGNALS_PER_KIND)) removed.add(signal);
  }
  stats.capped += removed.size;
  data.signals = signals.filter((signal) => !removed.has(signal));
}

export const emptyStats = (): CleanupStats => ({ deduped: 0, truncated: 0, dropped: 0, nulled: 0, capped: 0, carried: 0 });

// The schema-driven repair on its own, for the other researcher's file. undefined when the file cannot be repaired.
export function repairToSchema(raw: JsonObject, schema: Schema, stats: CleanupStats): JsonObject | undefined {
  const repaired = repair(raw, schema, schema, stats);
  return repaired === INVALID || !isObject(repaired) ? undefined : repaired;
}

export function cleanupRankings(raw: JsonObject, schema: Schema): { data: JsonObject; stats: CleanupStats } | undefined {
  const stats = emptyStats();
  const seenTickers = new Set<string>();
  const prepared: JsonObject = { ...raw };
  if (Array.isArray(raw.signals)) {
    prepared.signals = raw.signals.flatMap((signal): Json[] => {
      if (!isObject(signal)) return [signal];
      if (typeof signal.ticker === "string") {
        if (seenTickers.has(signal.ticker)) {
          stats.dropped++;
          return [];
        }
        seenTickers.add(signal.ticker);
      }
      return [signal];
    });
  }
  const repaired = repair(prepared, schema, schema, stats);
  if (repaired === INVALID || !isObject(repaired)) return undefined;
  capPerKind(repaired, stats);
  renumber(repaired);
  return { data: repaired, stats };
}

// Prior tickers the run never mentioned (not in signals, dropped or unranked) stay as held, into free slots only.
export function carryOverHeld(data: JsonObject, previous: JsonObject | undefined, stats: CleanupStats): void {
  if (!previous) return;
  const mentioned = new Set<string>();
  for (const signal of signalsOf(data)) if (typeof signal.ticker === "string") mentioned.add(signal.ticker);
  for (const list of [data.dropped, data.unranked]) {
    if (Array.isArray(list)) for (const entry of list) if (isObject(entry) && typeof entry.ticker === "string") mentioned.add(entry.ticker);
  }
  const candidates = signalsOf(previous)
    .filter((signal) => typeof signal.ticker === "string" && !mentioned.has(signal.ticker) && signal.status !== "held")
    .sort((a, b) => numberOr(b.strength, 0) - numberOr(a.strength, 0) || numberOr(a.rank, 0) - numberOr(b.rank, 0));
  const signals = signalsOf(data);
  const free: Record<string, number> = {};
  for (const kind of KINDS) free[kind] = SIGNALS_PER_KIND - signals.filter((signal) => signal.kind === kind).length;
  for (const signal of candidates) {
    const kind = String(signal.kind);
    if ((free[kind] ?? 0) <= 0) continue;
    free[kind]!--;
    signals.push({ ...signal, rank: null, status: "held", trend: "cooling", stage: "cooling" });
    stats.carried++;
  }
  data.signals = signals;
  renumber(data);
}

export function serializeRankings(data: JsonObject): string {
  const parts = Object.entries(data).map(([key, value]) => {
    if (key === "signals" && Array.isArray(value)) {
      return value.length ? `  "signals": [\n${value.map((signal) => `    ${JSON.stringify(signal)}`).join(",\n")}\n  ]` : '  "signals": []';
    }
    return `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`;
  });
  return `{\n${parts.join(",\n")}\n}\n`;
}

export function countKinds(data: JsonObject | undefined): { penny: number; regular: number } {
  const signals = data ? signalsOf(data) : [];
  return { penny: signals.filter((signal) => signal.kind === "penny").length, regular: signals.filter((signal) => signal.kind === "regular").length };
}

// The same checks for a finished run and a cut-short one; a cut-short run also keeps what it never reached.
export function checkRankings(text: string | undefined, input: CheckInput): Verdict {
  if (text === undefined) return { ok: false, reason: "sentiment-rankings.json is missing" };
  const parsed = parseRankings(text);
  if (!parsed) return { ok: false, reason: "sentiment-rankings.json is not valid JSON" };
  const cleaned = cleanupRankings(parsed, input.schema);
  if (!cleaned) return { ok: false, reason: "sentiment-rankings.json could not be repaired" };
  const { data, stats } = cleaned;

  const errors = input.validate(data);
  if (errors.length) return { ok: false, reason: `schema check failed: ${errors.join("; ")}` };
  if (data.run_id !== input.runId) return { ok: false, reason: `run_id is ${JSON.stringify(data.run_id)}, not this run's ${JSON.stringify(input.runId)}, so nothing new was written` };

  if (input.cutShort) {
    if (signalsOf(data).length === 0) return { ok: false, reason: "the run was cut short and wrote no signals" };
    carryOverHeld(data, input.previous ? cleanupRankings(input.previous, input.schema)?.data : undefined, stats);
    const afterErrors = input.validate(data);
    if (afterErrors.length) return { ok: false, reason: `schema check failed after carry-over: ${afterErrors.join("; ")}` };
  }

  const counts = countKinds(data);
  const summary = `${signalsOf(data).length} signals (${counts.penny} penny, ${counts.regular} regular), cleanup: deduped ${stats.deduped}, truncated ${stats.truncated}, dropped ${stats.dropped}, nulled ${stats.nulled}, capped ${stats.capped}, carried over ${stats.carried}`;
  return { ok: true, text: serializeRankings(data), summary, counts };
}
