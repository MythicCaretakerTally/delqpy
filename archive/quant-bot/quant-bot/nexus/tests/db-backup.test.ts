import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import { DB_BACKUP_EVERY_MS, DB_BACKUP_MAX_RUN_MS } from "../src/config.ts";
import { createDatabaseBackup } from "../src/db/backup.ts";
import { openDatabase } from "../src/db/database.ts";
import { createReportStore, type IncomingReport } from "../src/db/reports.ts";
import { backupKey, createDbBackupJob } from "../src/jobs/db-backup.ts";
import { loadR2Settings, uploadToR2, type R2SettingsResult, type UploadFile, type UploadResult } from "../src/storage/r2.ts";
import { fakeS3, type FakeS3 } from "./fake-s3.ts";

const root = mkdtempSync(path.join(tmpdir(), "nexus-db-backup-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const servers: FakeS3[] = [];
after(async () => {
  for (const server of servers) await server.close();
});

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
function report(seq: number): IncomingReport {
  const body = `report ${seq}`;
  return { seq, source: "world", idempotencyKey: `world/k${seq}`, reportTime: "t", receivedAt: "t", sha256: sha(body), body };
}

const okSettings: R2SettingsResult = {
  ok: true,
  settings: { origin: "http://127.0.0.1:1", bucket: "quant-bot", accessKey: "AK", secretKey: "SK-secret" },
};

interface Upload {
  key: string;
  file: UploadFile;
  gz: Buffer;
}

let counter = 0;
function setup(options: { settings?: R2SettingsResult; upload?: (call: Upload) => UploadResult | Promise<UploadResult>; times?: Date[] } = {}) {
  const dir = path.join(root, `case-${++counter}`);
  mkdirSync(dir, { recursive: true });
  const db = openDatabase(path.join(dir, "nexus.db"));
  const store = createReportStore(db);
  const alerts: string[] = [];
  const notices: string[] = [];
  const uploads: Upload[] = [];
  const times = [...(options.times ?? [])];
  const job = createDbBackupJob({
    backup: createDatabaseBackup(db),
    dir,
    getSettings: () => options.settings ?? okSettings,
    alert: (message) => alerts.push(message),
    notice: (message) => notices.push(message),
    now: () => times.shift() ?? new Date("2026-11-04T21:00:00Z"),
    upload: async (input) => {
      const upload: Upload = { key: input.key, file: input.file, gz: readFileSync(input.file.path) };
      uploads.push(upload);
      return options.upload ? options.upload(upload) : { ok: true };
    },
  });
  const run = (signal: AbortSignal = new AbortController().signal) => job.run(signal);
  const leftovers = () => readdirSync(dir).filter((name) => name.startsWith("nexus-backup-"));
  return { dir, db, store, job, run, alerts, notices, uploads, leftovers };
}

function rowsOf(dir: string, gz: Buffer): { seq: number; body: string }[] {
  const file = path.join(dir, `restored-${++counter}.db`);
  writeFileSync(file, gunzipSync(gz));
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    return copy.prepare("SELECT seq, body FROM reports ORDER BY seq").all().map((row) => ({ seq: row.seq as number, body: row.body as string }));
  } finally {
    copy.close();
  }
}

describe("db-backup job: settings", () => {
  it("runs hourly, with a ten minute limit", () => {
    const { job } = setup();
    assert.equal(job.name, "db-backup");
    assert.equal(job.everyMs, 60 * 60 * 1000);
    assert.equal(job.maxRunMs, 10 * 60 * 1000);
    assert.equal(DB_BACKUP_EVERY_MS, job.everyMs);
    assert.equal(DB_BACKUP_MAX_RUN_MS, job.maxRunMs);
  });
});

describe("db-backup job: the key", () => {
  it("is nexus-db/<UTC date>/nexus-<UTC date>T<time>.db.gz", () => {
    assert.deepEqual(backupKey(new Date("2026-11-04T21:00:07.999Z")), {
      key: "nexus-db/2026-11-04/nexus-2026-11-04T21-00-07.db.gz",
      stamp: "2026-11-04T21-00-07",
    });
  });

  it("starts a new date folder at midnight UTC, whatever the local time zone", () => {
    assert.equal(backupKey(new Date("2026-11-04T23:59:59.999Z")).key, "nexus-db/2026-11-04/nexus-2026-11-04T23-59-59.db.gz");
    assert.equal(backupKey(new Date("2026-11-05T00:00:00.000Z")).key, "nexus-db/2026-11-05/nexus-2026-11-05T00-00-00.db.gz");
    assert.equal(backupKey(new Date("2027-01-02T03:04:05Z")).key, "nexus-db/2027-01-02/nexus-2027-01-02T03-04-05.db.gz");
  });
});

describe("db-backup job: a run", () => {
  it("uploads a gzipped copy of the database under the dated key, tells the console, and cleans up", async () => {
    const t = setup();
    t.store.insertMany("e", [report(1), report(2)]);
    await t.run();

    assert.equal(t.uploads.length, 1);
    assert.equal(t.uploads[0]!.key, "nexus-db/2026-11-04/nexus-2026-11-04T21-00-00.db.gz");
    assert.deepEqual(rowsOf(t.dir, t.uploads[0]!.gz), [{ seq: 1, body: "report 1" }, { seq: 2, body: "report 2" }]);
    assert.equal(t.uploads[0]!.file.sha256, sha(t.uploads[0]!.gz));
    assert.deepEqual(t.alerts, []);
    assert.equal(t.notices.length, 1);
    assert.match(t.notices[0]!, /^\[nexus\] db-backup: uploaded nexus-db\/2026-11-04\/nexus-2026-11-04T21-00-00\.db\.gz \(\d+\.\d (KB|MB), \d+\.\d (KB|MB) gzipped\)$/);
    assert.deepEqual(t.leftovers(), []);
  });

  it("backs up a database nothing has written to yet (the first run after a start)", async () => {
    const t = setup();
    await t.run();
    assert.equal(t.uploads.length, 1);
  });

  it("does nothing when nothing was stored since the last backup, and backs up again when something was", async () => {
    const t = setup({ times: [new Date("2026-11-04T21:00:00Z"), new Date("2026-11-04T22:00:00Z"), new Date("2026-11-04T23:00:00Z")] });
    t.store.insertMany("e", [report(1)]);
    await t.run();
    await t.run();
    assert.equal(t.uploads.length, 1);

    t.store.insertMany("e", [report(1)]);
    await t.run();
    assert.equal(t.uploads.length, 1);

    t.store.insertMany("e", [report(2)]);
    await t.run();
    assert.equal(t.uploads.length, 2);
    assert.equal(t.uploads[1]!.key, "nexus-db/2026-11-04/nexus-2026-11-04T22-00-00.db.gz");
    assert.deepEqual(rowsOf(t.dir, t.uploads[1]!.gz).map((row) => row.seq), [1, 2]);
  });

  it("a failed upload alerts with the key and the reason, leaves no files, and is retried next run even with nothing new", async () => {
    let fail = true;
    const t = setup({ upload: () => (fail ? { ok: false, error: "HTTP 500: down (after 5 attempts)" } : { ok: true }) });
    t.store.insertMany("e", [report(1)]);
    await t.run();
    assert.deepEqual(t.alerts, ["db-backup: upload of nexus-db/2026-11-04/nexus-2026-11-04T21-00-00.db.gz failed: HTTP 500: down (after 5 attempts)"]);
    assert.deepEqual(t.notices, []);
    assert.deepEqual(t.leftovers(), []);

    fail = false;
    await t.run();
    assert.equal(t.uploads.length, 2);
    assert.equal(t.alerts.length, 1);
    assert.equal(t.notices.length, 1);
    await t.run();
    assert.equal(t.uploads.length, 2);
  });

  it("missing or invalid R2 settings alert with the names and make no copy at all", async () => {
    const t = setup({ settings: { ok: false, reason: "missing required environment variable(s): CLOUDFLARE_R2_ENDPOINT" } });
    t.store.insertMany("e", [report(1)]);
    await t.run();
    assert.deepEqual(t.alerts, ["db-backup: missing required environment variable(s): CLOUDFLARE_R2_ENDPOINT"]);
    assert.equal(t.uploads.length, 0);
    assert.deepEqual(t.leftovers(), []);
  });

  it("settings are read on every run, so a fixed .env applies without a restart", async () => {
    let settings: R2SettingsResult = { ok: false, reason: "missing required environment variable(s): CLOUDFLARE_R2_NAME" };
    const dir = path.join(root, `case-${++counter}`);
    mkdirSync(dir, { recursive: true });
    const db = openDatabase(path.join(dir, "nexus.db"));
    const alerts: string[] = [];
    let uploaded = 0;
    const job = createDbBackupJob({
      backup: createDatabaseBackup(db),
      dir,
      getSettings: () => settings,
      alert: (message) => alerts.push(message),
      notice: () => {},
      upload: async () => {
        uploaded += 1;
        return { ok: true };
      },
    });
    await job.run(new AbortController().signal);
    settings = okSettings;
    await job.run(new AbortController().signal);
    assert.equal(alerts.length, 1);
    assert.equal(uploaded, 1);
  });

  it("a snapshot that cannot be made alerts with the code and uploads nothing", async () => {
    const t = setup();
    rmSync(t.dir, { recursive: true, force: true });
    await t.run();
    assert.equal(t.uploads.length, 0);
    assert.equal(t.alerts.length, 1);
    assert.match(t.alerts[0]!, /^db-backup: could not make the backup: ENOENT: /);
  });

  it("removes what an earlier crashed run left behind", async () => {
    const t = setup();
    writeFileSync(path.join(t.dir, "nexus-backup-old.db.tmp"), "half a copy");
    writeFileSync(path.join(t.dir, "nexus-backup-old.db.gz.tmp"), "half a gzip");
    await t.run();
    assert.deepEqual(t.leftovers(), []);
    assert.equal(t.uploads.length, 1);
  });

  it("a stopped run is silent: no alert for a shutdown, and no files left", async () => {
    const controller = new AbortController();
    const t = setup({
      upload: () => {
        controller.abort();
        return { ok: false, error: "AbortError: stopped (retries stopped by shutdown after 1 attempt)" };
      },
    });
    t.store.insertMany("e", [report(1)]);
    await t.run(controller.signal);
    assert.deepEqual(t.alerts, []);
    assert.deepEqual(t.leftovers(), []);

    const stopped = new AbortController();
    stopped.abort();
    const again = setup();
    again.store.insertMany("e", [report(1)]);
    await again.run(stopped.signal);
    assert.deepEqual(again.alerts, []);
    assert.deepEqual(again.leftovers(), []);
  });

  it("the settings and the credentials never appear in an alert or a console line", async () => {
    const t = setup({ upload: () => ({ ok: false, error: "HTTP 403: [redacted]" }) });
    t.store.insertMany("e", [report(1)]);
    await t.run();
    for (const line of [...t.alerts, ...t.notices]) assert.ok(!line.includes("SK-secret") && !line.includes("AK"));
  });
});

describe("db-backup job: against a stand-in R2", () => {
  const environment = (origin: string) => (name: string) =>
    ({ CLOUDFLARE_R2_ENDPOINT: origin, CLOUDFLARE_R2_NAME: "quant-bot", CLOUDFLARE_R2_ACCESS_KEY: "AKTEST", CLOUDFLARE_R2_SECRET_ACCESS_KEY: "SKTEST-secret" })[name];

  function wired(server: FakeS3, retryWaitsMs: readonly number[] = [5, 5, 5, 5]) {
    const dir = path.join(root, `case-${++counter}`);
    mkdirSync(dir, { recursive: true });
    const db = openDatabase(path.join(dir, "nexus.db"));
    const store = createReportStore(db);
    const alerts: string[] = [];
    const notices: string[] = [];
    const job = createDbBackupJob({
      backup: createDatabaseBackup(db),
      dir,
      getSettings: () => loadR2Settings(environment(server.origin)),
      alert: (message) => alerts.push(message),
      notice: (message) => notices.push(message),
      upload: (input) => uploadToR2({ ...input, retryWaitsMs, requestTimeoutMs: 5_000 }),
    });
    return { dir, store, job, alerts, notices };
  }

  it("the object that arrives restores to the database that was backed up", async () => {
    const server = await fakeS3();
    servers.push(server);
    const t = wired(server);
    t.store.insertMany("e", [report(1), report(2), report(3)]);
    await t.job.run(new AbortController().signal);

    assert.deepEqual(t.alerts, []);
    assert.equal(server.requests.length, 1);
    const [url, body] = [...server.stored.entries()][0]!;
    assert.match(url, /^\/quant-bot\/nexus-db\/\d{4}-\d{2}-\d{2}\/nexus-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.db\.gz$/);
    assert.deepEqual(rowsOf(t.dir, body).map((row) => row.seq), [1, 2, 3]);
    assert.equal(t.notices.length, 1);
    assert.deepEqual(readdirSync(t.dir).filter((name) => name.startsWith("nexus-backup-")), []);
  });

  it("an upload that R2 keeps refusing ends in one alert, with the credentials hidden", async () => {
    const server = await fakeS3(Array.from({ length: 5 }, () => ({ status: 403, body: "denied for AKTEST using SKTEST-secret" })));
    servers.push(server);
    const t = wired(server);
    t.store.insertMany("e", [report(1)]);
    await t.job.run(new AbortController().signal);

    assert.equal(server.requests.length, 5);
    assert.equal(t.alerts.length, 1);
    assert.match(t.alerts[0]!, /^db-backup: upload of nexus-db\/.+\.db\.gz failed: HTTP 403: denied for \[redacted\] using \[redacted\] \(after 5 attempts\)$/);
    assert.deepEqual(t.notices, []);
  });

  it("an upload that works on the third try is not an alert", async () => {
    const server = await fakeS3([{ status: 500 }, { status: 502 }]);
    servers.push(server);
    const t = wired(server);
    t.store.insertMany("e", [report(1)]);
    await t.job.run(new AbortController().signal);
    assert.equal(server.requests.length, 3);
    assert.deepEqual(t.alerts, []);
    assert.equal(t.notices.length, 1);
  });
});
