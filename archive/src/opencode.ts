import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CLEANUP_TIMEOUT_MS,
  KILL_GRACE_MS,
  modelFor,
  R2_SESSION_EXPORTS_PREFIX,
  ROOT,
} from "./config.ts";
import type { AgentTask } from "./config.ts";
import { pushError } from "./logging/errors.ts";
import { uploadToR2 } from "./storage/r2.ts";
import type { RunResult } from "./types.ts";

const STDERR_TAIL_BYTES = 4096;

interface OpencodeEvent {
  type?: string;
  sessionID?: string;
  part?: { text?: string; metadata?: { openai?: { phase?: string } } };
}

interface Outcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError?: string;
  sessionId?: string;
  finalText?: string;
  lastText?: string;
  errorEvents: string[];
  stderrTail: string;
}

/** Runs `opencode run`, reading its JSON event stream. Stdin must be closed or opencode hangs. */
function runProcess(args: string[], timeoutMs: number, signal: AbortSignal): Promise<Outcome> {
  return new Promise((resolve) => {
    const outcome: Outcome = { code: null, signal: null, timedOut: false, errorEvents: [], stderrTail: "" };
    const child = spawn("opencode", args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let buffer = "";
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const addStderr = (text: string) => {
      outcome.stderrTail = (outcome.stderrTail + text).slice(-STDERR_TAIL_BYTES);
    };

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let event: OpencodeEvent;
      try {
        event = JSON.parse(line);
      } catch {
        addStderr(line + "\n");
        return;
      }
      if (event.sessionID) outcome.sessionId ??= event.sessionID;
      if (event.type === "text" && event.part?.text) {
        outcome.lastText = event.part.text;
        if (event.part.metadata?.openai?.phase === "final_answer") outcome.finalText = event.part.text;
      }
      if (event.type === "error") outcome.errorEvents.push(line.slice(0, 2000));
    };

    const stop = () => {
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    };

    const timeout = setTimeout(() => {
      outcome.timedOut = true;
      stop();
    }, timeoutMs);

    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", stop);
      if (buffer) handleLine(buffer);
      resolve(outcome);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", addStderr);
    child.on("error", (err) => {
      outcome.spawnError = err.message;
      finish();
    });
    child.on("close", (code, sig) => {
      outcome.code = code;
      outcome.signal = sig;
      finish();
    });
  });
}

export interface ExecResult {
  ok: boolean;
  detail: string;
}

/**
 * Short opencode subcommand (export, session delete) with a hard timeout.
 * Stdout goes to stdoutFile, or is discarded. It must not be a pipe: `opencode export` truncates its output there.
 */
export function exec(args: string[], stdoutFile?: string): Promise<ExecResult> {
  return new Promise((resolve) => {
    const stdoutFd = stdoutFile ? openSync(stdoutFile, "w") : "ignore";
    const child = spawn("opencode", args, { cwd: ROOT, stdio: ["ignore", stdoutFd, "pipe"] });
    if (typeof stdoutFd === "number") closeSync(stdoutFd);
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const done = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, detail });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, CLEANUP_TIMEOUT_MS);

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES)));
    child.on("error", (err) => done(false, err.message));
    child.on("close", (code, sig) => {
      if (timedOut) return done(false, `timed out after ${CLEANUP_TIMEOUT_MS / 1000}s`);
      if (code !== 0) return done(false, `exit code ${code ?? sig}: ${stderr.trim()}`);
      done(true, stderr.trim());
    });
  });
}

/**
 * A run stopped before opencode printed its first event has a session we never saw the id of.
 * Titles contain the run's start time, so the session can still be found by its title.
 */
