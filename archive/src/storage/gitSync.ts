// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  GIT_BOT, GIT_COMMAND_TIMEOUT_MS, GIT_SYNC_BRANCH, GIT_SYNC_ENABLED, GIT_SYNC_INTERVAL_MS, GIT_SYNC_PATHS, GIT_SYNC_RETRY_MS, ROOT,
} from "../config.ts";
import { pushError } from "../logging/errors.ts";

export interface GitSyncOptions {
  repoDir: string;
  /** What is committed, relative to repoDir. A path waits while any agent in `idle` is running. */
  paths: { path: string; idle: string[] }[];
  branch: string;
  bot: { name: string; email: string };
  intervalMs: number;
  retryMs: number;
  timeoutMs: number;
  enabled: boolean;
  isRunning(agent: string): boolean;
}

export interface CommitResult {
  status: "committed" | "nothing" | "skipped" | "failed";
  /** The paths that were left for a later round because an agent in them was running. */
  waiting: string[];
  files?: number;
  reason?: string;
}
export interface PushResult {
  status: "pushed" | "nothing" | "skipped" | "failed";
  reason?: string;
}
export interface SyncResult {
  commit?: CommitResult;
  push?: PushResult;
}

interface Git {
  ok: boolean;
  out: string;
  err: string;
}

/** Credentials never belong in a message. Git does not print them, but a remote address could carry them. */
/** Never part of a commit, whatever .gitignore says: files that are only half written, like STATE/schedule.json.tmp. */
const EXCLUDE = [":(exclude,glob)**/*.tmp"];

const clean = (text: string) => text.replace(/\/\/[^/@\s]+@/g, "//***@").replace(/\s+/g, " ").trim().slice(0, 400);

/**
 * Commits and pushes the runtime state (the agents' memory, the writers' bookmarks and indexes, STATE) so it is not only on this disk. It works inside the
 * checkout that is also worked in by hand, so it is careful: it only touches the listed paths, only on the sync branch, never while git is busy, and it
 * never pushes commits that are not its own. It never throws and never fails a flow: a problem is one error in Slack, and the next round tries again.
 */
