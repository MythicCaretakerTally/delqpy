// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { PRUNE_INTERVAL_MS, RETENTION_MS } from "../src/report-log";

const SECRET_ONE = "test-secret-one";
const SECRET_TWO = "test-secret-two";
// Pinned here on purpose (not imported) so a change to the real list is noticed.
const SOURCES = ["world", "sentiment", "grok-sentiment"] as const;
const UPLOAD_URL = "https://ingress.test/v1/upload";
const MAX_BODY_BYTES = 64 * 1024;

let runCounter = 0;
function nextKey(source: string = "world"): string {
  const runStart = new Date(Date.UTC(2026, 10, 3, 11, 40, 0) + ++runCounter * 1000);
  return `${source}/${runStart.toISOString().slice(0, 19).replace(/:/g, "-")}`;
}

function reportTime(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

interface UploadOptions {
  body?: BodyInit | null;
  secret?: string | null; // null => send no Authorization header
  headers?: Record<string, string | null>; // null => remove a default header
  method?: string;
}

function buildRequest(options: UploadOptions = {}): Request {
  const method = options.method ?? "POST";
  const headers = new Headers();
  const secret = options.secret === undefined ? SECRET_ONE : options.secret;
  if (secret !== null) headers.set("Authorization", `Bearer ${secret}`);

  const defaults: Record<string, string | null> = {
    "Content-Type": "text/plain; charset=utf-8",
    "Idempotency-Key": nextKey(),
    "X-Report-Time": reportTime(),
  };
  for (const [name, value] of Object.entries({ ...defaults, ...options.headers })) {
    if (value !== null) headers.set(name, value);
  }

  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(UPLOAD_URL, {
    method,
    headers,
    body: hasBody ? (options.body === undefined ? "report text" : options.body) : undefined,
  });
}

const upload = (options: UploadOptions = {}): Promise<Response> =>
  exports.default.fetch(buildRequest(options));

// Calls the handler directly with a hand-made env (missing secrets, failing Durable Object).
const callWorker = (request: Request, workerEnv: Parameters<typeof worker.fetch>[1]): Promise<Response> =>
  worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, workerEnv);

const logStub = () => env.REPORT_LOG.get(env.REPORT_LOG.idFromName("ingress"));

// A type alias (not an interface) so it satisfies the SQL row constraint (needs an index signature).
type Row = {
  seq: number;
  idem_key: string;
  source: string;
  received_at: number;
  report_time: string;
  sha256: string;
  body: string;
};

const rows = (): Promise<Row[]> =>
  runInDurableObject(logStub(), (_instance, state) =>
    state.storage.sql
      .exec<Row>(
        "SELECT seq, idem_key, source, received_at, report_time, sha256, body FROM reports ORDER BY seq",
      )
      .toArray(),
  );

const alarmTime = (): Promise<number | null> =>
  runInDurableObject(logStub(), (_instance, state) => state.storage.getAlarm());

const epoch = (): Promise<string> =>
  runInDurableObject(
    logStub(),
    (_instance, state) =>
      state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'epoch'").one().value,
  );

// Storage is isolated per test FILE, not per test, so wipe the log before every test: rows, the
// AUTOINCREMENT counter (so each test starts at seq 1) and the prune alarm. The epoch is left alone.
beforeEach(async () => {
  await runInDurableObject(logStub(), async (_instance, state) => {
    state.storage.sql.exec("DELETE FROM reports");
    state.storage.sql.exec("DELETE FROM sqlite_sequence WHERE name = 'reports'");
    await state.storage.deleteAlarm();
  });
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function expectRejected(response: Response, status: number): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.text()).toBe("");
  expect(await rows()).toHaveLength(0);
}

