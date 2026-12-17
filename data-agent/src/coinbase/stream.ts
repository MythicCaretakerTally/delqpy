import { CHECKER_TOOL } from "../config.ts";
import { isObject } from "../sentiment/rankings.ts";

// true: Coinbase can trade it. false: Coinbase says it is not supported. null: unknown (any other failure, or no result).
export type Verdict = boolean | null;

export interface SymbolResult {
  verdict: Verdict;
  evidence: string;
}

export interface CheckStream {
  // Whether the init event listed the coinbase connector as connected; undefined when no init event was seen at all.
  connected: boolean | undefined;
  // One entry for every requested symbol.
  results: Map<string, SymbolResult>;
  // Places where the model's own JSON answer differs from what the tool results say. The tool results always win.
  disagreements: string[];
  costUsd: number | undefined;
  // The final result event reported an error (the text is kept for the error message).
  failure: string | undefined;
}

const EVIDENCE_MAX = 200;

const clean = (text: string) =>
  text
    .replace(/\s*\(request id: [0-9a-f-]+\)/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, EVIDENCE_MAX);

const textOf = (content: unknown): string => (Array.isArray(content) ? content.map((part) => (isObject(part) && typeof part.text === "string" ? part.text : "")).join(" ") : String(content ?? ""));

// What one products_get result says about the product that was asked for. Decided from the tool result only, never from the model's words.
export function verdictOf(productId: string, isError: boolean, text: string): SymbolResult {
  if (!isError) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed) && typeof parsed.product_id === "string" && parsed.product_id.toUpperCase() === productId.toUpperCase()) return { verdict: true, evidence: "ok" };
    } catch {
      // not JSON: falls through to unknown
    }
    return { verdict: null, evidence: clean(`unexpected result: ${text}`) };
  }
  if (/not supported/i.test(text)) return { verdict: false, evidence: clean(text) };
  return { verdict: null, evidence: clean(text) };
}

function modelAnswer(text: string): Map<string, boolean | null> | undefined {
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return undefined;
  try {
    const parsed: unknown = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return undefined;
    const answers = new Map<string, boolean | null>();
    for (const item of parsed) {
      if (isObject(item) && typeof item.symbol === "string" && (typeof item.supported === "boolean" || item.supported === null)) answers.set(item.symbol, item.supported);
    }
    return answers;
  } catch {
    return undefined;
  }
}

// Reads the stream-json lines of one `claude -p` run. A call is matched to its result by id, so a symbol can never get another symbol's result.
// A symbol asked twice (the prompt allows one retry) is true if any answer was a success, false if one said not supported, else null.
export function parseCheckStream(lines: readonly string[], symbols: readonly string[]): CheckStream {
  const calls = new Map<string, { symbol: string; productId: string }>();
  const byProduct = new Map(symbols.map((symbol) => [`${symbol}-USD`, symbol]));
  const answers = new Map<string, SymbolResult[]>();
  let connected: boolean | undefined;
  let finalText = "";
  let costUsd: number | undefined;
  let failure: string | undefined;

  for (const line of lines) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(event)) continue;
    if (event.type === "system" && event.subtype === "init" && Array.isArray(event.mcp_servers)) {
      const server = event.mcp_servers.find((item) => isObject(item) && item.name === "coinbase");
      connected = isObject(server) && server.status === "connected";
    } else if (event.type === "assistant" && isObject(event.message) && Array.isArray(event.message.content)) {
      for (const block of event.message.content) {
        if (!isObject(block) || block.type !== "tool_use" || block.name !== CHECKER_TOOL || typeof block.id !== "string" || !isObject(block.input)) continue;
        const productId = String(block.input.product_id ?? "").toUpperCase();
        const symbol = byProduct.get(productId);
        if (symbol) calls.set(block.id, { symbol, productId });
      }
    } else if (event.type === "user" && isObject(event.message) && Array.isArray(event.message.content)) {
      for (const block of event.message.content) {
        if (!isObject(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        const list = answers.get(call.symbol) ?? [];
        list.push(verdictOf(call.productId, block.is_error === true, textOf(block.content)));
        answers.set(call.symbol, list);
      }
    } else if (event.type === "result") {
      finalText = typeof event.result === "string" ? event.result : "";
      if (typeof event.total_cost_usd === "number") costUsd = event.total_cost_usd;
      if (event.is_error === true || (typeof event.subtype === "string" && event.subtype !== "success")) failure = clean(finalText || String(event.subtype ?? "the run failed"));
    }
  }

  const results = new Map<string, SymbolResult>();
  for (const symbol of symbols) {
    const list = answers.get(symbol) ?? [];
    const success = list.find((item) => item.verdict === true);
    const unsupported = list.find((item) => item.verdict === false);
    results.set(symbol, success ?? unsupported ?? list.at(-1) ?? { verdict: null, evidence: "no result" });
  }

  const disagreements: string[] = [];
  const said = modelAnswer(finalText);
  if (said) {
    for (const symbol of symbols) {
      const mine = results.get(symbol)?.verdict;
      if (said.has(symbol) && said.get(symbol) !== mine) disagreements.push(`${symbol}: the model said ${String(said.get(symbol))}, the tool results say ${String(mine)}`);
      if (!said.has(symbol)) disagreements.push(`${symbol}: the model's answer has no entry`);
    }
  } else if (finalText && !failure) {
    disagreements.push("the model's final answer is not a JSON array");
  }

  return { connected, results, disagreements, costUsd, failure };
}
