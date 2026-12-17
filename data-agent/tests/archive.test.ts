// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { childSessionIds, dataKey, runFolder, sessionKey } from "../src/sentiment/archive.ts";
import { saveToRecovery } from "../src/storage/recovery.ts";

test("keys use the UTC date and a timestamp folder, for the 3 files and for the sessions", () => {
  const start = new Date("2026-11-05T09:03:07.250Z");
  assert.equal(runFolder(start), "2026-11-05/09-03-07");
  assert.equal(dataKey(start, "source-ledger.json"), "data/stock_market_sentiment_researcher/2026-11-05/09-03-07/source-ledger.json");
  assert.equal(sessionKey(start, "session.json"), "session_exports/stock_market_sentiment_researcher/2026-11-05/09-03-07/session.json");
});

test("the researcher's folder name is part of every key", () => {
  const start = new Date("2026-11-05T09:03:07.250Z");
  assert.equal(dataKey(start, "trending-topics.json", "generalized_world_event_researcher"), "data/generalized_world_event_researcher/2026-11-05/09-03-07/trending-topics.json");
  assert.equal(sessionKey(start, "subagent-1.json", "generalized_world_event_researcher"), "session_exports/generalized_world_event_researcher/2026-11-05/09-03-07/subagent-1.json");
});

test("childSessionIds finds each sub-agent session once, in order, in a real export", () => {
  const text = readFileSync(new URL("./fixtures/export-with-subagents.json", import.meta.url), "utf8");
  const ids = childSessionIds(text);
  assert.equal(ids.length, 5);
  assert.equal(new Set(ids).size, 5);
  assert.ok(ids.every((id) => id.startsWith("ses_")));
});

test("childSessionIds ignores everything that is not a task call, repeats, and unreadable text", () => {
  const part = (tool: string, sessionId?: string) => ({ type: "tool", tool, state: { metadata: sessionId ? { sessionId } : {} } });
  const text = JSON.stringify({ messages: [{ parts: [part("webfetch", "ses_x"), part("task", "ses_a"), part("task"), { type: "text", text: "task" }] }, { parts: [part("task", "ses_a"), part("task", "ses_b")] }, {}] });
  assert.deepEqual(childSessionIds(text), ["ses_a", "ses_b"]);
  assert.deepEqual(childSessionIds("not json"), []);
  assert.deepEqual(childSessionIds("null"), []);
  assert.deepEqual(childSessionIds('{"messages": 5}'), []);
});

test("saveToRecovery writes under the same path as the R2 key and creates the folders", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-test-"));
  const key = "data/stock_market_sentiment_researcher/2026-11-05/09-03-07/lessons-learned.json";
  const path = await saveToRecovery(key, '[{"text":"é"}]', dir);
  assert.equal(path, join(dir, key));
  assert.equal(readFileSync(path, "utf8"), '[{"text":"é"}]');
  await saveToRecovery(key, "second write replaces", dir);
  assert.equal(readFileSync(path, "utf8"), "second write replaces");
  rmSync(dir, { recursive: true });
});

test("saveToRecovery refuses a key that would leave the recovery folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-test-"));
  await assert.rejects(saveToRecovery("../escape.json", "x", dir), /escapes the recovery folder/);
  await assert.rejects(saveToRecovery("a/../../escape.json", "x", dir), /escapes the recovery folder/);
  rmSync(dir, { recursive: true });
});

test("saveToRecovery keeps binary content exactly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-test-"));
  const bytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe, 0x00, 0x80]);
  const path = await saveToRecovery("database/data-agent-db/2026-11-06/00-00-03.sqlite.gz", bytes, dir);
  assert.deepEqual(readFileSync(path), bytes);
  rmSync(dir, { recursive: true });
});