describe("routing and authentication", () => {
  it("returns 404 for any other path, even with a valid secret", async () => {
    const request = new Request("https://ingress.test/v1/other", {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET_ONE}` },
      body: "x",
    });
    expect((await exports.default.fetch(request)).status).toBe(404);
    expect((await exports.default.fetch(new Request("https://ingress.test/"))).status).toBe(404);
  });

  it.each([
    ["no Authorization header", null],
    ["wrong secret", "nope"],
    ["near-miss secret", `${SECRET_ONE}x`],
    ["prefix of a secret", SECRET_ONE.slice(0, -1)],
  ])("blocks with 401: %s", async (_name, secret) => {
    await expectRejected(await upload({ secret }), 401);
  });

  it("blocks with 401: empty bearer token and missing Bearer scheme", async () => {
    await expectRejected(await upload({ secret: null, headers: { Authorization: "Bearer " } }), 401);
    await expectRejected(await upload({ secret: null, headers: { Authorization: SECRET_ONE } }), 401);
    await expectRejected(await upload({ secret: null, headers: { Authorization: `Basic ${SECRET_ONE}` } }), 401);
  });

  it("checks auth before the method, so unauthenticated callers cannot probe the route", async () => {
    expect((await upload({ method: "GET", secret: null })).status).toBe(401);
    expect((await upload({ method: "PUT", secret: "nope" })).status).toBe(401);
  });

  it("returns 405 with Allow: POST for an authorized non-POST", async () => {
    const response = await upload({ method: "GET" });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
    expect((await upload({ method: "PUT" })).status).toBe(405);
    expect(await rows()).toHaveLength(0);
  });

  it("accepts either secret for ANY source (secrets are not bound to sources)", async () => {
    for (const secret of [SECRET_ONE, SECRET_TWO]) {
      for (const source of SOURCES) {
        const response = await upload({ secret, headers: { "Idempotency-Key": nextKey(source) } });
        expect(response.status).toBe(201);
      }
    }
    expect((await rows()).map((row) => row.source)).toEqual([...SOURCES, ...SOURCES]);
  });

  it("fails closed: blocks everything when no secrets are configured", async () => {
    for (const secrets of [
      {},
      { INGRESS_SECRET_ONE: undefined, INGRESS_SECRET_TWO: undefined },
      { INGRESS_SECRET_ONE: "", INGRESS_SECRET_TWO: "" },
    ]) {
      for (const token of ["x", "undefined", "null", "test-secret-one"]) {
        const request = buildRequest({ secret: token });
        const response = await callWorker(request, {
          REPORT_LOG: env.REPORT_LOG,
          ...secrets,
        });
        expect(response.status).toBe(401);
      }
    }
    expect(await rows()).toHaveLength(0);
  });

  it("with only one secret configured, that one works and the unset one is blocked", async () => {
    const onlyTwo = { REPORT_LOG: env.REPORT_LOG, INGRESS_SECRET_TWO: SECRET_TWO };
    expect((await callWorker(buildRequest({ secret: SECRET_ONE }), onlyTwo)).status).toBe(401);
    expect((await callWorker(buildRequest({ secret: SECRET_TWO }), onlyTwo)).status).toBe(201);

    const onlyOne = { REPORT_LOG: env.REPORT_LOG, INGRESS_SECRET_ONE: SECRET_ONE };
    expect((await callWorker(buildRequest({ secret: SECRET_TWO }), onlyOne)).status).toBe(401);
    expect((await callWorker(buildRequest({ secret: SECRET_ONE }), onlyOne)).status).toBe(201);
  });
});

describe("request validation", () => {
  it("415 unless Content-Type is text/plain (utf-8)", async () => {
    const bytes = new TextEncoder().encode("report text");
    await expectRejected(await upload({ headers: { "Content-Type": "application/json" } }), 415);
    await expectRejected(await upload({ headers: { "Content-Type": "text/html" } }), 415);
    await expectRejected(await upload({ headers: { "Content-Type": "text/plain; charset=latin1" } }), 415);
    // A Uint8Array body gets no automatic Content-Type, so this really is "header missing".
    await expectRejected(await upload({ body: bytes, headers: { "Content-Type": null } }), 415);
  });

  it("accepts text/plain in any case, with or without a utf-8 charset", async () => {
    for (const contentType of ["text/plain", "TEXT/PLAIN", "text/plain; charset=UTF-8", 'text/plain; charset="utf-8"']) {
      expect((await upload({ headers: { "Content-Type": contentType } })).status).toBe(201);
    }
  });

  it.each([
    ["missing", null],
    ["empty", ""],
    ["no slash", "world"],
    ["no run time", "world/"],
    ["no source", "/2026-11-03T11-40-00"],
    ["unknown source", "crypto/2026-11-03T11-40-00"],
    ["source typo (grok, not grok-sentiment)", "grok/2026-11-03T11-40-00"],
    ["source is case-sensitive", "World/2026-11-03T11-40-00"],
    ["source is a prefix of a real one", "sent/2026-11-03T11-40-00"],
    ["run time uses colons", "world/2026-11-03T11:40:00"],
    ["run time has no seconds", "world/2026-11-03T11-40"],
    ["run time has a trailing Z", "world/2026-11-03T11-40-00Z"],
    ["run time has milliseconds", "world/2026-11-03T11-40-00.000"],
    ["not a run time", "world/run-1"],
    ["trailing junk", "world/2026-11-03T11-40-00/extra"],
    ["space inside", "world/2026-11-03 11-40-00"],
    ["impossible date (Feb 30)", "world/2026-02-30T11-40-00"],
    ["impossible month", "world/2026-13-03T11-40-00"],
    ["impossible hour", "world/2026-11-03T25-40-00"],
    ["impossible minute", "world/2026-11-03T11-61-00"],
    ["non-ascii", "world/2026-11-03T11-40-0٠"],
  ])("400 for a bad Idempotency-Key: %s", async (_name, key) => {
    await expectRejected(await upload({ headers: { "Idempotency-Key": key } }), 400);
  });

  it.each(SOURCES.map((source) => [source]))("accepts the exact documented key format for source %s", async (source) => {
    const key = `${source}/2026-11-03T11-40-00`;
    const response = await upload({ headers: { "Idempotency-Key": key } });
    expect(response.status).toBe(201);
    const [row] = await rows();
    expect(row).toMatchObject({ idem_key: key, source });
  });

  it("does not require the key's run time to be recent (a restarted producer may resend an old run)", async () => {
    const response = await upload({ headers: { "Idempotency-Key": "world/2020-01-01T00-00-00" } });
    expect(response.status).toBe(201);
  });

  it.each([
    ["missing", null],
    ["empty", ""],
    ["date only", "2026-11-03"],
    ["with milliseconds", "2026-11-03T11:40:00.000Z"],
    ["with an offset", "2026-11-03T11:40:00+00:00"],
    ["lowercase z", "2026-11-03T11:40:00z"],
    ["not a time", "yesterday"],
    ["impossible date (Feb 30)", "2026-02-30T11:40:00Z"],
    ["impossible month", "2026-13-01T11:40:00Z"],
    ["impossible hour", "2026-11-03T25:00:00Z"],
  ])("400 for a bad X-Report-Time: %s", async (_name, time) => {
    await expectRejected(await upload({ headers: { "X-Report-Time": time } }), 400);
  });

  it("400 when X-Report-Time is too far in the future or too old", async () => {
    await expectRejected(await upload({ headers: { "X-Report-Time": reportTime(10 * 60 * 1000) } }), 400);
    await expectRejected(await upload({ headers: { "X-Report-Time": reportTime(-25 * 60 * 60 * 1000) } }), 400);
  });

  it("accepts X-Report-Time inside the window (a little ahead, almost 24h old)", async () => {
    expect((await upload({ headers: { "X-Report-Time": reportTime(2 * 60 * 1000) } })).status).toBe(201);
    expect((await upload({ headers: { "X-Report-Time": reportTime(-23 * 60 * 60 * 1000) } })).status).toBe(201);
  });

  it("400 for an empty body", async () => {
    await expectRejected(await upload({ body: "" }), 400);
    await expectRejected(await upload({ body: new Uint8Array(0) }), 400);
  });

  it("400 for a body that is not valid UTF-8", async () => {
    await expectRejected(await upload({ body: new Uint8Array([0x68, 0x69, 0xff, 0xfe, 0x21]) }), 400);
    await expectRejected(await upload({ body: new Uint8Array([0xc3, 0x28]) }), 400);
  });
});

describe("size limit", () => {
  it("accepts a body of exactly 64 KB", async () => {
    const response = await upload({ body: "a".repeat(MAX_BODY_BYTES) });
    expect(response.status).toBe(201);
    expect((await rows())[0]!.body).toHaveLength(MAX_BODY_BYTES);
  });

  it("413 for a body one byte over 64 KB (Content-Length known up front)", async () => {
    await expectRejected(await upload({ body: "a".repeat(MAX_BODY_BYTES + 1) }), 413);
  });

  it("413 for an oversized streamed body with no Content-Length", async () => {
    const chunk = new Uint8Array(16 * 1024).fill(0x61);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 10) return controller.close();
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const request = new Request(UPLOAD_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET_ONE}`,
        "Content-Type": "text/plain",
        "Idempotency-Key": nextKey(),
        "X-Report-Time": reportTime(),
      },
      body: stream,
      // @ts-expect-error `duplex` is required for streamed request bodies but is missing from the types.
      duplex: "half",
    });
    expect(request.headers.get("Content-Length")).toBeNull();
    await expectRejected(await exports.default.fetch(request), 413);
  });

  it("measures bytes, not characters (multibyte text over the byte limit is rejected)", async () => {
    const body = "é".repeat(MAX_BODY_BYTES / 2 + 1); // 2 bytes each => 64 KB + 2 bytes
    await expectRejected(await upload({ body }), 413);
  });
});

