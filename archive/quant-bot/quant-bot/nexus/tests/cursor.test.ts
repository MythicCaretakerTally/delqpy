import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createCursorStore } from "../src/state/cursor.ts";

const root = mkdtempSync(path.join(tmpdir(), "nexus-cursor-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
const freshDir = (): string => {
  const dir = path.join(root, `case-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

describe("cursor store: loading", () => {
  it("a missing file is 'missing' (a first start)", async () => {
    const store = createCursorStore(path.join(freshDir(), "ingress-cursor.json"));
    assert.deepEqual(await store.load(), { status: "missing" });
  });

  it("a missing folder is 'missing' too", async () => {
    const store = createCursorStore(path.join(freshDir(), "not", "created", "yet.json"));
    assert.deepEqual(await store.load(), { status: "missing" });
  });

  it("reads back what was saved", async () => {
    const store = createCursorStore(path.join(freshDir(), "ingress-cursor.json"));
    await store.save({ epoch: "3de508eb-1a80-4f39-bfda-447959a42136", cursor: 2007 });
    assert.deepEqual(await store.load(), { status: "ok", epoch: "3de508eb-1a80-4f39-bfda-447959a42136", cursor: 2007 });
  });

  it("accepts a cursor of 0", async () => {
    const store = createCursorStore(path.join(freshDir(), "ingress-cursor.json"));
    await store.save({ epoch: "e", cursor: 0 });
    assert.deepEqual(await store.load(), { status: "ok", epoch: "e", cursor: 0 });
  });

  const bad: [string, string, RegExp][] = [
    ["invalid JSON", "{ not json", /^not valid JSON$/],
    ["an empty file", "", /^not valid JSON$/],
    ["a JSON array", "[1, 2]", /^not a JSON object$/],
    ["JSON null", "null", /^not a JSON object$/],
    ["a JSON number", "7", /^not a JSON object$/],
    ["no epoch", '{"cursor": 3}', /epoch is missing or empty/],
    ["an empty epoch", '{"epoch": "", "cursor": 3}', /epoch is missing or empty/],
    ["a numeric epoch", '{"epoch": 5, "cursor": 3}', /epoch is missing or empty/],
    ["no cursor", '{"epoch": "e"}', /cursor is not a non-negative integer/],
    ["a negative cursor", '{"epoch": "e", "cursor": -1}', /cursor is not a non-negative integer/],
    ["a fractional cursor", '{"epoch": "e", "cursor": 1.5}', /cursor is not a non-negative integer/],
    ["a string cursor", '{"epoch": "e", "cursor": "3"}', /cursor is not a non-negative integer/],
    ["an unsafe cursor", '{"epoch": "e", "cursor": 1e300}', /cursor is not a non-negative integer/],
  ];
  for (const [name, content, reason] of bad) {
    it(`${name} is corrupt, with a reason that does not echo the file`, async () => {
      const file = path.join(freshDir(), "ingress-cursor.json");
      writeFileSync(file, content);
      const result = await createCursorStore(file).load();
      assert.equal(result.status, "corrupt");
      if (result.status === "corrupt") {
        assert.match(result.reason, reason);
        if (content.length > 3) assert.ok(!result.reason.includes(content));
      }
    });
  }

  it("a path that cannot be read as a file is corrupt (unreadable), not missing", async () => {
    const dir = freshDir();
    const file = path.join(dir, "ingress-cursor.json");
    mkdirSync(file);
    const result = await createCursorStore(file).load();
    assert.deepEqual(result, { status: "corrupt", reason: "unreadable (EISDIR)" });
  });
});

describe("cursor store: saving", () => {
  it("creates the folder, writes JSON with an ISO updatedAt, and leaves no temp file behind", async () => {
    const dir = path.join(freshDir(), "deep", "state");
    const file = path.join(dir, "ingress-cursor.json");
    await createCursorStore(file).save({ epoch: "e1", cursor: 9 });

    assert.deepEqual(readdirSync(dir), ["ingress-cursor.json"]);
    const written = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(written).sort(), ["cursor", "epoch", "updatedAt"]);
    assert.equal(written.epoch, "e1");
    assert.equal(written.cursor, 9);
    assert.match(String(written.updatedAt), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.ok(readFileSync(file, "utf8").endsWith("\n"));
  });

  it("writes only inside the folder it was given", async () => {
    const parent = freshDir();
    const dir = path.join(parent, "state");
    await createCursorStore(path.join(dir, "ingress-cursor.json")).save({ epoch: "e", cursor: 1 });
    assert.deepEqual(readdirSync(parent), ["state"]);
    assert.deepEqual(readdirSync(dir), ["ingress-cursor.json"]);
  });

  it("an interrupted save (a half-written temp file) leaves the last good file untouched and readable", async () => {
    const dir = freshDir();
    const file = path.join(dir, "ingress-cursor.json");
    const store = createCursorStore(file);
    await store.save({ epoch: "e", cursor: 5 });

    writeFileSync(`${file}.tmp`, '{"epoch": "e", "cur');
    assert.deepEqual(await store.load(), { status: "ok", epoch: "e", cursor: 5 });

    await store.save({ epoch: "e", cursor: 6 });
    assert.deepEqual(await store.load(), { status: "ok", epoch: "e", cursor: 6 });
    assert.deepEqual(readdirSync(dir), ["ingress-cursor.json"]);
  });

  it("many saves at once are applied one at a time: the last one wins and nothing is left over", async () => {
    const dir = freshDir();
    const file = path.join(dir, "ingress-cursor.json");
    const store = createCursorStore(file);
    const saves = Array.from({ length: 25 }, (_, i) => store.save({ epoch: "e", cursor: i + 1 }));
    await Promise.all(saves);
    assert.deepEqual(await store.load(), { status: "ok", epoch: "e", cursor: 25 });
    assert.deepEqual(readdirSync(dir), ["ingress-cursor.json"]);
  });

  it("a failed save rejects, and does not stop later saves from working", async () => {
    const dir = freshDir();
    const file = path.join(dir, "ingress-cursor.json");
    mkdirSync(path.join(file, "occupied"), { recursive: true });
    const store = createCursorStore(file);

    await assert.rejects(store.save({ epoch: "e", cursor: 1 }));

    rmSync(file, { recursive: true, force: true });
    await store.save({ epoch: "e", cursor: 2 });
    assert.deepEqual(await store.load(), { status: "ok", epoch: "e", cursor: 2 });
  });
});
