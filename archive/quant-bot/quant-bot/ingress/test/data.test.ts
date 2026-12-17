// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { MAX_REPORTS_PER_RESPONSE, RETENTION_MS } from "../src/report-log";

const UPLOAD_SECRET = "test-secret-one";
const READ_ONE = "test-read-one";
const READ_TWO = "test-read-two";
const DATA_URL = "https://ingress.test/v1/data";
const UPLOAD_URL = "https://ingress.test/v1/upload";
const SOURCES = ["world", "sentiment", "grok-sentiment"] as const;

type Report = {
  seq: number;
  source: string;
  idempotencyKey: string;
  reportTime: string;
  receivedAt: string;
  sha256: string;
  body: string;
};

type DataResponse = {
  epoch: string;
  serverTime: string;
  head: number;
  oldest: number | null;
  hasMore: boolean;
  reports: Report[];
};

const logStub = () => env.REPORT_LOG.get(env.REPORT_LOG.idFromName("ingress"));

beforeEach(async () => {
  await runInDurableObject(logStub(), async (_instance, state) => {
    state.storage.sql.exec("DELETE FROM reports");
    state.storage.sql.exec("DELETE FROM sqlite_sequence WHERE name = 'reports'");
    await state.storage.deleteAlarm();
  });
});

interface ReadOptions {
  secret?: string | null; // null => send no Authorization header
  query?: string;
  method?: string;
}

function readRequest(options: ReadOptions = {}): Request {
  const headers = new Headers();
  const secret = options.secret === undefined ? READ_ONE : options.secret;
  if (secret !== null) headers.set("Authorization", `Bearer ${secret}`);
  return new Request(`${DATA_URL}${options.query ?? ""}`, { method: options.method ?? "GET", headers });
}

const read = (options: ReadOptions = {}): Promise<Response> => exports.default.fetch(readRequest(options));

async function readOk(query = ""): Promise<DataResponse> {
  const response = await read({ query });
  expect(response.status).toBe(200);
  return response.json<DataResponse>();
}

const callWorker = (request: Request, workerEnv: Parameters<typeof worker.fetch>[1]): Promise<Response> =>
  worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, workerEnv);

