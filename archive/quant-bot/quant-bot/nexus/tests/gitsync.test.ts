import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createGitSyncJob } from "../src/jobs/git-sync.ts";
import { createGitSync, runGit, type GitRunner } from "../src/state/gitSync.ts";

// Git must not read the developer's own configuration, and every repository here lives in a temp folder.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const bot = { name: "nexus-bot", email: "nexus-bot@nexus.invalid" };
const root = mkdtempSync(path.join(tmpdir(), "nexus-gitsync-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const humanEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "human",
  GIT_AUTHOR_EMAIL: "human@example.test",
  GIT_COMMITTER_NAME: "human",
  GIT_COMMITTER_EMAIL: "human@example.test",
};

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: humanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

let counter = 0;

function makeRepo() {
  const base = path.join(root, `case-${++counter}`);
  mkdirSync(base, { recursive: true });
  const remote = path.join(base, "remote.git");
  const work = path.join(base, "work");
  sh(base, "init", "--bare", "-b", "main", remote);
  sh(base, "init", "-b", "main", work);
  mkdirSync(path.join(work, "nexus", "state"), { recursive: true });
  writeFileSync(path.join(work, "nexus", "other.txt"), "other\n");
  writeFileSync(path.join(work, "keep.txt"), "keep\n");
  sh(work, "add", ".");
  sh(work, "commit", "-m", "initial");
  sh(work, "remote", "add", "origin", remote);
  sh(work, "push", "-u", "origin", "main");
  const state = path.join(work, "nexus", "state");
  return {
    base,
    remote,
    work,
    state,
    git: (...args: string[]) => sh(work, ...args).trim(),
    remoteHead: () => sh(remote, "rev-parse", "main").trim(),
    count: () => Number(sh(work, "rev-list", "--count", "HEAD").trim()),
    write: (name: string, text = "1\n") => {
      mkdirSync(state, { recursive: true });
      writeFileSync(path.join(state, name), text);
    },
  };
}

type Repo = ReturnType<typeof makeRepo>;

function makeSync(repo: Repo, extra: Partial<Parameters<typeof createGitSync>[0]> = {}) {
  const alerts: string[] = [];
  const notices: string[] = [];
  const sync = createGitSync({
    stateDir: repo.state,
    branch: "main",
    bot,
    timeoutMs: 15_000,
    staleMs: 2 * 60 * 60 * 1000,
    alert: (message) => alerts.push(message),
    notice: (message) => notices.push(message),
    ...extra,
  });
  return { sync, alerts, notices };
}

describe("git sync: what it commits", () => {
  it("commits and pushes only nexus/state, leaving staged and modified files elsewhere alone", async () => {
    const repo = makeRepo();
    const { sync, alerts } = makeSync(repo);
    repo.write("ingress-cursor.json", '{"cursor": 5}\n');
    writeFileSync(path.join(repo.work, "nexus", "other.txt"), "changed but not staged\n");
    writeFileSync(path.join(repo.work, "staged.txt"), "staged by the human\n");
    repo.git("add", "staged.txt");

    const result = await sync.round();

    assert.equal(result.status, "done");
    assert.deepEqual(result.commit, { status: "committed", files: 1 });
    assert.deepEqual(result.push, { status: "pushed" });
    assert.deepEqual(alerts, []);

    const [author, subject, ...files] = repo.git("show", "--name-only", "--format=%an%n%s", "HEAD").split("\n").filter(Boolean);
    assert.equal(author, "nexus-bot");
    assert.match(subject!, /^Auto-sync nexus\/state \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \(1 file\)$/);
    assert.deepEqual(files, ["nexus/state/ingress-cursor.json"]);

    const status = sh(repo.work, "status", "--porcelain");
    assert.match(status, /^A {2}staged\.txt$/m);
    assert.match(status, /^ M nexus\/other\.txt$/m);
    assert.equal(repo.git("rev-parse", "HEAD"), repo.remoteHead());
  });

  it("does nothing when nothing changed", async () => {
    const repo = makeRepo();
    const { sync, alerts } = makeSync(repo);
    repo.write("ingress-cursor.json");
    await sync.round();
    const before = repo.count();

    const result = await sync.round();
    assert.deepEqual(result.commit, { status: "nothing" });
    assert.deepEqual(result.push, { status: "nothing" });
    assert.equal(repo.count(), before);
    assert.deepEqual(alerts, []);
  });

  it("does nothing when the state folder does not exist yet", async () => {
    const repo = makeRepo();
    rmSync(repo.state, { recursive: true, force: true });
    const { sync } = makeSync(repo);
    const result = await sync.round();
    assert.deepEqual(result.commit, { status: "nothing" });
    assert.deepEqual(result.push, { status: "nothing" });
  });

  it("never commits temp files: a temp file alone is nothing, and next to a real file it is left out", async () => {
    const repo = makeRepo();
    const { sync } = makeSync(repo);
    repo.write("ingress-cursor.json.tmp", "half written");
    assert.deepEqual((await sync.round()).commit, { status: "nothing" });

    repo.write("ingress-cursor.json", "whole\n");
    const result = await sync.round();
    assert.deepEqual(result.commit, { status: "committed", files: 1 });
    assert.deepEqual(repo.git("show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean), ["nexus/state/ingress-cursor.json"]);
  });

  it("counts every file, including those in a folder that is entirely new", async () => {
    const repo = makeRepo();
    const { sync } = makeSync(repo);
    repo.write("a.json");
    mkdirSync(path.join(repo.state, "sub"));
    writeFileSync(path.join(repo.state, "sub", "b.json"), "2\n");
    const result = await sync.round();
    assert.deepEqual(result.commit, { status: "committed", files: 2 });
    assert.match(repo.git("log", "-1", "--format=%s"), /\(2 files\)$/);
  });

  it("commits a deletion", async () => {
    const repo = makeRepo();
    const { sync } = makeSync(repo);
    repo.write("gone.json");
    await sync.round();
    rmSync(path.join(repo.state, "gone.json"));
    const result = await sync.round();
    assert.deepEqual(result.commit, { status: "committed", files: 1 });
    assert.equal(repo.git("show", "--name-status", "--format=", "HEAD"), "D\tnexus/state/gone.json");
  });

  it("respects .gitignore inside the state folder", async () => {
    const repo = makeRepo();
    writeFileSync(path.join(repo.work, ".gitignore"), "nexus/state/ignored.txt\n");
    repo.git("add", ".gitignore");
    repo.git("commit", "-m", "ignore a file");
    repo.git("push");
    const { sync } = makeSync(repo);
    repo.write("ignored.txt");
    repo.write("kept.json");
    const result = await sync.round();
    assert.deepEqual(result.commit, { status: "committed", files: 1 });
    assert.deepEqual(repo.git("show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean), ["nexus/state/kept.json"]);
  });
});

describe("git sync: when it must not touch the repository", () => {
  it("skips when another branch is checked out", async () => {
    const repo = makeRepo();
    const { sync, alerts } = makeSync(repo);
    repo.git("checkout", "-b", "feature");
    repo.write("ingress-cursor.json");
    const before = repo.count();
    const result = await sync.round();
    assert.equal(result.commit?.status, "skipped");
    assert.match(result.commit!.reason!, /feature is checked out, not main/);
    assert.equal(repo.count(), before);
    assert.deepEqual(alerts, []);
  });

  it("skips while git is busy (index.lock, an unfinished merge), and works again once it is not", async () => {
    const repo = makeRepo();
    const { sync } = makeSync(repo);
    repo.write("ingress-cursor.json");
    const lock = path.join(repo.work, ".git", "index.lock");
    writeFileSync(lock, "");
    assert.match((await sync.round()).commit!.reason!, /git is busy \(index\.lock\)/);
    rmSync(lock);

    const merge = path.join(repo.work, ".git", "MERGE_HEAD");
    writeFileSync(merge, `${repo.git("rev-parse", "HEAD")}\n`);
    assert.match((await sync.round()).commit!.reason!, /git is busy \(MERGE_HEAD\)/);
    rmSync(merge);

    assert.equal((await sync.round()).commit?.status, "committed");
  });

  it("commits, but does not push, when there are unpushed commits that are not its own", async () => {
    const repo = makeRepo();
    const { sync, alerts } = makeSync(repo);
    writeFileSync(path.join(repo.work, "keep.txt"), "a local human commit\n");
    repo.git("commit", "-am", "human work");
    const remoteBefore = repo.remoteHead();

    repo.write("ingress-cursor.json");
    const result = await sync.round();
    assert.equal(result.commit?.status, "committed");
    assert.equal(result.push?.status, "skipped");
    assert.match(result.push!.reason!, /not the bot's/);
    assert.equal(repo.remoteHead(), remoteBefore);
    assert.deepEqual(alerts, []);
  });

  it("is turned off, with one alert, when the folder is not inside a git repository", async () => {
    const base = path.join(root, `not-a-repo-${++counter}`);
    const stateDir = path.join(base, "nexus", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, "ingress-cursor.json"), "1\n");
    const alerts: string[] = [];
    const sync = createGitSync({ stateDir, branch: "main", bot, timeoutMs: 15_000, staleMs: 1e9, alert: (m) => alerts.push(m), notice: () => undefined });

    assert.equal((await sync.round()).status, "off");
    assert.equal((await sync.round()).status, "off");
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /is not inside a git repository, so the state is not saved to git; the sync is off until nexus restarts/);
  });

  it("is turned off when the state folder is not exactly nexus/state", async () => {
    const repo = makeRepo();
    const other = path.join(repo.work, "elsewhere", "state");
    mkdirSync(other, { recursive: true });
    const { sync, alerts } = makeSync(repo, { stateDir: other });
    const result = await sync.round();
    assert.equal(result.status, "off");
    assert.match(alerts[0]!, /resolves to "elsewhere\/state" instead of "nexus\/state"/);
  });

  it("refuses a state folder that is a symlink to somewhere else", async () => {
    const repo = makeRepo();
    const outside = path.join(repo.base, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "secret.txt"), "not for git\n");
    rmSync(repo.state, { recursive: true, force: true });
    symlinkSync(outside, repo.state);
    const { sync, alerts } = makeSync(repo);
    const before = repo.count();
    const result = await sync.round();
    assert.equal(result.status, "off");
    assert.equal(alerts.length, 1);
    assert.equal(repo.count(), before);
  });
});

describe("git sync: failures", () => {
  const breakRemote = (repo: Repo) => repo.git("remote", "set-url", "origin", path.join(repo.base, "missing.git"));
  const fixRemote = (repo: Repo) => repo.git("remote", "set-url", "origin", repo.remote);

  it("alerts on the 3rd failed push in a row, then every 6th, and announces recovery", async () => {
    const repo = makeRepo();
    const { sync, alerts, notices } = makeSync(repo);
    breakRemote(repo);
    repo.write("ingress-cursor.json");

    await sync.round();
    await sync.round();
    assert.deepEqual(alerts, []);
    await sync.round();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /^git-sync: the push has failed 3 times in a row, so the state is only committed here/);

    for (let i = 4; i <= 8; i++) await sync.round();
    assert.equal(alerts.length, 1);
    await sync.round();
    assert.equal(alerts.length, 2);
    assert.match(alerts[1]!, /failed 9 times in a row/);

    fixRemote(repo);
    const result = await sync.round();
    assert.deepEqual(result.push, { status: "pushed" });
    assert.equal(repo.git("rev-parse", "HEAD"), repo.remoteHead());
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /^git-sync: recovered after 9 problem rounds$/);
  });

  it("pushes earlier commits of its own that never got through", async () => {
    const repo = makeRepo();
    const { sync } = makeSync(repo);
    breakRemote(repo);
    repo.write("ingress-cursor.json", "1\n");
    assert.equal((await sync.round()).push?.status, "failed");
    repo.write("ingress-cursor.json", "2\n");
    assert.equal((await sync.round()).push?.status, "failed");
    fixRemote(repo);

    const result = await sync.round();
    assert.deepEqual(result.commit, { status: "nothing" });
    assert.deepEqual(result.push, { status: "pushed" });
    assert.equal(repo.git("rev-parse", "HEAD"), repo.remoteHead());
  });

  it("treats a remote that is ahead as an error at once, never pulls or rebases, and repeats only every 6th round", async () => {
    const repo = makeRepo();
    const { sync, alerts } = makeSync(repo);
    const other = path.join(repo.base, "other-clone");
    sh(repo.base, "clone", repo.remote, other);
    writeFileSync(path.join(other, "from-elsewhere.txt"), "pushed from another machine\n");
    sh(other, "add", ".");
    sh(other, "commit", "-m", "elsewhere");
    sh(other, "push");

    repo.write("ingress-cursor.json");
    const before = repo.count();
    const result = await sync.round();
    assert.equal(result.push?.status, "failed");
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /the remote main has commits this checkout does not have. Nexus never pulls or rebases/);
    assert.equal(repo.count(), before + 1);
    assert.equal(repo.git("rev-list", "--merges", "--count", "HEAD"), "0");

    for (let i = 2; i <= 6; i++) await sync.round();
    assert.equal(alerts.length, 1);
    await sync.round();
    assert.equal(alerts.length, 2);
  });

  it("never puts credentials from the remote address into an alert", async () => {
    const repo = makeRepo();
    const { sync, alerts } = makeSync(repo);
    repo.git("remote", "set-url", "origin", "https://someone:topsecret-token@127.0.0.1:1/owner/repo.git");
    repo.write("ingress-cursor.json");
    for (let i = 0; i < 3; i++) await sync.round();
    assert.equal(alerts.length, 1);
    assert.ok(!alerts[0]!.includes("topsecret-token"), alerts[0]);
  });

  it("scrubs credentials out of a git error message even when git itself leaves them in", async () => {
    const repo = makeRepo();
    const leaky: GitRunner = (args, context) =>
      args.includes("push")
        ? Promise.resolve({ ok: false, out: "", err: "fatal: unable to access 'https://someone:topsecret-token@example.test/owner/repo.git/': refused" })
        : runGit(args, context);
    const { sync, alerts } = makeSync(repo, { runGit: leaky });
    repo.write("ingress-cursor.json");
    for (let i = 0; i < 3; i++) await sync.round();
    assert.equal(alerts.length, 1);
    assert.ok(!alerts[0]!.includes("topsecret-token"), alerts[0]);
    assert.ok(alerts[0]!.includes("//***@example.test"), alerts[0]);
  });

  it("counts failed commits the same way", async () => {
    const repo = makeRepo();
    let failing = true;
    const runner: GitRunner = (args, context) =>
      failing && args.includes("commit") ? Promise.resolve({ ok: false, out: "", err: "commit exploded" }) : runGit(args, context);
    const { sync, alerts, notices } = makeSync(repo, { runGit: runner });

    for (let i = 1; i <= 9; i++) {
      repo.write("ingress-cursor.json", `${i}\n`);
      await sync.round();
      if (i === 2 || i === 8) assert.equal(alerts.length, i === 2 ? 0 : 1, `after round ${i}`);
    }
    assert.equal(alerts.length, 2);
    assert.match(alerts[0]!, /committing has failed 3 times in a row, so the state is not saved to git: commit exploded/);

    failing = false;
    repo.write("ingress-cursor.json", "fixed\n");
    assert.equal((await sync.round()).commit?.status, "committed");
    assert.equal(notices.length, 1);
  });

  it("warns when the state has not reached the remote for 2 hours, then at most once per 2 hours", async () => {
    const repo = makeRepo();
    let clock = 1_000_000;
    const { sync, alerts } = makeSync(repo, { now: () => clock });
    repo.git("checkout", "-b", "feature");
    repo.write("ingress-cursor.json");

    const minutes = (n: number) => n * 60_000;
    for (const at of [30, 60, 90]) {
      clock = 1_000_000 + minutes(at);
      await sync.round();
    }
    assert.deepEqual(alerts, []);
    clock = 1_000_000 + minutes(120);
    await sync.round();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /^git-sync: the state has not reached the remote for 120 minutes: feature is checked out, not main$/);

    clock = 1_000_000 + minutes(150);
    await sync.round();
    assert.equal(alerts.length, 1);
    clock = 1_000_000 + minutes(240);
    await sync.round();
    assert.equal(alerts.length, 2);
  });

  it("a round that is aborted alerts nothing and counts nothing", async () => {
    const repo = makeRepo();
    const hanging: GitRunner = (_args, { signal }) =>
      new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ ok: false, out: "", err: "aborted" }), { once: true }));
    const { sync, alerts } = makeSync(repo, { runGit: hanging });
    const controller = new AbortController();
    const running = sync.round(controller.signal);
    setTimeout(() => controller.abort(), 30);
    assert.equal((await running).status, "aborted");
    assert.deepEqual(alerts, []);
  });

  it("never throws: an unexpected error becomes one alert", async () => {
    const repo = makeRepo();
    const exploding: GitRunner = () => {
      throw new Error("runner blew up");
    };
    const { sync, alerts } = makeSync(repo, { runGit: exploding });
    assert.equal((await sync.round()).status, "done");
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /^git-sync: unexpected error: Error: runner blew up/);
  });
});