export function createGitSync(options: GitSyncOptions) {
  const { repoDir, branch, bot } = options;
  let busyProbe = options.isRunning;
  let nextCommitAt = 0;
  let nextPushAt = 0;
  const failures = { commit: 0, push: 0 };
  let broken = false;
  let chain: Promise<unknown> = Promise.resolve();

  /** One git command in the repository, with a timeout and no prompts. */
  const git = (args: string[]): Promise<Git> =>
    new Promise((resolve) => {
      execFile(
        "git",
        args,
        { cwd: repoDir, timeout: options.timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", LC_ALL: "C" } },
        (error, stdout, stderr) => resolve({ ok: !error, out: stdout, err: `${stderr}${error && "killed" in error && error.killed ? " (timed out)" : error && !stderr ? ` ${error.message}` : ""}` }),
      );
    });

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work);
    chain = run.catch(() => undefined);
    return run;
  };

  const log = (message: string) => console.log(`[${new Date().toISOString()}] git sync: ${message}`);

  /**
   * Why the repository must not be touched right now, or undefined when it is fine. `hard` means it is not a repository at all. `failed` means git did not
   * answer (a timeout, say), which counts as a failed try. Anything else is just not a good moment.
   */
  async function notReady(): Promise<{ reason: string; hard?: boolean; failed?: boolean } | undefined> {
    const current = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!current.ok) {
      return /not a git repository/i.test(current.err) ? { reason: "not a git repository", hard: true } : { reason: `git did not answer: ${clean(current.err)}`, failed: true };
    }
    if (current.out.trim() !== branch) return { reason: `${current.out.trim()} is checked out, not ${branch}` };
    for (const name of ["index.lock", "MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      const where = await git(["rev-parse", "--git-path", name]);
      if (where.ok && existsSync(path.resolve(repoDir, where.out.trim()))) return { reason: `git is busy (${name})` };
    }
    return undefined;
  }

  async function commitStep(finished: string | undefined, ignoreBusy: boolean): Promise<CommitResult> {
    const ready = await notReady();
    if (ready?.hard) {
      broken = true;
      pushError(`git sync: ${repoDir} is not a git repository, so the state is not saved to git. The sync is off until the service restarts.`);
      return { status: "skipped", waiting: [], reason: ready.reason };
    }
    if (ready) return { status: ready.failed ? "failed" : "skipped", waiting: [], reason: ready.reason };

    const waiting = ignoreBusy ? [] : options.paths.filter((p) => p.idle.some((agent) => agent !== finished && busyProbe(agent))).map((p) => p.path);
    const include = options.paths.map((p) => p.path).filter((p) => !waiting.includes(p) && existsSync(path.join(repoDir, p)));
    if (include.length === 0) return { status: "nothing", waiting };
    const status = await git(["status", "--porcelain", "--", ...include, ...EXCLUDE]);
    if (!status.ok) return { status: "failed", waiting, reason: clean(status.err) };
    const files = status.out.split("\n").filter(Boolean).length;
    if (files === 0) return { status: "nothing", waiting };

    const added = await git(["add", "--", ...include, ...EXCLUDE]);
    if (!added.ok) return { status: "failed", waiting, reason: clean(added.err) };
    // Naming the paths again makes the commit take only them, whatever else is staged.
    const committed = await git([
      "-c", `user.name=${bot.name}`, "-c", `user.email=${bot.email}`, "-c", "commit.gpgsign=false",
      "commit", "--no-verify", "--quiet", "-m", `Auto-sync ${new Date().toISOString()} (${files} file${files === 1 ? "" : "s"})`, "--", ...include, ...EXCLUDE,
    ]);
    if (!committed.ok) {
      if (/nothing (added )?to commit|no changes added/i.test(`${committed.out}${committed.err}`)) return { status: "nothing", waiting };
      return { status: "failed", waiting, reason: clean(committed.err || committed.out) };
    }
    return { status: "committed", waiting, files };
  }

  async function pushStep(): Promise<PushResult> {
    const ready = await notReady();
    if (ready) return { status: ready.failed ? "failed" : "skipped", reason: ready.reason };
    const upstream = await git(["rev-parse", "--abbrev-ref", "@{u}"]);
    if (!upstream.ok) return { status: "failed", reason: `${branch} has no upstream branch to push to` };
    const unpushed = await git(["log", "--format=%an", "@{u}..HEAD"]);
    if (!unpushed.ok) return { status: "failed", reason: clean(unpushed.err) };
    const authors = unpushed.out.split("\n").filter(Boolean);
    if (authors.length === 0) return { status: "nothing" };
    if (authors.some((author) => author !== bot.name)) return { status: "skipped", reason: "there are unpushed commits that are not the bot's" };

    const [remote] = upstream.out.trim().split("/");
    const pushed = await git(["push", "--quiet", "--no-verify", remote, `HEAD:refs/heads/${branch}`]);
    return pushed.ok ? { status: "pushed" } : { status: "failed", reason: clean(pushed.err || pushed.out) };
  }

  /** A step that keeps failing is worth one message: on the 3rd failure in a row, then every 6th after that. A success starts the count again. */
  function count(kind: "commit" | "push", status: string, reason: string | undefined) {
    if (status !== "failed") {
      if (status !== "skipped") failures[kind] = 0;
      return;
    }
    failures[kind]++;
    const n = failures[kind];
    if (n === 3 || (n > 3 && (n - 3) % 6 === 0)) {
      pushError(kind === "push"
        ? `git sync: the push to origin has failed ${n} times in a row, so the state is only committed here: ${reason ?? "unknown reason"}`
        : `git sync: committing has failed ${n} times in a row, so the state is not saved to git: ${reason ?? "unknown reason"}`);
    }
  }

  async function round(finished: string | undefined, nowMs: number, force: boolean): Promise<SyncResult> {
    const result: SyncResult = {};
    let tryPush = force || nowMs >= nextPushAt;
    if (force || nowMs >= nextCommitAt) {
      result.commit = await commitStep(finished, force);
      count("commit", result.commit.status, result.commit.reason);
      const complete = result.commit.status === "committed" || result.commit.status === "nothing";
      nextCommitAt = nowMs + (complete && result.commit.waiting.length === 0 ? options.intervalMs : options.retryMs);
      if (result.commit.status === "committed") log(`committed ${result.commit.files} file(s)${result.commit.waiting.length ? `, left for later (running): ${result.commit.waiting.join(", ")}` : ""}`);
      tryPush = result.commit.status !== "failed";
    }
    if (tryPush && !broken) {
      result.push = await pushStep();
      count("push", result.push.status, result.push.reason);
      nextPushAt = nowMs + (result.push.status === "pushed" || result.push.status === "nothing" ? options.intervalMs : options.retryMs);
      if (result.push.status === "pushed") log("pushed");
      else if (result.push.status === "failed") log(`push failed: ${result.push.reason}`);
    }
    return result;
  }

  return {
    /** Called when an agent's flow has ended. Does a round if it is due: commit what changed, then push. */
    onFlowEnd(finished: string, now: number = Date.now()): Promise<SyncResult> {
      if (!options.enabled || broken) return Promise.resolve({});
      return serial(async () => {
        try {
          return await round(finished, now, false);
        } catch (err) {
          pushError(`git sync: unexpected error: ${err instanceof Error ? err.message : String(err)}`);
          return {};
        }
      });
    },
    /** One last round at shutdown, whatever the interval says. Everything has stopped by then. */
    flush(): Promise<SyncResult> {
      if (!options.enabled || broken) return Promise.resolve({});
      return serial(async () => {
        try {
          return await round(undefined, Date.now(), true);
        } catch (err) {
          pushError(`git sync: unexpected error: ${err instanceof Error ? err.message : String(err)}`);
          return {};
        }
      });
    },
    setBusyProbe(probe: (agent: string) => boolean) {
      busyProbe = probe;
    },
  };
}

const defaults = createGitSync({
  repoDir: ROOT,
  paths: GIT_SYNC_PATHS,
  branch: GIT_SYNC_BRANCH,
  bot: GIT_BOT,
  intervalMs: GIT_SYNC_INTERVAL_MS,
  retryMs: GIT_SYNC_RETRY_MS,
  timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  enabled: GIT_SYNC_ENABLED,
  isRunning: () => false,
});

/** The service tells it which agents are running, so their files can wait. */
export const setBusyProbe = defaults.setBusyProbe;
export const syncOnFlowEnd = async (finished: string): Promise<void> => void (await defaults.onFlowEnd(finished));
export const syncAtShutdown = async (): Promise<void> => void (await defaults.flush());
