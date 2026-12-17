// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { DB_SCHEMA_FILE, DB_SCHEMA_VERSION } from "../src/config.ts";
import { backupDatabase, backupKey, createBackupRunner } from "../src/db/backup.ts";
import type { BackupDeps } from "../src/db/backup.ts";
import { openDatabase } from "../src/db/database.ts";
import { applySentimentReport } from "../src/db/sentiment.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

type Loose = any;

let sink: Sink;
before(async () => {
  sink = await startSink();
});
after(() => sink.close());

const report = (runId: string, tickers: string[]) =>
  JSON.stringify({
    schema_version: 1, as_of: "2026-11-05T14:00:00Z", run_id: runId, session: "regular", coverage: { passes: ["penny", "regular"], gaps: [] },
    signals: tickers.map((ticker, i) => ({ rank: i + 1, ticker, kind: "regular", direction: "bullish", strength: 3, stage: "peaking", status: "reconfirmed" })),
    observations: [], unranked: [], dropped: [],
  });
const at = (iso: string) => new Date(iso);
const NOW = at("2026-11-05T19:00:00Z");

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "backup-test-"));
  const db = openDatabase(join(dir, "data-agent-db.sqlite"), DB_SCHEMA_FILE);
  applySentimentReport(db, report("run-1", ["CORZ", "APP"]), NOW);
  const uploaded: { key: string; content: Buffer }[] = [];
  const recovered: { key: string; content: Buffer }[] = [];
  const state = { failUpload: false, failRecovery: false, onUpload: undefined as undefined | (() => void) };
  const deps: BackupDeps = {
    db,
    workDir: dir,
    upload: async (key, content) => {
      state.onUpload?.();
      if (state.failUpload) return { ok: false, error: "HTTP 500 (after 5 attempts)" };
      uploaded.push({ key, content });
      return { ok: true };
    },
    saveRecovery: async (key, content) => {
      if (state.failRecovery) throw new Error("disk full");
      recovered.push({ key, content });
      return `/recovery/${key}`;
    },
  };
  return { dir, db, deps, uploaded, recovered, state };
}
const files = (dir: string) => readdirSync(dir).sort();
const flush = async () => {
  await sink.settle();
};
const errorsFor = (word: string) => sink.errors().filter((line) => line.includes(word));

test("the key is the UTC date folder and the UTC time, with .sqlite.gz", () => {
  assert.equal(backupKey(at("2026-11-06T00:03:12.900Z")), "database/data-agent-db/2026-11-06/00-03-12.sqlite.gz");
  assert.equal(backupKey(at("2026-11-05T23:59:59Z")), "database/data-agent-db/2026-11-05/23-59-59.sqlite.gz");
});

test("a backup is a gzip of a consistent copy of the database, and nothing is left behind", async () => {
  const env = setup();
  applySentimentReport(env.db, report("run-2", ["CORZ", "TSLA"]), NOW);
  const before = files(env.dir);
  const outcome = await backupDatabase(env.deps, at("2026-11-06T00:00:03Z"));
  assert.equal(outcome.kind, "uploaded");
  assert.equal(env.uploaded.length, 1);
  assert.equal(env.uploaded[0]!.key, "database/data-agent-db/2026-11-06/00-00-03.sqlite.gz");
  assert.deepEqual([...env.uploaded[0]!.content.subarray(0, 2)], [0x1f, 0x8b]);
  const raw = gunzipSync(env.uploaded[0]!.content);
  assert.equal(raw.subarray(0, 15).toString(), "SQLite format 3");
  assert.equal(files(env.dir).filter((f) => f.startsWith("backup-")).length, 0);
  assert.deepEqual(files(env.dir).filter((f) => !f.startsWith("data-agent-db")), before.filter((f) => !f.startsWith("data-agent-db")));
  const path = join(env.dir, "restored.sqlite");
  writeFileSync(path, raw);
  const reopened = new DatabaseSync(path, { readOnly: true });
  assert.equal((reopened.prepare("PRAGMA quick_check").get() as Loose).quick_check, "ok");
  assert.equal((reopened.prepare("PRAGMA user_version").get() as Loose).user_version, DB_SCHEMA_VERSION);
  assert.equal((reopened.prepare("SELECT COUNT(*) AS n FROM sentiment").get() as Loose).n, 2);
  assert.deepEqual((reopened.prepare("SELECT symbol FROM stocks ORDER BY symbol").all() as Loose[]).map((r) => r.symbol), ["APP", "CORZ", "TSLA"]);
  reopened.close();
  env.db.close();
  rmSync(env.dir, { recursive: true });
});

test("an upload that fails is reported and the same bytes are saved to recovery, without throwing", async () => {
  const env = setup();
  env.state.failUpload = true;
  const job = createBackupRunner(env.deps);
  await job.run(at("2026-11-06T00:00:03Z"));
  await flush();
  assert.equal(env.uploaded.length, 0);
  assert.equal(env.recovered.length, 1);
  assert.equal(env.recovered[0]!.key, "database/data-agent-db/2026-11-06/00-00-03.sqlite.gz");
  assert.equal(gunzipSync(env.recovered[0]!.content).subarray(0, 15).toString(), "SQLite format 3");
  assert.ok(errorsFor("database backup failed").some((line) => line.includes("HTTP 500") && line.includes("Saved to recovery: /recovery/database/data-agent-db/2026-11-06/00-00-03.sqlite.gz")));
  env.db.close();
  rmSync(env.dir, { recursive: true });
});