describe("git sync: it only ever does what it is allowed to", () => {
  it("uses only rev-parse, status, add, commit, push and log; add and commit name only nexus/state; no prompts", async () => {
    const repo = makeRepo();
    const calls: { args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }[] = [];
    const spy: GitRunner = (args, context) => {
      calls.push({ args, cwd: context.cwd, env: context.env, timeoutMs: context.timeoutMs });
      return runGit(args, context);
    };
    const { sync } = makeSync(repo, { runGit: spy });

    repo.write("ingress-cursor.json");
    await sync.round();
    await sync.round();
    repo.git("checkout", "-b", "feature");
    repo.write("ingress-cursor.json", "2\n");
    await sync.round();
    repo.git("checkout", "main");
    repo.git("remote", "set-url", "origin", path.join(repo.base, "missing.git"));
    await sync.round();

    const subcommands = new Set<string>();
    for (const { args } of calls) {
      let index = 0;
      while (args[index] === "-c") index += 2;
      subcommands.add(args[index]!);
    }
    for (const name of subcommands) assert.ok(["rev-parse", "status", "add", "commit", "push", "log"].includes(name), `git ${name} was run`);
    assert.ok(subcommands.has("commit") && subcommands.has("push") && subcommands.has("add"));

    for (const { args } of calls) {
      assert.ok(!args.includes("-A") && !args.includes("--all") && !args.includes("."), args.join(" "));
      if (args.includes("add") || args.includes("commit")) {
        const specs = args.slice(args.indexOf("--") + 1);
        assert.ok(args.includes("--") && specs.every((spec) => spec === "nexus/state" || spec.startsWith(":(exclude")), args.join(" "));
      }
    }
    for (const { env, cwd, timeoutMs } of calls) {
      assert.equal(env.GIT_TERMINAL_PROMPT, "0");
      assert.equal(timeoutMs, 15_000);
      assert.ok(cwd.startsWith(repo.work), cwd);
    }
  });
});

