// free signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { before, describe, it, mock } from "node:test";

const SRC = path.resolve(import.meta.dirname, "../src");

function sourceFiles(dir: string = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sourceFiles(path.join(dir, entry.name)) : entry.name.endsWith(".ts") ? [path.join(dir, entry.name)] : [],
  );
}

const relative = (file: string): string => path.relative(SRC, file).split(path.sep).join("/");

function captureConsole() {
  const lines: string[] = [];
  const spy = mock.method(console, "log", (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  return { lines, restore: () => spy.mock.restore() };
}

describe("the real pusher is wired to the agreed settings", () => {
  before(() => {
    assert.ok(
      process.env.NEXUS_ENV_FILE !== undefined && process.env.NEXUS_STATE_DIR !== undefined && process.env.NEXUS_DATA_DIR !== undefined,
      "run the tests with `npm test`: it points NEXUS_ENV_FILE, NEXUS_STATE_DIR and NEXUS_DATA_DIR away from the real .env, state folder and database",
    );
  });

  it("uses the agreed constants", async () => {
    const config = await import("../src/config.ts");
    assert.equal(config.ERROR_PREFIX, "[ QUANT-BOT NEXUS-ERROR ] : ");
    assert.equal(config.SLACK_ERROR_URL_ENV, "SLACK_SERVER_MESSENGER_URL");
    assert.deepEqual(config.SLACK_RETRY_WAITS_MS, [2_000, 10_000, 30_000, 90_000]);
    assert.equal(config.SLACK_REQUEST_TIMEOUT_MS, 10_000);
    assert.equal(config.ERROR_DEDUPE_WINDOW_MS, 300_000);
  });

  it("uses the agreed database settings", async () => {
    const config = await import("../src/config.ts");
    assert.deepEqual([...config.REPORT_SOURCES], ["world", "sentiment", "grok-sentiment"]);
    assert.equal(path.basename(config.DB_FILE), "nexus.db");
    assert.equal(path.basename(path.dirname(config.DB_FILE)), path.basename(config.DATA_DIR));
  });

  it("uses the agreed backup settings", async () => {
    const config = await import("../src/config.ts");
    assert.deepEqual(config.R2_ENV, {
      endpoint: "CLOUDFLARE_R2_ENDPOINT",
      bucket: "CLOUDFLARE_R2_NAME",
      accessKey: "CLOUDFLARE_R2_ACCESS_KEY",
      secretKey: "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
    });
    assert.equal(config.DB_BACKUP_PREFIX, "nexus-db");
    assert.equal(config.DB_BACKUP_EVERY_MS, 60 * 60 * 1000);
    assert.equal(config.DB_BACKUP_MAX_RUN_MS, 10 * 60 * 1000);
    assert.deepEqual(config.R2_RETRY_WAITS_MS, [2_000, 10_000, 30_000, 90_000]);
    assert.ok(5 * config.R2_REQUEST_TIMEOUT_MS + config.R2_RETRY_WAITS_MS.reduce((a, b) => a + b, 0) < config.DB_BACKUP_MAX_RUN_MS, "a full set of attempts fits inside the run limit");
  });

  it("uses the agreed git sync settings", async () => {
    const config = await import("../src/config.ts");
    assert.deepEqual(config.GIT_BOT, { name: "nexus-bot", email: "nexus-bot@nexus.invalid" });
    assert.equal(config.GIT_SYNC_SCOPE, "nexus/state");
    assert.equal(config.GIT_SYNC_BRANCH, "main");
    assert.equal(config.GIT_SYNC_EVERY_MS, 600_000);
    assert.equal(config.GIT_SYNC_MAX_RUN_MS, 120_000);
    assert.ok(config.GIT_SYNC_RUN_DEADLINE_MS < config.GIT_SYNC_MAX_RUN_MS);
    assert.equal(config.GIT_COMMAND_TIMEOUT_MS, 30_000);
    assert.equal(config.GIT_SYNC_STALE_MS, 7_200_000);
  });

  it("tests never see the real .env: the webhook variable is not visible here", async () => {
    const { loadEnv } = await import("../src/config.ts");
    assert.ok(loadEnv()("SLACK_SERVER_MESSENGER_URL") === undefined, "the real webhook URL is visible to the tests");
  });

  it("pushError prefixes the message, and with no URL falls back to one console line", async () => {
    const { pushError } = await import("../src/logging/errors.ts");
    const { flushSlack } = await import("../src/logging/slack.ts");
    const capture = captureConsole();
    try {
      pushError("hello from a test");
      await flushSlack();
      assert.deepEqual(capture.lines, [
        "[ QUANT-BOT NEXUS-ERROR ] : hello from a test\n(not sent to Slack: SLACK_SERVER_MESSENGER_URL is not set)",
      ]);
    } finally {
      capture.restore();
    }
  });

  it("pushError de-duplicates identical messages and reports the repeat count on flush", async () => {
    const { pushError } = await import("../src/logging/errors.ts");
    const { flushSlack } = await import("../src/logging/slack.ts");
    const capture = captureConsole();
    try {
      pushError("same thing again");
      pushError("same thing again");
      await flushSlack();
      assert.equal(capture.lines.length, 2);
      assert.match(capture.lines[1]!, /same thing again\n\(repeated 1 more times in the last 5 minutes\)\n\(not sent to Slack/);
    } finally {
      capture.restore();
    }
  });
});

describe("describeError", () => {
  it("uses the stack for an Error, the name and message when there is no stack, and String() otherwise", async () => {
    const { describeError } = await import("../src/logging/errors.ts");
    const error = new Error("boom");
    assert.equal(describeError(error), error.stack);
    const stackless = new TypeError("no stack");
    stackless.stack = undefined;
    assert.equal(describeError(stackless), "TypeError: no stack");
    assert.equal(describeError("plain"), "plain");
    assert.equal(describeError(42), "42");
    assert.equal(describeError(undefined), "undefined");
  });
});

describe("pushLog", () => {
  it("only writes to the console, and never throws", async () => {
    const { pushLog } = await import("../src/logging/logs.ts");
    const capture = captureConsole();
    try {
      pushLog("[nexus] hello");
      pushLog(undefined as never);
      assert.deepEqual(capture.lines, ["[nexus] hello", "undefined"]);
      assert.doesNotThrow(() => pushLog(Object.create(null) as never));
      assert.doesNotThrow(() => pushLog({ toString: () => { throw new Error("nope"); } } as never));
    } finally {
      capture.restore();
    }
  });
});

describe("source rules (the human's decisions, enforced)", () => {
  const files = sourceFiles().map((file) => ({ name: relative(file), text: readFileSync(file, "utf8") }));

  it("there is source to scan", () => {
    assert.ok(files.length >= 8);
  });

  it("no source file prints errors or warnings: errors go through pushError", () => {
    for (const { name, text } of files) {
      assert.ok(!/console\.(error|warn|info|debug|trace)\b/.test(text), `${name} writes to the console other than console.log`);
      assert.ok(!/process\.std(err|out)\b/.test(text), `${name} writes to stdout/stderr directly`);
    }
  });

  it("console.log appears only in the pusher fallback, pushLog, and the data job's report lines", () => {
    const allowed = new Set(["logging/slack.ts", "logging/logs.ts", "jobs/ingress-data.ts"]);
    for (const { name, text } of files) {
      if (/console\.log\b/.test(text)) assert.ok(allowed.has(name), `${name} uses console.log`);
    }
  });

  it("only the database modules use SQLite", () => {
    for (const { name, text } of files) {
      if (/node:sqlite/.test(text)) assert.ok(name.startsWith("db/"), `${name} uses SQLite`);
    }
  });

  it("only the git sync runs other programs", () => {
    for (const { name, text } of files) {
      if (/child_process|\bexecFile\b|\bspawn\(|(?<![.\w])exec\(/.test(text)) assert.equal(name, "state/gitSync.ts", `${name} runs a program`);
    }
  });

  it("only the backup module compresses", () => {
    for (const { name, text } of files) {
      if (/node:zlib/.test(text)) assert.equal(name, "db/backup.ts", `${name} compresses`);
    }
  });

  it("R2 is only reached through storage/r2.ts", () => {
    for (const { name, text } of files) {
      if (/CLOUDFLARE_R2|x-amz-|cloudflarestorage|AWS4-HMAC/.test(text)) {
        assert.ok(name === "config.ts" || name === "storage/r2.ts", `${name} deals with R2`);
      }
    }
  });

  it("the database backup is only started for the real data folder", () => {
    const index = files.find((file) => file.name === "index.ts")!.text;
    assert.match(index, /DATA_IS_DEFAULT\s*\?\s*createDbBackupJob/);
  });

  it("the scheduler is given the data job, the git sync and the database backup", () => {
    const index = files.find((file) => file.name === "index.ts")!.text;
    assert.match(index, /createScheduler\(\{ jobs: \[ingressData,[^\n]*\bgitSync\b[^\n]*\bdbBackup\b/);
  });

  it("the git sync is only started for the real state folder", () => {
    const index = files.find((file) => file.name === "index.ts")!.text;
    assert.match(index, /STATE_IS_DEFAULT\s*\?\s*createGitSyncJob/);
  });

  it("the git sync does one last round at shutdown, after the jobs have stopped", () => {
    const index = files.find((file) => file.name === "index.ts")!.text;
    assert.match(index, /await scheduler\.stop\([^)]*\);\s*await gitSync\?\.flush\(\);/);
  });

  it("only the cursor store, the database and its backup write files", () => {
    const allowed = new Set(["state/cursor.ts", "db/database.ts", "db/backup.ts"]);
    for (const { name, text } of files) {
      if (/\b(writeFile|appendFile|createWriteStream|writeFileSync|appendFileSync|rename|mkdir)\b/.test(text)) {
        assert.ok(allowed.has(name), `${name} writes to the file system`);
      }
    }
  });
});
