// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { GIT_SYNC_SCOPE } from "../config.ts";
import { describeError } from "../logging/errors.ts";

export interface GitContext {
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  env: NodeJS.ProcessEnv;
}

export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

export type GitRunner = (args: string[], context: GitContext) => Promise<GitResult>;

export const runGit: GitRunner = (args, { cwd, timeoutMs, signal, env }) =>
  new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: timeoutMs, signal, maxBuffer: 16 * 1024 * 1024, env }, (error, stdout, stderr) => {
      const timedOut = error !== null && "killed" in error && error.killed === true && signal?.aborted !== true;
      resolve({ ok: error === null, out: stdout, err: `${stderr}${timedOut ? " (timed out)" : error && !stderr ? ` ${error.message}` : ""}` });
    });
  });

// Everything this sync may ever ask git to do. It never pulls, rebases, merges, resets, stashes or checks out.
const ALLOWED_COMMANDS = new Set(["rev-parse", "status", "add", "commit", "push", "log"]);

// Never part of a commit: files that are only half written, like a cursor temp file.
const EXCLUDE = ":(exclude,glob)**/*.tmp";

const REMOTE_AHEAD = /non-fast-forward|fetch first|tip of your current branch is behind/i;

export interface GitSyncOptions {
  stateDir: string;
  scope?: string;
  branch: string;
  bot: { name: string; email: string };
  timeoutMs: number;
  staleMs: number;
  alert: (message: string) => void;
  notice: (message: string) => void;
  runGit?: GitRunner;
  now?: () => number;
}

export interface CommitResult {
  status: "committed" | "nothing" | "skipped" | "failed";
  files?: number;
  reason?: string;
}

export interface PushResult {
  status: "pushed" | "nothing" | "skipped" | "failed";
  reason?: string;
}

export interface RoundResult {
  status: "done" | "off" | "aborted";
  commit?: CommitResult;
  push?: PushResult;
}

// Credentials never belong in a message: a remote address can carry them.
const clean = (text: string): string => text.replace(/\/\/[^/@\s]+@/g, "//***@").replace(/\s+/g, " ").trim().slice(0, 400);

function subcommand(args: string[]): string {
  let index = 0;
  while (args[index] === "-c") index += 2;
  return args[index] ?? "";
}