describe("the git-sync job", () => {
  it("runs every 10 minutes with a 120 s limit and its own deadline inside that", () => {
    const repo = makeRepo();
    const job = createGitSyncJob({ stateDir: repo.state, branch: "main", bot, timeoutMs: 15_000, staleMs: 1e9, alert: () => undefined, notice: () => undefined });
    assert.equal(job.name, "git-sync");
    assert.equal(job.everyMs, 600_000);
    assert.equal(job.maxRunMs, 120_000);
  });

  it("a run syncs the state, and flush does one last round", async () => {
    const repo = makeRepo();
    const job = createGitSyncJob({ stateDir: repo.state, branch: "main", bot, timeoutMs: 15_000, staleMs: 1e9, alert: () => undefined, notice: () => undefined });
    repo.write("ingress-cursor.json", "1\n");
    await job.run(new AbortController().signal);
    assert.equal(repo.git("rev-parse", "HEAD"), repo.remoteHead());

    repo.write("ingress-cursor.json", "2\n");
    await job.flush();
    assert.equal(repo.git("rev-parse", "HEAD"), repo.remoteHead());
    assert.equal(repo.count(), 3);
  });

  it("alerts when a round hits its own deadline, but not when it is aborted by shutdown", async () => {
    const repo = makeRepo();
    const hanging: GitRunner = (_args, { signal }) =>
      new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ ok: false, out: "", err: "aborted" }), { once: true }));
    const alerts: string[] = [];
    const job = createGitSyncJob({
      stateDir: repo.state,
      branch: "main",
      bot,
      timeoutMs: 15_000,
      staleMs: 1e9,
      alert: (message) => alerts.push(message),
      notice: () => undefined,
      runGit: hanging,
      runDeadlineMs: 40,
    });
    await job.run(new AbortController().signal);
    assert.deepEqual(alerts, ["git-sync: a round did not finish within 40 ms and was stopped"]);

    const shutdown = new AbortController();
    const running = job.run(shutdown.signal);
    setTimeout(() => shutdown.abort(), 10);
    await running;
    assert.equal(alerts.length, 1);
  });
});