describe("storing reports", () => {
  it("stores a report and returns 201 with seq 1", async () => {
    const body = "AAPL: bullish\nsecond line\n";
    const key = nextKey();
    const time = reportTime(-60 * 1000);
    const before = Date.now();

    const response = await upload({ body, headers: { "Idempotency-Key": key, "X-Report-Time": time } });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ seq: 1 });

    const [row, ...rest] = await rows();
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({
      seq: 1,
      idem_key: key,
      source: "world",
      report_time: time,
      body,
      sha256: await sha256Hex(new TextEncoder().encode(body)),
    });
    expect(row!.received_at).toBeGreaterThanOrEqual(before);
    expect(row!.received_at).toBeLessThanOrEqual(Date.now());
  });

  it("takes the source from the Idempotency-Key, whichever secret was used", async () => {
    await upload({ secret: SECRET_ONE, headers: { "Idempotency-Key": nextKey("sentiment") } });
    await upload({ secret: SECRET_TWO, headers: { "Idempotency-Key": nextKey("grok-sentiment") } });
    expect((await rows()).map((row) => row.source)).toEqual(["sentiment", "grok-sentiment"]);
  });

  it("stores the text byte-exactly: multibyte UTF-8, CRLF, and a leading BOM", async () => {
    const texts = ["héllo — 世界 🚀", "line1\r\nline2\r\n", "﻿starts with a BOM", "  padded  "];
    for (const text of texts) {
      expect((await upload({ body: text })).status).toBe(201);
    }
    const stored = await rows();
    expect(stored.map((row) => row.body)).toEqual(texts);
    for (const row of stored) {
      expect(row.sha256).toBe(await sha256Hex(new TextEncoder().encode(row.body)));
    }
  });

  it("assigns gapless, increasing sequence numbers", async () => {
    for (let expected = 1; expected <= 5; expected++) {
      const response = await upload();
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ seq: expected });
    }
    expect((await rows()).map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("is idempotent: an exact retry returns 200 with the same seq and stores nothing new", async () => {
    const options = { body: "same report", headers: { "Idempotency-Key": nextKey() } };
    const first = await upload(options);
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ seq: 1 });

    for (let retry = 0; retry < 3; retry++) {
      const again = await upload(options);
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ seq: 1 });
    }
    expect(await rows()).toHaveLength(1);

    expect(await (await upload()).json()).toEqual({ seq: 2 });
  });

  it("a retry may carry a different X-Report-Time and is still a duplicate", async () => {
    const key = nextKey();
    await upload({ body: "r", headers: { "Idempotency-Key": key, "X-Report-Time": reportTime(-120_000) } });
    const retry = await upload({ body: "r", headers: { "Idempotency-Key": key, "X-Report-Time": reportTime() } });
    expect(retry.status).toBe(200);
    expect(await rows()).toHaveLength(1);
  });

  it("409 when the same key arrives with a different body, and keeps the original", async () => {
    const key = nextKey();
    expect((await upload({ body: "original", headers: { "Idempotency-Key": key } })).status).toBe(201);

    const conflict = await upload({ body: "tampered", headers: { "Idempotency-Key": key } });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toBe("");

    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.body).toBe("original");
    expect(await (await upload()).json()).toEqual({ seq: 2 });
  });

  it("concurrent identical uploads produce exactly one row", async () => {
    const options = { body: "racing", headers: { "Idempotency-Key": nextKey() } };
    const responses = await Promise.all(Array.from({ length: 10 }, () => upload(options)));
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
    for (const response of responses) expect(await response.json()).toEqual({ seq: 1 });
    expect(await rows()).toHaveLength(1);
  });

  it("concurrent distinct uploads get unique, gapless sequence numbers", async () => {
    const responses = await Promise.all(Array.from({ length: 20 }, (_, i) => upload({ body: `report ${i}` })));
    for (const response of responses) expect(response.status).toBe(201);
    const seqs = (await Promise.all(responses.map((response) => response.json<{ seq: number }>()))).map(
      (json) => json.seq,
    );
    expect([...seqs].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect((await rows()).map((row) => row.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it("never reports success when the Durable Object fails (500, not 2xx)", async () => {
    const broken = {
      idFromName: () => ({}),
      get: () => ({
        store: () => {
          throw new Error("boom");
        },
      }),
    } as unknown as typeof env.REPORT_LOG;
    const response = await callWorker(buildRequest(), { ...env, REPORT_LOG: broken });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
  });
});

describe("the log's own state", () => {
  it("creates a stable epoch once, and keeps it across eviction and further uploads", async () => {
    await upload();
    const first = await epoch();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    await upload();
    expect(await epoch()).toBe(first);

    await evictDurableObject(logStub());
    await upload();
    expect(await epoch()).toBe(first);
    expect(await rows()).toHaveLength(3);
  });
});

describe("automatic deletion (prune alarm)", () => {
  const ageRow = (seq: number, ageMs: number): Promise<void> =>
    runInDurableObject(logStub(), (_instance, state) => {
      state.storage.sql.exec("UPDATE reports SET received_at = ? WHERE seq = ?", Date.now() - ageMs, seq);
    });

  it("uses the agreed retention numbers: 7 days kept, pruned hourly", () => {
    // Pinned to literals on purpose: the other tests import these constants, so they would not notice a change.
    expect(RETENTION_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(PRUNE_INTERVAL_MS).toBe(60 * 60 * 1000);
  });

  it("arms a prune alarm on the first upload, about an hour out", async () => {
    expect(await alarmTime()).toBeNull();
    await upload();
    const at = await alarmTime();
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThan(Date.now() + PRUNE_INTERVAL_MS - 60_000);
    expect(at!).toBeLessThanOrEqual(Date.now() + PRUNE_INTERVAL_MS);
  });

  it("does not push the alarm back on later uploads", async () => {
    await upload();
    const armed = await alarmTime();
    await upload();
    await upload();
    expect(await alarmTime()).toBe(armed);
  });

  it("deletes only reports older than 7 days, and re-arms while reports remain", async () => {
    for (let i = 0; i < 4; i++) await upload({ body: `report ${i}` });
    await ageRow(1, RETENTION_MS + 60_000);
    await ageRow(2, RETENTION_MS + 30 * 24 * 60 * 60 * 1000);
    await ageRow(3, RETENTION_MS - 60_000);

    expect(await runDurableObjectAlarm(logStub())).toBe(true);
    expect((await rows()).map((row) => row.seq)).toEqual([3, 4]);

    const next = await alarmTime();
    expect(next).not.toBeNull();
    expect(next!).toBeGreaterThan(Date.now() + PRUNE_INTERVAL_MS - 60_000);
  });

  it("stops re-arming once the log is empty, and the next upload re-arms it", async () => {
    await upload();
    await ageRow(1, RETENTION_MS + 60_000);
    expect(await runDurableObjectAlarm(logStub())).toBe(true);
    expect(await rows()).toHaveLength(0);
    expect(await alarmTime()).toBeNull();

    await upload();
    expect(await alarmTime()).not.toBeNull();
  });

  it("never reuses or resets sequence numbers after pruning, even when every row is gone", async () => {
    for (let i = 0; i < 3; i++) await upload({ body: `report ${i}` });
    for (const seq of [1, 2, 3]) await ageRow(seq, RETENTION_MS + 60_000);
    await runDurableObjectAlarm(logStub());
    expect(await rows()).toHaveLength(0);

    const response = await upload();
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ seq: 4 });
  });

  it("does nothing harmful when the alarm fires with nothing to delete", async () => {
    await upload();
    expect(await runDurableObjectAlarm(logStub())).toBe(true);
    expect(await rows()).toHaveLength(1);
  });
});