let counter = 0;
function nextKey(source: string = "world"): string {
  const runStart = new Date(Date.UTC(2026, 10, 3, 11, 40, 0) + ++counter * 1000);
  return `${source}/${runStart.toISOString().slice(0, 19).replace(/:/g, "-")}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Stores through the Durable Object directly: faster than HTTP, and the upload path has its own tests.
async function seed(text = "report", source: string = "world"): Promise<number> {
  const result = await logStub().store({
    idempotencyKey: nextKey(source),
    source,
    reportTime: "2026-11-03T11:40:00Z",
    sha256: await sha256Hex(text),
    body: text,
  });
  if (result.status !== "created") throw new Error(`seed failed: ${result.status}`);
  return result.seq;
}

const seedMany = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i++) await seed(`report ${i + 1}`);
};

const dbState = () =>
  runInDurableObject(logStub(), (_instance, state) => ({
    rows: state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM reports").one().n,
    sequence: state.storage.sql.exec("SELECT name, seq FROM sqlite_sequence").toArray(),
  }));

const alarmTime = (): Promise<number | null> =>
  runInDurableObject(logStub(), (_instance, state) => state.storage.getAlarm());

const ageRow = (seq: number, ageMs: number): Promise<void> =>
  runInDurableObject(logStub(), (_instance, state) => {
    state.storage.sql.exec("UPDATE reports SET received_at = ? WHERE seq = ?", Date.now() - ageMs, seq);
  });

describe("authentication and routing", () => {
  it.each([
    ["no Authorization header", null],
    ["wrong secret", "nope"],
    ["near-miss of a read secret", `${READ_ONE}x`],
    ["prefix of a read secret", READ_ONE.slice(0, -1)],
    ["an UPLOAD secret", UPLOAD_SECRET],
  ])("blocks with 401 and an empty body: %s", async (_name, secret) => {
    const response = await read({ secret });
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
  });

  it("blocks with 401: empty bearer token, missing Bearer scheme, wrong scheme", async () => {
    for (const header of ["Bearer ", READ_ONE, `Basic ${READ_ONE}`]) {
      const request = new Request(DATA_URL, { headers: { Authorization: header } });
      expect((await exports.default.fetch(request)).status).toBe(401);
    }
  });

  it("a read secret does NOT authorize uploads", async () => {
    for (const secret of [READ_ONE, READ_TWO]) {
      const request = new Request(UPLOAD_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "text/plain",
          "Idempotency-Key": nextKey(),
          "X-Report-Time": new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        },
        body: "report",
      });
      expect((await exports.default.fetch(request)).status).toBe(401);
    }
    expect((await dbState()).rows).toBe(0);
  });

  it("either read secret works", async () => {
    expect((await read({ secret: READ_ONE })).status).toBe(200);
    expect((await read({ secret: READ_TWO })).status).toBe(200);
  });

  it("fails closed when no read secrets are configured, even if upload secrets are", async () => {
    for (const secrets of [
      {},
      { INGRESS_READ_SECRET_ONE: undefined, INGRESS_READ_SECRET_TWO: undefined },
      { INGRESS_READ_SECRET_ONE: "", INGRESS_READ_SECRET_TWO: "" },
    ]) {
      for (const token of ["x", "undefined", "null", READ_ONE, UPLOAD_SECRET]) {
        const response = await callWorker(readRequest({ secret: token }), {
          REPORT_LOG: env.REPORT_LOG,
          INGRESS_SECRET_ONE: UPLOAD_SECRET,
          ...secrets,
        });
        expect(response.status).toBe(401);
      }
    }
  });

  it("with only one read secret configured, that one works and the unset one is blocked", async () => {
    const onlyTwo = { REPORT_LOG: env.REPORT_LOG, INGRESS_READ_SECRET_TWO: READ_TWO };
    expect((await callWorker(readRequest({ secret: READ_ONE }), onlyTwo)).status).toBe(401);
    expect((await callWorker(readRequest({ secret: READ_TWO }), onlyTwo)).status).toBe(200);

    const onlyOne = { REPORT_LOG: env.REPORT_LOG, INGRESS_READ_SECRET_ONE: READ_ONE };
    expect((await callWorker(readRequest({ secret: READ_TWO }), onlyOne)).status).toBe(401);
    expect((await callWorker(readRequest({ secret: READ_ONE }), onlyOne)).status).toBe(200);
  });

  it("checks auth before the method, so unauthenticated callers learn nothing", async () => {
    expect((await read({ method: "POST", secret: null })).status).toBe(401);
    expect((await read({ method: "DELETE", secret: "nope" })).status).toBe(401);
  });

  it.each(["POST", "PUT", "DELETE", "PATCH", "HEAD"])("405 with Allow: GET for an authorized %s", async (method) => {
    const response = await read({ method });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
  });

  it("404 for other paths, including a trailing slash and the old /v1/reports name", async () => {
    for (const path of ["/v1/data/", "/v1/reports", "/v1", "/data"]) {
      const request = new Request(`https://ingress.test${path}`, { headers: { Authorization: `Bearer ${READ_ONE}` } });
      expect((await exports.default.fetch(request)).status).toBe(404);
    }
  });
});