async function findSessionByTitle(title: string): Promise<string | undefined> {
  const file = path.join(os.tmpdir(), `opencode-sessions-${process.pid}-${Date.now()}.txt`);
  try {
    const listed = await exec(["session", "list"], file);
    if (!listed.ok) return undefined;
    const line = (await readFile(file, "utf8")).split("\n").find((l) => l.includes(title));
    return line?.match(/\bses_[A-Za-z0-9]+/)?.[0];
  } catch {
    return undefined;
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * Exports the session, uploads it to R2 and deletes it from opencode only once R2 has confirmed it. A failed step keeps the session and sends an error.
 * `opencode export` must write to a file, so it goes to a temporary file in the OS temp folder, which is always removed.
 */
async function archiveSession(task: AgentTask, sessionId: string, startedAt: Date, signal: AbortSignal): Promise<void> {
  const iso = startedAt.toISOString();
  const key = `${R2_SESSION_EXPORTS_PREFIX}/${task.exportsDir}/${iso.slice(0, 10)}/${iso.slice(11, 19).replaceAll(":", "-")}.json`;
  const tmp = path.join(os.tmpdir(), `opencode-export-${process.pid}-${sessionId}.json`);

  let failure = "";
  try {
    const exported = await exec(["export", sessionId], tmp);
    if (exported.ok) {
      const text = await readFile(tmp, "utf8");
      JSON.parse(text);
      const uploaded = await uploadToR2(key, text, signal);
      if (!uploaded.ok) {
        pushError(`export (${task.name}): upload to R2 failed, session not deleted: ${uploaded.error} | Key: ${key} [session ${sessionId}]`);
        return;
      }
    } else {
      failure = exported.detail;
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  } finally {
    await rm(tmp, { force: true });
  }
  if (failure) {
    pushError(`export (${task.name}): export failed, session not deleted: ${failure} [session ${sessionId}]`);
    return;
  }

  const deleted = await exec(["session", "delete", sessionId]);
  if (!deleted.ok) {
    pushError(`delete (${task.name}): delete failed: ${deleted.detail} [session ${sessionId}, exported to ${key}]`);
  }
}

/** Runs the task's agent in a fresh session with `message` as the first message, then exports the session to R2 and deletes it. */
export async function runTask(task: AgentTask, message: string, signal: AbortSignal): Promise<RunResult> {
  const startedAt = new Date();
  const title = `${task.name} ${startedAt.toISOString()}`;
  const { model, variant } = modelFor(task);
  const args = [
    "run",
    "--agent", task.name,
    "--model", model,
    "--variant", variant,
    "--format", "json",
    "--title", title,
    "--dir", ROOT,
    message,
  ];

  const outcome = await runProcess(args, task.timeoutMs, signal);
  const endedAt = new Date();
  const text = (outcome.finalText ?? outcome.lastText)?.trim();

  let result: RunResult;
  if (signal.aborted) {
    console.log(`[${endedAt.toISOString()}] ${task.name}: run interrupted by shutdown`);
    result = { status: "interrupted", endedAt };
  } else {
    const problems: string[] = [];
    if (outcome.spawnError) problems.push(`could not start opencode: ${outcome.spawnError}`);
    if (outcome.timedOut) problems.push(`timed out after ${task.timeoutMs / 60000} minutes and was killed`);
    else if (outcome.signal) problems.push(`killed by signal ${outcome.signal}`);
    else if (outcome.code) problems.push(`exit code ${outcome.code}`);
    if (outcome.errorEvents.length) problems.push(`error event in stream: ${outcome.errorEvents.join(" | ")}`);
    if (!outcome.sessionId) problems.push("no session id in output");
    if (!text) problems.push("no final text in output");

    if (problems.length || !text) {
      pushError(`run (${task.name}): ${problems.join("; ")} [session ${outcome.sessionId ?? "none"}, exit code ${outcome.code}, signal ${outcome.signal}]${outcome.stderrTail ? ` stderr: ${outcome.stderrTail}` : ""}`);
      result = { status: "failed", endedAt };
    } else {
      result = { status: "ok", text, endedAt };
    }
  }

  const sessionId = outcome.sessionId ?? (await findSessionByTitle(title));
  if (sessionId) {
    await archiveSession(task, sessionId, startedAt, signal);
  } else {
    pushError(`cleanup (${task.name}): no session id was produced, nothing to export or delete`);
  }
  return result;
}
