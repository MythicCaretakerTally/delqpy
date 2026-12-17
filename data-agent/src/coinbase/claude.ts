// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import {
  CHECKER_EFFORT,
  CHECKER_KILL_GRACE_MS,
  CHECKER_MAX_BUDGET_USD,
  CHECKER_MAX_TURNS,
  CHECKER_MODEL,
  CHECKER_PROMPT_FILE,
  CHECKER_TIMEOUT_MS,
  CHECKER_TOOL,
  CHECKER_WORK_DIR,
  CLAUDE_BIN,
} from "../config.ts";

export interface ClaudeRun {
  lines: string[];
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  // Set when the program could not be started at all (for example the path is wrong).
  spawnError: string | undefined;
}

export interface ClaudeOptions {
  bin?: string;
  timeoutMs?: number;
  workDir?: string;
  promptFile?: string;
}

// The prompt file starts with a title line for people; the agent gets the text below it, exactly what was tested.
export function checkerPrompt(file: string = CHECKER_PROMPT_FILE): string {
  return readFileSync(file, "utf8").replace(/^# .*\n+/, "").trim();
}

export function checkerArgs(symbols: readonly string[], prompt: string): string[] {
  return [
    "-p",
    `Symbols: ${symbols.join(", ")}`,
    "--model",
    CHECKER_MODEL,
    "--effort",
    CHECKER_EFFORT,
    "--system-prompt",
    prompt,
    "--allowedTools",
    CHECKER_TOOL,
    "--permission-mode",
    "dontAsk",
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-turns",
    String(CHECKER_MAX_TURNS),
    "--max-budget-usd",
    String(CHECKER_MAX_BUDGET_USD),
  ];
}

// One Claude Code session that checks the given symbols with the Coinbase connector. Only products_get is allowed; nothing else is pre-approved.
// It runs in an empty folder and never uses --bare (that would skip the stored connector login). The run is stopped on timeout or when the signal aborts.
export function runClaudeCheck(symbols: readonly string[], signal?: AbortSignal, options: ClaudeOptions = {}): Promise<ClaudeRun> {
  const { bin = CLAUDE_BIN, timeoutMs = CHECKER_TIMEOUT_MS, workDir = CHECKER_WORK_DIR, promptFile = CHECKER_PROMPT_FILE } = options;
  return new Promise((resolve) => {
    const run: ClaudeRun = { lines: [], exitCode: null, timedOut: false, aborted: false, spawnError: undefined };
    let child;
    try {
      mkdirSync(workDir, { recursive: true });
      child = spawn(bin, checkerArgs(symbols, checkerPrompt(promptFile)), { cwd: workDir, stdio: ["ignore", "pipe", "ignore"], env: process.env });
    } catch (err) {
      run.spawnError = err instanceof Error ? err.message : String(err);
      resolve(run);
      return;
    }
    let out = "";
    let killTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), CHECKER_KILL_GRACE_MS);
    };
    const timeout = setTimeout(() => {
      run.timedOut = true;
      stop();
    }, timeoutMs);
    const onAbort = () => {
      run.aborted = true;
      stop();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      run.exitCode = code;
      run.lines = out.split("\n").filter((line) => line.trim());
      resolve(run);
    };
    child.on("error", (err) => {
      run.spawnError = err.message;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}
