// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ABORT_AFTER_MS, ABORT_SETTLE_MS, CLEANUP_TIMEOUT_MS, HTTP_TIMEOUT_MS, PROJECT_DIR, SERVER_KILL_GRACE_MS, SERVER_START_TIMEOUT_MS,
  SESSION_START_TIMEOUT_MS, STATUS_POLL_MS, WRAP_UP_AFTER_MS,
} from "./config.ts";
import { pushError } from "./logging/errors.ts";
import { sleep } from "./storage/common.ts";

export interface OpencodeServer {
  baseUrl: string;
  authorization: string;
  stop: () => Promise<void>;
}

export interface SessionTimers {
  wrapUpAfterMs: number;
  abortAfterMs: number;
  pollMs: number;
  startTimeoutMs: number;
  settleMs: number;
}

export interface SessionInput {
  title: string;
  agent: string;
  model: { providerID: string; modelID: string };
  variant: string;
  kickoff: string;
  wrapUp: string;
}

export interface SessionOutcome {
  sessionId: string;
  how: "finished" | "aborted" | "interrupted";
  wrapUpSent: boolean;
  error: string | undefined;
}

export const DEFAULT_TIMERS: SessionTimers = {
  wrapUpAfterMs: WRAP_UP_AFTER_MS,
  abortAfterMs: ABORT_AFTER_MS,
  pollMs: STATUS_POLL_MS,
  startTimeoutMs: SESSION_START_TIMEOUT_MS,
  settleMs: ABORT_SETTLE_MS,
};

const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

async function killProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), SERVER_KILL_GRACE_MS);
  await closed;
  clearTimeout(timer);
}

// One server per run, on a random loopback port with a random password. Stopping it also ends any sub-agent sessions.
export async function startServer(): Promise<OpencodeServer> {
  const password = randomBytes(16).toString("hex");
  const child = spawn("opencode", ["serve", "--port", "0", "--hostname", "127.0.0.1"], {
    cwd: PROJECT_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
  });
  try {
    const baseUrl = await new Promise<string>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error(`opencode server did not start within ${SERVER_START_TIMEOUT_MS / 1000}s`)), SERVER_START_TIMEOUT_MS);
      const onData = (chunk: string) => {
        output += chunk;
        const match = /listening on (https?:\/\/\S+)/.exec(output);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", onData);
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", onData);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        reject(new Error(`opencode server exited with code ${code} before it was ready: ${output.trim().slice(-300)}`));
      });
    });
    return { baseUrl, authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`, stop: () => killProcess(child) };
  } catch (err) {
    await killProcess(child);
    throw err;
  }
}

async function api(server: OpencodeServer, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: server.authorization },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`opencode ${method} ${path} answered HTTP ${response.status}`);
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

async function isBusy(server: OpencodeServer, id: string): Promise<boolean> {
  const statuses = (await api(server, "GET", "/session/status")) as Record<string, { type?: string }> | null;
  const type = statuses?.[id]?.type ?? "idle";
  return type !== "idle";
}

async function lastError(server: OpencodeServer, id: string): Promise<string | undefined> {
  try {
    const messages = (await api(server, "GET", `/session/${id}/message`)) as { info?: { role?: string; error?: { name?: string; data?: { message?: string } } } }[];
    const failed = [...messages].reverse().find((message) => message.info?.role === "assistant");
    const error = failed?.info?.error;
    return error ? `${error.name ?? "error"}: ${error.data?.message ?? "no detail"}` : undefined;
  } catch {
    return undefined;
  }
}

async function abortSession(server: OpencodeServer, id: string, settleMs: number): Promise<void> {
  try {
    await api(server, "POST", `/session/${id}/abort`);
  } catch (err) {
    pushError(`opencode abort failed: ${errorText(err)} | Session: ${id}`);
    return;
  }
  const until = Date.now() + settleMs;
  while (Date.now() < until) {
    try {
      if (!(await isBusy(server, id))) return;
    } catch {
      return;
    }
    await sleep(500);
  }
}

// Starts the session, sends the wrap-up message and aborts on the timers, and returns when the session is idle, aborted, or interrupted by the signal.
export async function runSession(server: OpencodeServer, input: SessionInput, signal: AbortSignal, timers: SessionTimers = DEFAULT_TIMERS): Promise<SessionOutcome> {
  const created = (await api(server, "POST", "/session", { title: input.title })) as { id?: string } | null;
  const id = created?.id;
  if (!id) throw new Error("opencode did not return a session id");

  const send = (text: string) => api(server, "POST", `/session/${id}/prompt_async`, { agent: input.agent, model: input.model, variant: input.variant, parts: [{ type: "text", text }] });
  await send(input.kickoff);

  const startedAt = Date.now();
  let wrapUpSent = false;
  let seenBusy = false;
  let failures = 0;
  const outcome = (how: SessionOutcome["how"], error?: string): SessionOutcome => ({ sessionId: id, how, wrapUpSent, error });

  for (;;) {
    await sleep(timers.pollMs, signal);
    const elapsed = Date.now() - startedAt;
    if (signal.aborted) {
      await abortSession(server, id, timers.settleMs);
      return outcome("interrupted");
    }
    if (elapsed >= timers.abortAfterMs) {
      await abortSession(server, id, timers.settleMs);
      return outcome("aborted");
    }
    if (!wrapUpSent && elapsed >= timers.wrapUpAfterMs) {
      wrapUpSent = true;
      try {
        await send(input.wrapUp);
      } catch (err) {
        pushError(`opencode wrap-up message could not be sent: ${errorText(err)} | Session: ${id}`);
      }
    }
    let busy: boolean;
    try {
      busy = await isBusy(server, id);
      failures = 0;
    } catch (err) {
      if (++failures >= 5) throw err;
      continue;
    }
    if (busy) seenBusy = true;
    else if (seenBusy) return outcome("finished", await lastError(server, id));
    else if (elapsed >= timers.startTimeoutMs) throw new Error("the session never started");
  }
}

async function exec(args: string[], stdoutFile?: string): Promise<void> {
  const fd = stdoutFile ? openSync(stdoutFile, "w") : undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("opencode", args, { stdio: ["ignore", fd ?? "ignore", "pipe"] });
      let stderr = "";
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-500);
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`opencode ${args[0]} timed out after ${CLEANUP_TIMEOUT_MS / 1000}s`));
      }, CLEANUP_TIMEOUT_MS);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`opencode ${args.join(" ")} exited with code ${code}: ${stderr.trim()}`));
      });
    });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// `opencode export` must write to a file: through a pipe its output is cut short.
export async function exportSessionText(sessionId: string): Promise<string> {
  const file = join(tmpdir(), `opencode-export-${process.pid}-${sessionId}.json`);
  try {
    await exec(["export", sessionId], file);
    return await readFile(file, "utf8");
  } finally {
    await rm(file, { force: true });
  }
}
export const deleteSession = (sessionId: string) => exec(["session", "delete", sessionId]);