describe("the after parameter", () => {
  it.each([
    ["letters", "?after=abc"],
    ["negative", "?after=-1"],
    ["decimal", "?after=1.5"],
    ["exponent", "?after=1e3"],
    ["empty", "?after="],
    ["hex", "?after=0x10"],
    ["plus sign", "?after=%2B1"],
    ["space", "?after=%201"],
    ["unsafe integer", "?after=99999999999999999999"],
  ])("400 with an empty body: %s", async (_name, query) => {
    const response = await read({ query });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
  });

  it("a missing after behaves like after=0", async () => {
    await seedMany(3);
    const without = await readOk();
    const zero = await readOk("?after=0");
    expect(without.reports.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(zero.reports).toEqual(without.reports);
  });

  it("ignores unknown parameters and uses the first after when repeated", async () => {
    await seedMany(3);
    expect((await readOk("?foo=bar&after=1")).reports.map((r) => r.seq)).toEqual([2, 3]);
    expect((await readOk("?after=2&after=0")).reports.map((r) => r.seq)).toEqual([3]);
  });
});

describe("what comes back", () => {
  it("returns only the reports after N, ascending (the 2004 -> 2005, 2006, 2007 case)", async () => {
    await seedMany(7);
    const data = await readOk("?after=4");
    expect(data.reports.map((r) => r.seq)).toEqual([5, 6, 7]);
    expect(data.head).toBe(7);
    expect(data.oldest).toBe(1);
    expect(data.hasMore).toBe(false);
  });

  it("returns every field, correctly", async () => {
    const seq = await seed("AAPL: bullish\n", "sentiment");
    const [report] = (await readOk()).reports;
    expect(report).toEqual({
      seq,
      source: "sentiment",
      idempotencyKey: expect.stringMatching(/^sentiment\/2026-11-03T11-4\d-\d{2}$/),
      reportTime: "2026-11-03T11:40:00Z",
      receivedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
      sha256: await sha256Hex("AAPL: bullish\n"),
      body: "AAPL: bullish\n",
    });
    expect(Math.abs(Date.parse(report!.receivedAt) - Date.now())).toBeLessThan(5000);
  });

  it("returns reports from every source and key, unfiltered", async () => {
    for (const source of SOURCES) await seed(`from ${source}`, source);
    const data = await readOk();
    expect(data.reports.map((r) => r.source)).toEqual([...SOURCES]);
    expect(data.reports.map((r) => r.body)).toEqual(SOURCES.map((s) => `from ${s}`));
  });

  it("returns the body byte-exactly: multibyte text, CRLF, a leading BOM, padding", async () => {
    const texts = ["héllo — 世界 🚀", "line1\r\nline2\r\n", "﻿starts with a BOM", "  padded  ", "a\u0000b\u001b[31mred"];
    for (const text of texts) await seed(text);
    const data = await readOk();
    expect(data.reports.map((r) => r.body)).toEqual(texts);
    for (const report of data.reports) expect(report.sha256).toBe(await sha256Hex(report.body));
  });

  it("reports serverTime in strict UTC seconds, close to now", async () => {
    const { serverTime } = await readOk();
    expect(serverTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(Math.abs(Date.parse(serverTime) - Date.now())).toBeLessThan(5000);
  });

  it("sends JSON with Cache-Control: no-store", async () => {
    const response = await read();
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("edges", () => {
  it("an empty log: no reports, head 0, oldest null, an epoch", async () => {
    const data = await readOk();
    expect(data).toMatchObject({ reports: [], head: 0, oldest: null, hasMore: false });
    expect(data.epoch).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("after equal to head returns nothing but still reports head, oldest and epoch", async () => {
    await seedMany(3);
    const data = await readOk("?after=3");
    expect(data).toMatchObject({ reports: [], head: 3, oldest: 1, hasMore: false });
  });

  it("after beyond head is not an error: empty list, so a client can detect a reset log", async () => {
    await seedMany(3);
    const data = await readOk("?after=500");
    expect(data).toMatchObject({ reports: [], head: 3, oldest: 1, hasMore: false });
  });

  it("caps a response at 100: exactly 100 stored -> hasMore false", async () => {
    await seedMany(MAX_REPORTS_PER_RESPONSE);
    const data = await readOk();
    expect(data.reports).toHaveLength(MAX_REPORTS_PER_RESPONSE);
    expect(data.hasMore).toBe(false);
  });

  it("caps a response at 100: 101 stored -> 100 returned, hasMore true, follow-up returns the last", async () => {
    await seedMany(MAX_REPORTS_PER_RESPONSE + 1);
    const first = await readOk();
    expect(first.reports.map((r) => r.seq)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(first.hasMore).toBe(true);
    expect(first.head).toBe(101);

    const second = await readOk("?after=100");
    expect(second.reports.map((r) => r.seq)).toEqual([101]);
    expect(second.hasMore).toBe(false);
  });

  it("paging with the last seq returns every report exactly once, gapless", async () => {
    await seedMany(250);
    const seen: number[] = [];
    let after = 0;
    for (let page = 0; page < 5; page++) {
      const data = await readOk(`?after=${after}`);
      seen.push(...data.reports.map((r) => r.seq));
      after = data.reports.at(-1)?.seq ?? after;
      if (!data.hasMore) break;
    }
    expect(seen).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
  });
});

describe("pruning", () => {
  it("head never goes backwards and oldest advances when old reports are pruned", async () => {
    await seedMany(3);
    await ageRow(1, RETENTION_MS + 60_000);
    await ageRow(2, RETENTION_MS + 60_000);
    expect(await runDurableObjectAlarm(logStub())).toBe(true);

    const data = await readOk("?after=0");
    expect(data.reports.map((r) => r.seq)).toEqual([3]);
    expect(data.head).toBe(3);
    expect(data.oldest).toBe(3);
  });

  it("with every report pruned, head still reports the highest number ever assigned", async () => {
    await seedMany(3);
    for (const seq of [1, 2, 3]) await ageRow(seq, RETENTION_MS + 60_000);
    await runDurableObjectAlarm(logStub());

    const data = await readOk();
    expect(data).toMatchObject({ reports: [], head: 3, oldest: null });

    await seed();
    expect(await readOk()).toMatchObject({ head: 4, oldest: 4 });
  });
});

describe("a read changes nothing", () => {
  it("repeated reads return identical data", async () => {
    await seedMany(5);
    const strip = ({ serverTime: _serverTime, ...rest }: DataResponse) => rest;
    const first = strip(await readOk("?after=1"));
    expect(strip(await readOk("?after=1"))).toEqual(first);
    expect(strip(await readOk("?after=1"))).toEqual(first);
  });

  it("does not touch rows or the sequence counter", async () => {
    await seedMany(3);
    const before = await dbState();
    await readOk();
    await readOk("?after=1");
    await readOk("?after=999");
    expect(await dbState()).toEqual(before);
  });

  it("does not arm the prune alarm", async () => {
    await readOk();
    expect(await alarmTime()).toBeNull();
  });

  it("a read after an upload does not change the alarm that the upload armed", async () => {
    await seed();
    const armed = await alarmTime();
    expect(armed).not.toBeNull();
    await readOk();
    expect(await alarmTime()).toBe(armed);
  });
});

describe("epoch", () => {
  it("is stable across reads, uploads and eviction, and matches the stored value", async () => {
    const first = (await readOk()).epoch;
    await seed();
    expect((await readOk()).epoch).toBe(first);

    await evictDurableObject(logStub());
    expect((await readOk()).epoch).toBe(first);

    const stored = await runInDurableObject(
      logStub(),
      (_instance, state) => state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'epoch'").one().value,
    );
    expect(stored).toBe(first);
  });
});

describe("failures", () => {
  it("a Durable Object failure is a 500 with an empty body, never a 2xx", async () => {
    const broken = {
      idFromName: () => ({}),
      get: () => ({
        list: () => {
          throw new Error("boom");
        },
      }),
    } as unknown as typeof env.REPORT_LOG;
    const response = await callWorker(readRequest(), { ...env, REPORT_LOG: broken });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
  });
});
