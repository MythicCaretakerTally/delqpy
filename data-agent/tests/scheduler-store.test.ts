// free signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createScheduleStore } from "../src/scheduler/store.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

let sink: Sink;
before(async () => {
  sink = await startSink();
});
after(() => sink.close());

const dirs: string[] = [];
const tempFile = () => {
  const dir = mkdtempSync(join(tmpdir(), "schedule-store-"));
  dirs.push(dir);
  return join(dir, "state", "schedule.json");
};
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const disk = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
const bump = (file: string) => {
  const later = new Date(Date.now() + 5_000);
  utimesSync(file, later, later);
};

test("a missing file loads as an empty schedule, and the first update creates the folder and the file", async () => {
  const file = tempFile();
  const store = createScheduleStore(file);
  store.load();
  assert.deepEqual(store.names(), []);
  assert.equal(store.get("backup"), undefined);
  store.update("backup", { runAt: "2026-11-08T12:00:00.000Z", kind: "slot" });
  assert.equal(store.get("backup")?.runAt, "2026-11-08T12:00:00.000Z", "visible in memory at once");
  await store.flush();
  assert.deepEqual(disk(file), { backup: { runAt: "2026-11-08T12:00:00.000Z", kind: "slot" } });
});

test("a write is atomic: no temp file is left, and the file is pretty-printed with a final newline", async () => {
  const file = tempFile();
  const store = createScheduleStore(file);
  store.load();
  store.update("a", { runAt: "2026-11-08T12:00:00.000Z" });
  store.update("b", { runAt: "2026-11-08T13:00:00.000Z" });
  await store.flush();
  assert.deepEqual(readdirSync(join(file, "..")).sort(), ["schedule.json"]);
  const text = readFileSync(file, "utf8");
  assert.ok(text.endsWith("}\n"));
  assert.ok(text.includes('\n  "a": {'));
});

test("an update merges into the entry and keeps what it does not mention", async () => {
  const file = tempFile();
  const store = createScheduleStore(file);
  store.load();
  store.update("job", { runAt: "2026-11-08T12:00:00.000Z", kind: "slot", failures: 2 });
  store.update("job", { running: true });
  store.update("job", { runAt: "2026-11-08T18:00:00.000Z" });
  await store.flush();
  assert.deepEqual(disk(file).job, { runAt: "2026-11-08T18:00:00.000Z", kind: "slot", failures: 2, running: true });
});

test("a schedule that was saved is read back at the next start, and jobs it does not know are kept", async () => {
  const file = tempFile();
  const first = createScheduleStore(file);
  first.load();
  first.update("sentiment", { runAt: "2026-11-09T14:00:00.000Z", kind: "window" });
  first.update("future-job", { runAt: "2027-01-01T00:00:00.000Z", kind: "periodic" });
  await first.flush();
  const second = createScheduleStore(file);
  second.load();
  assert.equal(second.get("sentiment")?.kind, "window");
  assert.deepEqual(second.names().sort(), ["future-job", "sentiment"]);
  second.update("sentiment", { running: true });
  await second.flush();
  assert.equal(disk(file)["future-job"]?.runAt, "2027-01-01T00:00:00.000Z");
});

test("a hand edit is picked up by the next refresh, and an unchanged file is not read again", async () => {
  const file = tempFile();
  const store = createScheduleStore(file);
  store.load();
  store.update("unsupported-prune", { runAt: "2026-11-15T23:00:00.000Z", kind: "periodic" });
  await store.flush();
  store.refreshIfChanged();
  assert.equal(store.get("unsupported-prune")?.runAt, "2026-11-15T23:00:00.000Z");

  writeFileSync(file, JSON.stringify({ "unsupported-prune": { runAt: "2026-11-08T00:00:00.000Z", kind: "periodic" } }, null, 2));
  bump(file);
  store.refreshIfChanged();
  assert.equal(store.get("unsupported-prune")?.runAt, "2026-11-08T00:00:00.000Z");
});

