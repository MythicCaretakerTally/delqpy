// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { ASSOCIATION_EVENTS_PER_STOCK_MAX, ASSOCIATION_WHY_MAX_WORDS } from "../config.ts";

// Reading the associator's answer. The agent writes no file: its reply is the last assistant text of the exported session.
// Pure functions, no database.

export interface ExportRead {
  // The text of the last assistant message that has any, or undefined.
  text: string | undefined;
  costUsd: number;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  variant: string | undefined;
  modelId: string | undefined;
}

interface ExportedMessage {
  info?: {
    role?: string;
    cost?: number;
    variant?: string;
    modelID?: string;
    tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
  };
  parts?: { type?: string; text?: string }[];
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export function readExport(exportText: string | undefined): ExportRead {
  const result: ExportRead = { text: undefined, costUsd: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, variant: undefined, modelId: undefined };
  let messages: ExportedMessage[] = [];
  try {
    const parsed = JSON.parse(exportText ?? "") as { messages?: unknown } | null;
    if (Array.isArray(parsed?.messages)) messages = parsed.messages as ExportedMessage[];
  } catch {
    return result;
  }
  for (const message of messages) {
    if (message.info?.role !== "assistant") continue;
    result.costUsd += num(message.info.cost);
    const tokens = message.info.tokens;
    result.tokens.input += num(tokens?.input);
    result.tokens.output += num(tokens?.output);
    result.tokens.reasoning += num(tokens?.reasoning);
    result.tokens.cacheRead += num(tokens?.cache?.read);
    result.tokens.cacheWrite += num(tokens?.cache?.write);
    if (typeof message.info.variant === "string") result.variant = message.info.variant;
    if (typeof message.info.modelID === "string") result.modelId = message.info.modelID;
    const text = (message.parts ?? []).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
    if (text.trim()) result.text = text;
  }
  return result;
}

export interface Link {
  event: string;
  why: string;
}

export interface StockAnswer {
  // The accepted links, in the agent's order (the most direct first), at most the per-stock cap.
  links: Link[];
  // One line for each item that was dropped, for the log and the archive.
  rejected: string[];
}

export type ParsedReply =
  | {
      ok: true;
      // A valid answer per stock (an empty links list is a valid "nothing related").
      answers: Map<string, StockAnswer>;
      // The stocks with no usable answer (key missing, value not an array), with the reason.
      failed: Map<string, string>;
      // Keys in the reply that are not in the batch.
      ignoredKeys: string[];
    }
  | { ok: false; reason: string };

export interface ReplyLimits {
  perStockMax: number;
  whyMaxWords: number;
}

const DEFAULT_LIMITS: ReplyLimits = { perStockMax: ASSOCIATION_EVENTS_PER_STOCK_MAX, whyMaxWords: ASSOCIATION_WHY_MAX_WORDS };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// The reply must be one strict JSON object (no code fence, no prose). A stock whose key is missing or whose value is not an array fails alone; the others
// are still usable. An item is dropped when its event id was not in the list sent, repeats, or its why is empty or too long; extra keys on an item are ignored.
export function parseReply(text: string | undefined, symbols: readonly string[], eventIds: ReadonlySet<string>, limits: ReplyLimits = DEFAULT_LIMITS): ParsedReply {
  if (text === undefined || !text.trim()) return { ok: false, reason: "the agent gave no reply" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim());
  } catch {
    return { ok: false, reason: `the reply is not valid JSON (it starts: ${text.trim().slice(0, 60).replaceAll("\n", " ")})` };
  }
  if (!isObject(parsed)) return { ok: false, reason: "the reply is JSON but not an object" };

  const answers = new Map<string, StockAnswer>();
  const failed = new Map<string, string>();
  for (const symbol of symbols) {
    if (!Object.hasOwn(parsed, symbol)) {
      failed.set(symbol, "the reply has no key for it");
      continue;
    }
    const items = parsed[symbol];
    if (!Array.isArray(items)) {
      failed.set(symbol, "its value is not an array");
      continue;
    }
    const links: Link[] = [];
    const rejected: string[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (!isObject(item) || typeof item.event !== "string" || typeof item.why !== "string") {
        rejected.push("an item without a text event and a text why");
        continue;
      }
      const event = item.event;
      const why = item.why.trim();
      const words = why ? why.split(/\s+/).length : 0;
      if (!eventIds.has(event)) rejected.push(`unknown event id ${JSON.stringify(event)}`);
      else if (seen.has(event)) rejected.push(`${event} appears twice`);
      else if (words === 0) rejected.push(`${event} has an empty why`);
      else if (words > limits.whyMaxWords) rejected.push(`${event} has a why of ${words} words (the limit is ${limits.whyMaxWords})`);
      else if (links.length >= limits.perStockMax) rejected.push(`${event} is over the cap of ${limits.perStockMax} events`);
      else {
        seen.add(event);
        links.push({ event, why });
      }
    }
    answers.set(symbol, { links, rejected });
  }
  const ignoredKeys = Object.keys(parsed).filter((key) => !symbols.includes(key));
  return { ok: true, answers, failed, ignoredKeys };
}