test("if recovery cannot be written either, the report says the backup is not saved anywhere", async () => {
  const env = setup();
  env.state.failUpload = true;
  env.state.failRecovery = true;
  const job = createBackupRunner(env.deps);
  await job.run(at("2026-11-06T06:00:01Z"));
  await flush();
  assert.ok(errorsFor("NOT saved anywhere").some((line) => line.includes("disk full")));
  env.db.close();
  rmSync(env.dir, { recursive: true });
});

test("a failed backup is tried again at the next slot, and a shutdown during the upload reports nothing and saves nothing", async () => {
  const env = setup();
  env.state.failUpload = true;
  const job = createBackupRunner(env.deps);
  await job.run(at("2026-11-06T00:00:03Z"));
  await flush();
  env.state.failUpload = false;
  await job.run(at("2026-11-06T06:00:02Z"));
  await flush();
  assert.equal(env.uploaded.length, 1);

  const second = setup();
  const controller = new AbortController();
  second.state.failUpload = true;
  second.state.onUpload = () => controller.abort();
  const before = sink.errors().length;
  const job2 = createBackupRunner(second.deps);
  await job2.run(at("2026-11-06T12:00:00Z"), controller.signal);
  await flush();
  assert.equal(second.recovered.length, 0);
  assert.equal(sink.errors().length, before);
  for (const e of [env, second]) {
    e.db.close();
    rmSync(e.dir, { recursive: true });
  }
});

test("a run backs up only when the database changed since the last good backup, and a start always counts as changed", async () => {
  const env = setup();
  const job = createBackupRunner(env.deps);
  await job.run(at("2026-11-06T06:00:00Z"));
  await flush();
  assert.equal(env.uploaded.length, 1, "the first run after a start always backs up");

  await job.run(at("2026-11-06T12:00:00Z"));
  await flush();
  assert.equal(env.uploaded.length, 1, "nothing changed, nothing uploaded");

  applySentimentReport(env.db, report("run-2", ["CORZ"]), NOW);
  await job.run(at("2026-11-06T18:00:00Z"));
  await flush();
  assert.equal(env.uploaded.length, 2);
  assert.deepEqual(env.uploaded.map((u) => u.key), ["database/data-agent-db/2026-11-06/06-00-00.sqlite.gz", "database/data-agent-db/2026-11-06/18-00-00.sqlite.gz"]);

  const restarted = createBackupRunner(env.deps);
  await restarted.run(at("2026-11-07T00:00:00Z"));
  await flush();
  assert.equal(env.uploaded.length, 3);
  env.db.close();
  rmSync(env.dir, { recursive: true });
});

test("a failed upload still counts as a finished run for the schedule, and a later run backs up the same changes", async () => {
  const env = setup();
  const job = createBackupRunner(env.deps);
  env.state.failUpload = true;
  assert.equal(await job.run(at("2026-11-06T00:00:03Z")), "done");
  env.state.failUpload = false;
  assert.equal(await job.run(at("2026-11-06T06:00:00Z")), "done");
  assert.equal(env.uploaded.length, 1);
  env.db.close();
  rmSync(env.dir, { recursive: true });
});

test("a backup that cannot even make its snapshot is reported and uploads nothing", async () => {
  const env = setup();
  env.deps.workDir = join(env.dir, "does", "not", "exist");
  const job = createBackupRunner(env.deps);
  await job.run(at("2026-11-06T00:00:00Z"));
  await flush();
  assert.equal(env.uploaded.length, 0);
  assert.equal(env.recovered.length, 0);
  assert.ok(errorsFor("database backup could not be made").length >= 1);
  env.db.close();
  rmSync(env.dir, { recursive: true });
});

test("a success is logged with its key and sizes", async () => {
  const env = setup();
  const before = sink.logs().length;
  const job = createBackupRunner(env.deps);
  await job.run(at("2026-11-06T00:00:03Z"));
  await flush();
  assert.ok(sink.logs().slice(before).some((line) => /^database backup uploaded: database\/data-agent-db\/2026-11-06\/00-00-03\.sqlite\.gz \| \d+ KB \(\d+ KB raw\)$/.test(line)));
  env.db.close();
  rmSync(env.dir, { recursive: true });
});

test("the event loop is not held up while a large database is backed up", async () => {
  const env = setup();
  env.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
    INSERT INTO sentiment (run_id, schema_version, as_of, session, coverage, signals, observations, unranked, dropped)
    SELECT 'bulk-' || i, 1, '2026-11-05T14:00:00Z', 'regular', '{}', json_object('X', hex(randomblob(6000))), '[]', '[]', '[]' FROM n`);
  let worst = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - 5);
    last = now;
  }, 5);
  const outcome = await backupDatabase(env.deps, at("2026-11-06T00:00:00Z"));
  clearInterval(timer);
  assert.equal(outcome.kind, "uploaded");
  assert.ok(outcome.kind === "uploaded" && outcome.rawBytes > 15_000_000, "the test database is not large enough to mean anything");
  assert.ok(worst < 250, `the loop stalled for ${Math.round(worst)} ms`);
  env.db.close();
  rmSync(env.dir, { recursive: true });
});
