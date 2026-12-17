// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CHECKER_EFFORT, CHECKER_MAX_BUDGET_USD, CHECKER_MAX_TURNS, CHECKER_MODEL, CHECKER_PROMPT_FILE, CHECKER_TOOL } from "../src/config.ts";
import { checkerArgs, checkerPrompt, runClaudeCheck } from "../src/coinbase/claude.ts";

const dir = mkdtempSync(join(tmpdir(), "claude-run-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// A stand-in for the claude program: records how it was started and then behaves as FAKE_MODE says.
const fake = join(dir, "fake-claude.mjs");
writeFileSync(
  fake,
  `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));
const mode = process.env.FAKE_MODE;
if (mode === "ok") {
  process.stdout.write('{"type":"system","subtype":"init"}\\n{"type":"result","subtype":"success"}\\n');
} else if (mode === "exit3") {
  process.stdout.write('{"type":"system","subtype":"init"}\\n');
  process.exit(3);
} else if (mode === "hang") {
  process.stdout.write('{"type":"system","subtype":"init"}\\n');
  setInterval(() => {}, 1000);
}
`,
);
chmodSync(fake, 0o755);

const record = join(dir, "record.json");
const workDir = join(dir, "work");
const start = (mode: string, signal?: AbortSignal, timeoutMs = 5_000) => {
  process.env.FAKE_RECORD = record;
  process.env.FAKE_MODE = mode;
  return runClaudeCheck(["NVDA", "LABT"], signal, { bin: fake, workDir, timeoutMs });
};

test("the prompt file's title line is left out, the rest is what the agent gets", () => {
  const prompt = checkerPrompt();
  assert.doesNotMatch(prompt, /^#/);
  assert.match(prompt, /^You verify whether US stocks can be traded through the Coinbase connector\./);
  assert.match(readFileSync(CHECKER_PROMPT_FILE, "utf8"), /^# Coinbase Symbol Checker/);
  assert.match(prompt, /Reply with only a JSON array/);
});

test("Claude is started with exactly the tested flags, in an empty folder of its own, with only products_get allowed", async () => {
  const run = await start("ok");
  assert.equal(run.exitCode, 0);
  assert.equal(run.spawnError, undefined);
  assert.deepEqual(run.lines, ['{"type":"system","subtype":"init"}', '{"type":"result","subtype":"success"}']);
  const seen = JSON.parse(readFileSync(record, "utf8")) as { args: string[]; cwd: string };
  assert.deepEqual(seen.args, checkerArgs(["NVDA", "LABT"], checkerPrompt()));
  assert.equal(seen.cwd.endsWith("work"), true);
  const flag = (name: string) => seen.args[seen.args.indexOf(name) + 1];
  assert.equal(seen.args[1], "Symbols: NVDA, LABT");
  assert.equal(flag("--model"), CHECKER_MODEL);
  assert.equal(flag("--effort"), CHECKER_EFFORT);
  assert.equal(flag("--allowedTools"), CHECKER_TOOL);
  assert.equal(CHECKER_TOOL, "mcp__coinbase__coinbase_products_get");
  assert.equal(flag("--permission-mode"), "dontAsk");
  assert.equal(flag("--output-format"), "stream-json");
  assert.equal(flag("--max-turns"), String(CHECKER_MAX_TURNS));
  assert.equal(flag("--max-budget-usd"), String(CHECKER_MAX_BUDGET_USD));
  assert.ok(seen.args.includes("--verbose"));
  assert.ok(!seen.args.includes("--no-session-persistence"), "Claude keeps its own transcript of every session");
  assert.ok(!seen.args.includes("--bare"));
});

test("a non-zero exit is reported with the lines that were printed", async () => {
  const run = await start("exit3");
  assert.equal(run.exitCode, 3);
  assert.equal(run.lines.length, 1);
  assert.equal(run.timedOut, false);
});

test("a run that takes too long is stopped and marked as timed out", async () => {
  const run = await start("hang", undefined, 300);
  assert.equal(run.timedOut, true);
  assert.equal(run.aborted, false);
  assert.equal(run.exitCode, null);
  assert.equal(run.lines.length, 1);
});

test("the shutdown signal stops a running session and marks it aborted", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const run = await start("hang", controller.signal);
  assert.equal(run.aborted, true);
  assert.equal(run.timedOut, false);
});

test("a signal that is already aborted does not leave a process running", async () => {
  const controller = new AbortController();
  controller.abort();
  const run = await start("hang", controller.signal);
  assert.equal(run.aborted, true);
});

test("a program that does not exist is reported, not thrown", async () => {
  const run = await runClaudeCheck(["NVDA"], undefined, { bin: join(dir, "does-not-exist"), workDir });
  assert.match(run.spawnError ?? "", /ENOENT/);
  assert.equal(run.exitCode, null);
  assert.deepEqual(run.lines, []);
  assert.equal(existsSync(workDir), true);
});