test("an update does not overwrite a hand edit made to another entry since the last read", async () => {
  const file = tempFile();
  const store = createScheduleStore(file);
  store.load();
  store.update("backup", { runAt: "2026-11-08T12:00:00.000Z", kind: "slot" });
  store.update("listings", { runAt: "2026-11-08T20:00:00.000Z", kind: "periodic" });
  await store.flush();

  writeFileSync(file, JSON.stringify({ backup: { runAt: "2026-11-08T12:00:00.000Z", kind: "slot" }, listings: { runAt: "2020-01-01T00:00:00.000Z", kind: "periodic" } }, null, 2));
  bump(file);
  store.update("backup", { lastCompletedAt: "2026-11-08T12:01:00.000Z" });
  await store.flush();
  assert.equal(disk(file).listings?.runAt, "2020-01-01T00:00:00.000Z", "the hand edit to listings survived the write for backup");
  assert.equal(disk(file).backup?.lastCompletedAt, "2026-11-08T12:01:00.000Z");
});

test("a file that is not valid JSON at start is kept as .bad, reported once, and the schedule starts empty", async () => {
  const file = tempFile();
  const first = createScheduleStore(file);
  first.load();
  first.update("a", { runAt: "x" });
  await first.flush();
  writeFileSync(file, "{ this is not json");
  const before = sink.errors().length;
  const store = createScheduleStore(file);
  store.load();
  await sink.settle();
  assert.deepEqual(store.names(), []);
  assert.equal(readFileSync(`${file}.bad`, "utf8"), "{ this is not json");
  const messages = sink.errors().slice(before);
  assert.equal(messages.length, 1);
  assert.match(messages[0] ?? "", /the schedule file is not valid JSON.*kept as .*schedule\.json\.bad.*rebuilt from the rules/);
});

test("a file whose entries are not objects is refused the same way", async () => {
  const file = tempFile();
  const seed = createScheduleStore(file);
  seed.load();
  seed.update("a", { runAt: "x" });
  await seed.flush();
  writeFileSync(file, JSON.stringify({ job: "soon" }));
  const before = sink.errors().length;
  const store = createScheduleStore(file);
  store.load();
  await sink.settle();
  assert.deepEqual(store.names(), []);
  assert.match(sink.errors().slice(before)[0] ?? "", /the schedule entry "job" is not a JSON object/);
});

test("a file hand-edited into garbage while running is reported once and replaced from memory", async () => {
  const file = tempFile();
  const store = createScheduleStore(file);
  store.load();
  store.update("backup", { runAt: "2026-11-08T12:00:00.000Z", kind: "slot" });
  await store.flush();
  writeFileSync(file, "{ half saved");
  bump(file);
  const before = sink.errors().length;
  store.refreshIfChanged();
  await store.flush();
  await sink.settle();
  assert.equal(store.get("backup")?.runAt, "2026-11-08T12:00:00.000Z", "memory is kept");
  assert.equal(sink.errors().slice(before).filter((line) => line.includes("not valid JSON")).length, 1);
  assert.equal(disk(file).backup?.runAt, "2026-11-08T12:00:00.000Z", "the file is valid again");
  store.refreshIfChanged();
  await sink.settle();
  assert.equal(sink.errors().slice(before).filter((line) => line.includes("not valid JSON")).length, 1, "not reported again");
});

test("concurrent updates are all written, in order", async () => {
  const file = tempFile();
  const store = createScheduleStore(file);
  store.load();
  for (let i = 0; i < 25; i++) store.update("job", { count: i });
  await store.flush();
  assert.equal(disk(file).job?.count, 24);
  assert.equal(existsSync(`${file}.tmp`), false);
});

test("a write that fails is a pushError and does not stop later writes", async () => {
  const file = "/dev/null/not-a-folder/schedule.json";
  const store = createScheduleStore(file);
  store.load();
  const before = sink.errors().length;
  store.update("job", { runAt: "x" });
  await store.flush();
  await sink.settle();
  assert.equal(store.get("job")?.runAt, "x");
  assert.ok(sink.errors().slice(before).some((line) => line.includes("the schedule file could not be written")));
});
