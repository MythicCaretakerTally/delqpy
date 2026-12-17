// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { BREAKING_LEDGER_FILE, LEDGER_WINDOW_MS } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { postBreakingBlocks } from "../x/xBreaking.ts";
import type { BreakingBlock } from "../x/xBreaking.ts";

/** A line holding only "BREAKING" and at least one "!", ignoring markdown, emoji, case and spacing. */
function isMarker(line: string): boolean {
  return /^(!+BREAKING!*|BREAKING!+)$/i.test(line.replace(/[^A-Za-z!]/g, ""));
}

interface Parsed {
  blocks: string[];
  /** 1-based line numbers of an opening marker that never got a closing one. */
  unclosedAt: number[];
}

/** Pairs markers in order and returns the trimmed text between each pair. */
export function parseBreaking(report: string): Parsed {
  const lines = report.split(/\r?\n/);
  const markers: number[] = [];
  lines.forEach((line, i) => {
    if (isMarker(line)) markers.push(i);
  });

  const parsed: Parsed = { blocks: [], unclosedAt: [] };
  for (let i = 0; i < markers.length; i += 2) {
    const open = markers[i];
    const close = markers[i + 1];
    if (close === undefined) {
      parsed.unclosedAt.push(open + 1);
      continue;
    }
    const text = lines.slice(open + 1, close).join("\n").trim();
    if (text) parsed.blocks.push(text);
  }
  return parsed;
}

/** Line for the agent's first message: the ledger entries it may match against, so "Ledger match" can only name one of them. */
export async function describeBreakingLedger(now: Date): Promise<string> {
  const label = "Breaking ledger (STATE/breaking-ledger.jsonl), entries recorded in the last 24 hours";
  let raw: string;
  try {
    raw = await readFile(BREAKING_LEDGER_FILE, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return `${label}: none (nothing has been flagged yet)`;
    return `${label}: could not be read`;
  }

  const since = now.getTime() - LEDGER_WINDOW_MS;
  const times: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const time = (JSON.parse(line) as { time?: unknown }).time;
      if (typeof time === "string" && new Date(time).getTime() >= since) times.push(time);
    } catch {
      // A damaged line is skipped, it must not hide the others.
    }
  }

  if (times.length === 0) return `${label}: none`;
  return `${label}: ${times.length}, recorded at ${times.join(", ")} (only these count as flagged; earlier reports and your own "not flagged" decisions are not ledger entries)`;
}

/**
 * Records and prints the BREAKING blocks of the report text, then turns each block into an X post.
 * `key` says where the report is archived in R2, and is what the ledger and the errors carry as the report.
 * Never throws. `options` is only for tests.
 */
export async function processBreaking(
  task: string,
  text: string,
  key: string,
  signal: AbortSignal,
  options: { ledgerFile?: string; post?: typeof postBreakingBlocks } = {},
): Promise<void> {
  const { ledgerFile = BREAKING_LEDGER_FILE, post = postBreakingBlocks } = options;
  try {
    const found: BreakingBlock[] = [];
    const { blocks, unclosedAt } = parseBreaking(text);

    for (const line of unclosedAt) {
      pushError(`breaking (${task}): ${key}: BREAKING marker on line ${line} has no closing marker, block not recorded`);
    }

    for (const block of blocks) {
      const time = new Date().toISOString();
      try {
        await mkdir(path.dirname(ledgerFile), { recursive: true });
        await appendFile(ledgerFile, JSON.stringify({ time, report: key, text: block }) + "\n");
      } catch (err) {
        pushError(`breaking (${task}): could not write breaking ledger: ${err instanceof Error ? err.message : String(err)} [report ${key}]`);
      }
      console.log(`[${time}] !!! BREAKING !!! (${key})\n${block}`);
      found.push({ report: key, text: block });
    }

    await post(found, signal);
  } catch (err) {
    pushError(`breaking (${task}): unexpected error: ${err instanceof Error ? err.stack : String(err)}`);
  }
}