export function createGitSync(options: GitSyncOptions) {
  const scope = options.scope ?? GIT_SYNC_SCOPE;
  const exec = options.runGit ?? runGit;
  const now = options.now ?? Date.now;
  const { stateDir, branch, bot } = options;

  let broken = false;
  let chain: Promise<unknown> = Promise.resolve();
  const failures = { commit: 0, push: 0, ahead: 0 };
  let failedRounds = 0;
  let alerted = false;
  let lastSyncedAt = now();
  let lastStaleAlertAt = 0;

  function git(args: string[], cwd: string, signal: AbortSignal | undefined): Promise<GitResult> {
    const name = subcommand(args);
    if (!ALLOWED_COMMANDS.has(name)) throw new Error(`git ${name} is not allowed`);
    if (name === "add" || name === "commit") {
      const specs = args.slice(args.indexOf("--") + 1);
      if (args.indexOf("--") === -1 || !specs.every((spec) => spec === scope || spec === EXCLUDE)) {
        throw new Error(`git ${name} must name only ${scope}`);
      }
    }
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", LC_ALL: "C" };
    return exec(args, { cwd, timeoutMs: options.timeoutMs, signal, env });
  }

  function say(message: string): void {
    options.alert(message);
    alerted = true;
  }

  function turnOff(message: string): RoundResult {
    broken = true;
    say(message);
    return { status: "off" };
  }

  // Finds the repository and checks that the state folder really is <repo>/<scope> (not a symlink or another folder).
  async function locate(signal: AbortSignal | undefined): Promise<{ top: string } | RoundResult | { failed: string }> {
    const parent = path.dirname(stateDir);
    const found = await git(["rev-parse", "--show-toplevel"], parent, signal);
    if (!found.ok) {
      if (signal?.aborted) return { status: "aborted" };
      if (/not a git repository/i.test(found.err)) {
        return turnOff(`git-sync: ${parent} is not inside a git repository, so the state is not saved to git; the sync is off until nexus restarts`);
      }
      return { failed: `git did not answer: ${clean(found.err)}` };
    }
    const top = found.out.trim();
    let relative: string;
    try {
      const realTop = realpathSync(top);
      const realState = existsSync(stateDir) ? realpathSync(stateDir) : path.join(realpathSync(parent), path.basename(stateDir));
      relative = path.relative(realTop, realState).split(path.sep).join("/");
    } catch (error) {
      return { failed: `could not resolve the state folder: ${error instanceof Error ? error.name : "error"}` };
    }
    if (relative !== scope) {
      return turnOff(`git-sync: the state folder resolves to "${relative}" instead of "${scope}", so nothing is synced; the sync is off until nexus restarts`);
    }
    return { top };
  }

  async function notReady(top: string, signal: AbortSignal | undefined): Promise<{ reason: string; failed?: boolean } | undefined> {
    const current = await git(["rev-parse", "--abbrev-ref", "HEAD"], top, signal);
    if (!current.ok) return { reason: `git did not answer: ${clean(current.err)}`, failed: true };
    if (current.out.trim() !== branch) return { reason: `${current.out.trim()} is checked out, not ${branch}` };
    for (const name of ["index.lock", "MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      const where = await git(["rev-parse", "--git-path", name], top, signal);
      if (where.ok && existsSync(path.resolve(top, where.out.trim()))) return { reason: `git is busy (${name})` };
    }
    return undefined;
  }

  async function commitStep(top: string, signal: AbortSignal | undefined): Promise<CommitResult> {
    if (!existsSync(stateDir)) return { status: "nothing" };
    const status = await git(["status", "--porcelain", "--untracked-files=all", "--", scope, EXCLUDE], top, signal);
    if (!status.ok) return { status: "failed", reason: clean(status.err) };
    const files = status.out.split("\n").filter(Boolean).length;
    if (files === 0) return { status: "nothing" };

    const added = await git(["add", "--", scope, EXCLUDE], top, signal);
    if (!added.ok) return { status: "failed", reason: clean(added.err) };
    const message = `Auto-sync ${scope} ${new Date(now()).toISOString()} (${files} file${files === 1 ? "" : "s"})`;
    const committed = await git(
      [
        "-c", `user.name=${bot.name}`,
        "-c", `user.email=${bot.email}`,
        "-c", "commit.gpgsign=false",
        "-c", "core.hooksPath=/dev/null",
        "commit", "--no-verify", "--quiet", "-m", message, "--", scope, EXCLUDE,
      ],
      top,
      signal,
    );
    if (!committed.ok) {
      if (/nothing (added )?to commit|no changes added/i.test(`${committed.out}${committed.err}`)) return { status: "nothing" };
      return { status: "failed", reason: clean(committed.err || committed.out) };
    }
    return { status: "committed", files };
  }

  async function pushStep(top: string, signal: AbortSignal | undefined): Promise<PushResult> {
    const upstream = await git(["rev-parse", "--abbrev-ref", "@{u}"], top, signal);
    if (!upstream.ok) return { status: "failed", reason: `${branch} has no upstream branch to push to` };
    const unpushed = await git(["log", "--format=%an", "@{u}..HEAD"], top, signal);
    if (!unpushed.ok) return { status: "failed", reason: clean(unpushed.err) };
    const authors = unpushed.out.split("\n").filter(Boolean);
    if (authors.length === 0) return { status: "nothing" };
    if (authors.some((author) => author !== bot.name)) {
      return { status: "skipped", reason: "there are unpushed commits that are not the bot's" };
    }
    const [remote] = upstream.out.trim().split("/");
    const pushed = await git(["push", "--quiet", "--no-verify", remote!, `HEAD:refs/heads/${branch}`], top, signal);
    return pushed.ok ? { status: "pushed" } : { status: "failed", reason: clean(pushed.err || pushed.out) };
  }

  // A step that keeps failing is worth one message: the 3rd failure in a row, then every 6th. A remote that is ahead needs a human, so it alerts at once.
  function report(kind: "commit" | "push", result: CommitResult | PushResult): void {
    if (result.status !== "failed") {
      if (result.status !== "skipped") failures[kind] = 0;
      if (kind === "push" && result.status !== "skipped") failures.ahead = 0;
      return;
    }
    const reason = result.reason ?? "unknown reason";
    if (kind === "push" && REMOTE_AHEAD.test(reason)) {
      failures.ahead += 1;
      if (failures.ahead === 1 || (failures.ahead - 1) % 6 === 0) {
        say(`git-sync: the push was rejected because the remote ${branch} has commits this checkout does not have. Nexus never pulls or rebases, so sync it by hand: ${reason}`);
      }
      return;
    }
    failures[kind] += 1;
    const count = failures[kind];
    if (count === 3 || (count > 3 && (count - 3) % 6 === 0)) {
      say(
        kind === "push"
          ? `git-sync: the push has failed ${count} times in a row, so the state is only committed here: ${reason}`
          : `git-sync: committing has failed ${count} times in a row, so the state is not saved to git: ${reason}`,
      );
    }
  }

  function finish(commit: CommitResult, push: PushResult | undefined): void {
    const synced = (commit.status === "committed" || commit.status === "nothing") && (push?.status === "pushed" || push?.status === "nothing");
    const problem = [commit, push].find((step) => step && (step.status === "failed" || step.status === "skipped"));
    if (synced) {
      lastSyncedAt = now();
      if (alerted) options.notice(`git-sync: recovered after ${failedRounds} problem rounds`);
      failedRounds = 0;
      alerted = false;
      return;
    }
    if (problem) failedRounds += 1;
    const stale = now() - lastSyncedAt;
    if (stale >= options.staleMs && now() - lastStaleAlertAt >= options.staleMs) {
      lastStaleAlertAt = now();
      say(`git-sync: the state has not reached the remote for ${Math.round(stale / 60_000)} minutes: ${problem?.reason ?? "no reason recorded"}`);
    }
  }

  async function round(signal: AbortSignal | undefined): Promise<RoundResult> {
    if (broken) return { status: "off" };
    const located = await locate(signal);
    if ("status" in located) return located;
    if ("failed" in located) {
      const commit: CommitResult = { status: "failed", reason: located.failed };
      report("commit", commit);
      finish(commit, undefined);
      return { status: "done", commit };
    }
    const { top } = located;

    const blocked = await notReady(top, signal);
    if (signal?.aborted) return { status: "aborted" };
    if (blocked) {
      const commit: CommitResult = { status: blocked.failed ? "failed" : "skipped", reason: blocked.reason };
      report("commit", commit);
      finish(commit, undefined);
      return { status: "done", commit };
    }

    const commit = await commitStep(top, signal);
    if (signal?.aborted) return { status: "aborted" };
    report("commit", commit);
    if (commit.status === "failed") {
      finish(commit, undefined);
      return { status: "done", commit };
    }
    const push = await pushStep(top, signal);
    if (signal?.aborted) return { status: "aborted" };
    report("push", push);
    finish(commit, push);
    return { status: "done", commit, push };
  }

  function serial(signal: AbortSignal | undefined): Promise<RoundResult> {
    const run = chain.then(
      () => safeRound(signal),
      () => safeRound(signal),
    );
    chain = run.catch(() => undefined);
    return run;
  }

  async function safeRound(signal: AbortSignal | undefined): Promise<RoundResult> {
    try {
      return await round(signal);
    } catch (error) {
      options.alert(`git-sync: unexpected error: ${describeError(error)}`);
      return { status: "done" };
    }
  }

  return {
    round: (signal?: AbortSignal): Promise<RoundResult> => serial(signal),
  };
}
