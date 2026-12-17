// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import { createDatabaseBackup, removeTempFiles } from "../src/db/backup.ts";
import { openDatabase } from "../src/db/database.ts";
import { createReportStore, type IncomingReport } from "../src/db/reports.ts";

const root = mkdtempSync(path.join(tmpdir(), "nexus-backup-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
function fresh(): { dir: string; db: DatabaseSync } {
  const dir = path.join(root, `case-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return { dir, db: openDatabase(path.join(dir, "nexus.db")) };
}

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
function report(seq: number, body = `report ${seq}`): IncomingReport {
  return {
    seq,
    source: "world",
    idempotencyKey: `world/2026-11-04T10-00-${String(seq % 60).padStart(2, "0")}`,
    reportTime: "2026-11-04T10:00:00Z",
    receivedAt: "2026-11-04T10:00:01Z",
    sha256: sha(body),
    body,
  };
}

function restore(dir: string, gz: Buffer): DatabaseSync {
  const file = path.join(dir, `restored-${++counter}.db`);
  writeFileSync(file, gunzipSync(gz));
  return new DatabaseSync(file, { readOnly: true });
}

const live = () => new AbortController().signal;
const tempNames = (dir: string): string[] => readdirSync(dir).filter((name) => name.startsWith("nexus-backup-"));

describe("database backup: the snapshot", () => {
  it("is a gzipped, consistent copy that restores to the same rows, with correct sizes and hashes", async () => {
    const { dir, db } = fresh();
    createReportStore(db).insertMany("e", [report(1), report(2, "héllo 🚀 ☃\r\n"), report(3)]);
    const snapshot = await createDatabaseBackup(db).snapshot(dir, "2026-11-04T21-00-00", live());

    const gz = readFileSync(snapshot.path);
    assert.equal(snapshot.size, gz.length);
    assert.equal(snapshot.sha256, sha(gz));
    assert.equal(snapshot.md5, createHash("md5").update(gz).digest("hex"));
    assert.ok(snapshot.sourceBytes > 0 && snapshot.sourceBytes === gunzipSync(gz).length);

    const copy = restore(dir, gz);
    const rows = copy.prepare("SELECT seq, body FROM reports ORDER BY seq").all().map((row) => ({ ...row }));
    assert.deepEqual(rows, [{ seq: 1, body: "report 1" }, { seq: 2, body: "héllo 🚀 ☃\r\n" }, { seq: 3, body: "report 3" }]);
    assert.equal((copy.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check, "ok");
    copy.close();
    db.close();
  });

  it("leaves only the gzipped file behind, readable by this user alone", async () => {
    const { dir, db } = fresh();
    createReportStore(db).insertMany("e", [report(1)]);
    const snapshot = await createDatabaseBackup(db).snapshot(dir, "stamp-a", live());
    assert.deepEqual(tempNames(dir), ["nexus-backup-stamp-a.db.gz.tmp"]);
    assert.equal(statSync(snapshot.path).mode & 0o777, 0o600);
    db.close();
  });

  it("does not change the database it copies", async () => {
    const { dir, db } = fresh();
    const store = createReportStore(db);
    store.insertMany("e", [report(1), report(2)]);
    const backup = createDatabaseBackup(db);
    const before = backup.marker();
    await backup.snapshot(dir, "stamp-b", live());
    assert.equal(backup.marker(), before);
    assert.equal(store.count(), 2);
    db.close();
  });

  it("keeps the event loop running during a backup of a large database, and writes made meanwhile do not break it", async () => {
    const { dir, db } = fresh();
    const store = createReportStore(db);
    const text = "report line about markets and sentiment ".repeat(100);
    for (let batch = 0; batch < 15; batch++) {
      store.insertMany("e", Array.from({ length: 1000 }, (_, index) => report(batch * 1000 + index + 1, `${text}${batch}-${index}`)));
    }
    const initial = store.count();
    assert.equal(initial, 15_000);

    let worst = 0;
    let last = performance.now();
    const watch = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last - 10);
      last = now;
    }, 10);
    let written = 0;
    const writer = setInterval(() => {
      written += 1;
      store.insertMany("e", [report(100_000 + written)]);
    }, 5);
    let snapshot;
    try {
      snapshot = await createDatabaseBackup(db).snapshot(dir, "stamp-big", live());
    } finally {
      clearInterval(watch);
      clearInterval(writer);
    }
    assert.ok(worst < 250, `the event loop stalled for ${worst.toFixed(0)} ms`);
    assert.ok(written > 0, "no write happened during the backup");

    const copy = restore(dir, readFileSync(snapshot.path));
    assert.equal((copy.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check, "ok");
    const n = (copy.prepare("SELECT count(*) AS n FROM reports").get() as { n: number }).n;
    assert.ok(n >= initial && n <= initial + written);
    copy.close();
    db.close();
  });

  it("a stopped run leaves no copy of the database behind", async () => {
    const { dir, db } = fresh();
    createReportStore(db).insertMany("e", [report(1)]);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(createDatabaseBackup(db).snapshot(dir, "stamp-c", controller.signal));
    assert.deepEqual(tempNames(dir), []);
    db.close();
  });

  it("refuses to overwrite a leftover with the same name", async () => {
    const { dir, db } = fresh();
    writeFileSync(path.join(dir, "nexus-backup-stamp-d.db.tmp"), "leftover");
    await assert.rejects(createDatabaseBackup(db).snapshot(dir, "stamp-d", live()), /EEXIST/);
    assert.equal(readFileSync(path.join(dir, "nexus-backup-stamp-d.db.tmp"), "utf8"), "leftover");
    db.close();
  });

  it("a folder that is not there is an error, not a crash", async () => {
    const { dir, db } = fresh();
    await assert.rejects(createDatabaseBackup(db).snapshot(path.join(dir, "nope"), "stamp-e", live()), /ENOENT/);
    db.close();
  });
});

describe("database backup: the change marker", () => {
  it("moves when something is written and stays put otherwise", () => {
    const { db } = fresh();
    const store = createReportStore(db);
    const backup = createDatabaseBackup(db);
    const start = backup.marker();
    assert.equal(backup.marker(), start);
    store.count();
    store.latest();
    assert.equal(backup.marker(), start);
    store.insertMany("e", [report(1)]);
    const after1 = backup.marker();
    assert.notEqual(after1, start);
    store.insertMany("e", [report(1)]);
    assert.equal(backup.marker(), after1);
    store.insertMany("e", [report(2)]);
    assert.notEqual(backup.marker(), after1);
    db.close();
  });
});

describe("database backup: removing leftovers", () => {
  it("removes only the files this module makes", async () => {
    const { dir, db } = fresh();
    db.close();
    for (const name of ["nexus-backup-x.db.tmp", "nexus-backup-y.db.gz.tmp", "nexus-backup-keep.db", "notes.tmp", "other.db"]) {
      writeFileSync(path.join(dir, name), "x");
    }
    await removeTempFiles(dir);
    assert.deepEqual(readdirSync(dir).filter((name) => name !== "nexus.db" && !name.startsWith("nexus.db-")).sort(), ["nexus-backup-keep.db", "notes.tmp", "other.db"]);
    assert.ok(existsSync(path.join(dir, "nexus.db")));
  });

  it("a folder that is not there is fine", async () => {
    await removeTempFiles(path.join(root, "does-not-exist"));
  });
});
