// free signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { REPORT_SOURCES, type SettingsResult } from "../src/config.ts";
import { openDatabase } from "../src/db/database.ts";
import { createReportStore, type ReportStore } from "../src/db/reports.ts";
import { createIngressDataJob, DEFAULT_TIMING, type Timing } from "../src/jobs/ingress-data.ts";
import type { CursorLoad, CursorState, CursorStore } from "../src/state/cursor.ts";

const SECRET = "s3cret-read-value";
const URL_DATA = "https://ingress.test/v1/data";

type Call = { url: URL; init: RequestInit };
type Handler = (call: Call) => Response | Promise<Response>;

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function report(seq: number, body = `report ${seq}`, source = "world") {
  return {
    seq,
    source,
    idempotencyKey: `world/2026-11-04T10-00-${String(seq % 60).padStart(2, "0")}`,
    reportTime: "2026-11-04T10:00:00Z",
    receivedAt: "2026-11-04T10:00:01Z",
    sha256: sha256Hex(body),
    body,
  };
}

function page(
  reports: ReturnType<typeof report>[],
  extra: Partial<{ epoch: string; head: number; oldest: number | null; hasMore: boolean }> = {},
) {
  return {
    epoch: "epoch-1",
    head: reports.at(-1)?.seq ?? 0,
    oldest: reports[0]?.seq ?? null,
    hasMore: false,
    reports,
    ...extra,
  };
}

const hang: Handler = ({ init }) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
  });

const refused: Handler = () => {
  throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
};

function memoryCursor(initial: CursorLoad = { status: "missing" }) {
  const saves: CursorState[] = [];
  const store: CursorStore = {
    load: async () => initial,
    save: async (state) => void saves.push({ ...state }),
  };
  return { store, saves };
}

const goodSettings = (): SettingsResult => ({ ok: true, settings: { url: URL_DATA, secret: SECRET } });

interface SetupExtras {
  settings?: () => SettingsResult;
  cursor?: CursorStore;
  reports?: ReportStore;
}

function setup(handlers: Handler | Handler[], timing: Partial<Timing> = {}, extras: SetupExtras = {}) {
  const logs: string[] = [];
  const errors: string[] = [];
  const notices: string[] = [];
  const calls: Call[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: new URL(String(input)), init: init ?? {} };
    calls.push(call);
    const handler = Array.isArray(handlers) ? handlers[Math.min(calls.length - 1, handlers.length - 1)]! : handlers;
    return handler(call);
  }) as typeof fetch;

  const memory = memoryCursor();
  const store = createReportStore(openDatabase(":memory:"));
  const job = createIngressDataJob({
    getSettings: extras.settings ?? goodSettings,
    cursor: extras.cursor ?? memory.store,
    reports: extras.reports ?? store,
    fetch: fakeFetch,
    log: (line) => logs.push(line),
    alert: (message) => errors.push(message),
    notice: (message) => notices.push(message),
    timing: { attemptTimeoutMs: 200, runDeadlineMs: 2000, backoffMs: [1, 1], maxPages: 50, ...timing },
  });
  const run = (signal: AbortSignal = new AbortController().signal): Promise<void> => job.run(signal);
  const runTimes = async (times: number): Promise<void> => {
    for (let i = 0; i < times; i++) await run();
  };
  return { job, run, runTimes, logs, errors, notices, calls, saves: memory.saves, store };
}

const after = (call: Call | undefined): string | null => call?.url.searchParams.get("after") ?? null;
const noSecret = (...texts: unknown[]): boolean => !JSON.stringify(texts).includes(SECRET);

describe("ingress-data job: what it logs", () => {
  it("has a name and a 20 s interval", () => {
    const { job } = setup(() => json(page([])));
    assert.equal(job.name, "ingress-data");
    assert.equal(job.everyMs, 20_000);
  });

  it("sends an authenticated GET and logs one JSON line per report, in order", async () => {
    const reports = [report(1), report(2), report(3)];
    const { run, logs, errors, calls } = setup(() => json(page(reports)));
    await run();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.init.method, "GET");
    assert.equal(calls[0]!.url.origin + calls[0]!.url.pathname, URL_DATA);
    assert.equal(after(calls[0]), "0");
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(headers.Accept, "application/json");

    assert.equal(logs.length, 3);
    assert.deepEqual(logs.map((line) => JSON.parse(line)), reports);
    assert.deepEqual(errors, []);
  });

  it("asks for after=<last seq> on the next run and logs nothing new when caught up", async () => {
    const { run, logs, errors, calls } = setup([
      () => json(page([report(1), report(2), report(3)])),
      () => json(page([], { head: 3, oldest: 1 })),
    ]);
    await run();
    await run();

    assert.equal(after(calls[0]), "0");
    assert.equal(after(calls[1]), "3");
    assert.equal(logs.length, 3);
    assert.deepEqual(errors, []);
  });

  it("is silent when ingress is empty", async () => {
    const { run, logs, errors } = setup(() => json(page([], { head: 0, oldest: null })));
    await run();
    await run();
    assert.deepEqual(logs, []);
    assert.deepEqual(errors, []);
  });

  it("replays everything stored on the first run, even if the oldest is not seq 1", async () => {
    const { run, logs, errors } = setup(() => json(page([report(2001), report(2002)], { head: 2002 })));
    await run();
    assert.equal(logs.length, 2);
    assert.deepEqual(errors, []);
  });

  it("follows hasMore within one run, using the new cursor each time", async () => {
    const { run, logs, errors, calls } = setup([
      () => json(page([report(1), report(2)], { hasMore: true, head: 3 })),
      () => json(page([report(3)], { head: 3, oldest: 1 })),
    ]);
    await run();
    assert.equal(calls.length, 2);
    assert.equal(after(calls[1]), "2");
    assert.equal(logs.length, 3);
    assert.deepEqual(errors, []);
  });

  it("stops after maxPages pages even if ingress keeps saying hasMore", async () => {
    let seq = 0;
    const { run, calls, logs } = setup(() => json(page([report(++seq)], { hasMore: true, head: 1000, oldest: 1 })), {
      maxPages: 3,
    });
    await run();
    assert.equal(calls.length, 3);
    assert.equal(logs.length, 3);
  });

  it("one log line per report even when the body holds newlines, escape codes, C1 controls or line separators", async () => {
    const dangerous = [0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x9b, 0x2028, 0x2029].map((code) => String.fromCharCode(code));
    const body = `line1${dangerous.join("|")}end`;
    const { run, logs } = setup(() => json(page([report(1, body)])));
    await run();
    assert.equal(logs.length, 1);
    for (const char of dangerous) assert.ok(!logs[0]!.includes(char), `raw U+${char.charCodeAt(0).toString(16)} in log line`);
    assert.equal(JSON.parse(logs[0]!).body, body);
  });

  it("leaves ordinary text, emoji and non-Latin scripts readable", async () => {
    const body = "héllo — 世界 🚀 ☃";
    const { run, logs } = setup(() => json(page([report(1, body)])));
    await run();
    assert.ok(logs[0]!.includes(body));
    assert.equal(JSON.parse(logs[0]!).body, body);
  });
});

describe("ingress-data job: failures end the run quietly and the next run tries again", () => {
  it("retries a 503 and then succeeds without logging an error", async () => {
    const { run, logs, errors, calls } = setup([() => new Response(null, { status: 503 }), () => json(page([report(1)]))]);
    await run();
    assert.equal(calls.length, 2);
    assert.equal(logs.length, 1);
    assert.deepEqual(errors, []);
  });

  it("retries 408, 429 and 5xx up to 3 attempts per run, and alerts on the 3rd failed run", async () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      const { runTimes, logs, errors, calls } = setup(() => new Response(null, { status }));
      await runTimes(3);
      assert.equal(calls.length, 9, `status ${status}`);
      assert.deepEqual(logs, []);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, new RegExp(`failing for 3 runs in a row: HTTP ${status} after 3 attempts`));
    }
  });

  it("does not retry 400, 401, 404 or 405", async () => {
    for (const status of [400, 401, 404, 405]) {
      const { run, errors, calls } = setup(() => new Response(null, { status }));
      await run();
      assert.equal(calls.length, 1, `status ${status}`);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, new RegExp(`HTTP ${status}`));
    }
  });

  it("retries a network error 3 times per run, then alerts with the error code on the 3rd failed run", async () => {
    const { runTimes, errors, calls } = setup(refused);
    await runTimes(3);
    assert.equal(calls.length, 9);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /ECONNREFUSED/);
    assert.match(errors[0]!, /after 3 attempts/);
  });

  it("times out a hung request per attempt, retries, then alerts on the 3rd failed run", async () => {
    const { runTimes, errors, calls } = setup(hang, { attemptTimeoutMs: 20 });
    await runTimes(3);
    assert.equal(calls.length, 9);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /timed out after 20 ms/);
  });

  it("ends the whole run at the run deadline, before using every attempt", async () => {
    const { runTimes, errors, calls } = setup(hang, { attemptTimeoutMs: 5_000, runDeadlineMs: 40 });
    await runTimes(3);
    assert.equal(calls.length, 3);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /run deadline of 40 ms exceeded/);
  });

  it("aborting the job cancels an in-flight request and logs nothing", async () => {
    const controller = new AbortController();
    const { run, errors, calls } = setup(hang, { attemptTimeoutMs: 5_000, runDeadlineMs: 5_000 });
    const running = run(controller.signal);
    await flush();
    assert.equal(calls.length, 1);

    controller.abort();
    await running;
    assert.deepEqual(errors, []);
    assert.equal(calls.length, 1);
  });

  it("a run that fails leaves the cursor alone, so the next run asks for the same data", async () => {
    const { run, calls, logs } = setup([
      () => json(page([report(1), report(2)])),
      () => new Response(null, { status: 401 }),
      () => json(page([report(3)], { oldest: 1 })),
    ]);
    await run();
    await run();
    await run();
    assert.deepEqual(calls.map(after), ["0", "2", "2"]);
    assert.equal(logs.length, 3);
  });

  it("a 200 that is not JSON is not retried within a run, and alerts on the 3rd failed run", async () => {
    const { runTimes, errors, calls, logs } = setup(() => new Response("<html>oops</html>", { status: 200 }));
    await runTimes(3);
    assert.equal(calls.length, 3);
    assert.deepEqual(logs, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /not valid JSON/);
  });

  it("a 200 with the wrong shape is not retried within a run, never processed, and alerts on the 3rd failed run", async () => {
    const broken = [
      { head: 1, oldest: 1, hasMore: false, reports: [] },
      { ...page([]), head: -1 },
      { ...page([]), hasMore: "no" },
      { ...page([]), reports: "none" },
      { ...page([report(1)]), reports: [{ seq: 1 }] },
      { ...page([report(1)]), reports: [{ ...report(1), body: 5 }] },
      { ...page([report(0)]) },
      null,
      [],
    ];
    for (const body of broken) {
      const { runTimes, errors, calls, logs } = setup(() => json(body));
      await runTimes(3);
      assert.equal(calls.length, 3);
      assert.deepEqual(logs, []);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /malformed response/);
    }
  });

  it("never puts the secret in any logged line", async () => {
    for (const handler of [refused, hang, () => new Response(null, { status: 401 }), () => new Response(null, { status: 503 })]) {
      const { runTimes, errors, notices, logs } = setup(handler, { attemptTimeoutMs: 10 });
      await runTimes(3);
      assert.ok(errors.length >= 1);
      assert.ok(noSecret(errors, notices, logs));
    }
  });
});

describe("ingress-data job: when it alerts", () => {
  const down = () => new Response(null, { status: 503 });

  it("has the agreed limits: 30 s per run, with its own deadline (25 s) and attempt timeout (8 s) inside it", () => {
    const { job } = setup(() => json(page([])));
    assert.equal(job.maxRunMs, 30_000);
    assert.equal(DEFAULT_TIMING.runDeadlineMs, 25_000);
    assert.equal(DEFAULT_TIMING.attemptTimeoutMs, 8_000);
    assert.ok(DEFAULT_TIMING.runDeadlineMs < job.maxRunMs);
  });

  it("sends nothing for the first two failed runs, then alerts on the 3rd, 9th and 15th only", async () => {
    const { run, errors } = setup(down);
    for (let n = 1; n <= 20; n++) {
      await run();
      if (n < 3) assert.deepEqual(errors, [], `after run ${n}`);
      if (n >= 4 && n <= 8) assert.equal(errors.length, 1, `after run ${n}`);
    }
    assert.equal(errors.length, 3);
    assert.match(errors[0]!, /^ingress-data: failing for 3 runs in a row: HTTP 503 after 3 attempts$/);
    assert.match(errors[1]!, /failing for 9 runs in a row/);
    assert.match(errors[2]!, /failing for 15 runs in a row/);
  });

  it("a success resets the count", async () => {
    let healthy = false;
    const { run, runTimes, errors, notices } = setup(() => (healthy ? json(page([])) : down()));
    await runTimes(2);
    healthy = true;
    await run();
    healthy = false;
    await runTimes(2);
    assert.deepEqual(errors, []);
    assert.deepEqual(notices, []);
    await run();
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /failing for 3 runs in a row/);
  });

  it("sends a recovery notice, once, only after an alert was sent", async () => {
    let healthy = false;
    const { run, runTimes, errors, notices } = setup(() => (healthy ? json(page([])) : down()));
    await runTimes(4);
    assert.equal(errors.length, 1);
    healthy = true;
    await run();
    await run();
    assert.deepEqual(notices, ["ingress-data: recovered after 4 failed runs"]);
  });

  it("no recovery notice when the failures never reached an alert", async () => {
    let healthy = false;
    const { run, runTimes, notices } = setup(() => (healthy ? json(page([])) : down()));
    await runTimes(2);
    healthy = true;
    await run();
    assert.deepEqual(notices, []);
  });

  it("a configuration mistake (401) alerts on every run, at once; merging repeats is the pusher's job", async () => {
    const { runTimes, errors } = setup(() => new Response(null, { status: 401 }));
    await runTimes(3);
    assert.equal(errors.length, 3);
    for (const message of errors) assert.equal(message, "ingress-data: HTTP 401");
  });

  it("recovery after a configuration mistake is announced too", async () => {
    let fixed = false;
    const { run, errors, notices } = setup(() => (fixed ? json(page([])) : new Response(null, { status: 401 })));
    await run();
    fixed = true;
    await run();
    assert.equal(errors.length, 1);
    assert.deepEqual(notices, ["ingress-data: recovered after 1 failed runs"]);
  });

  it("a shutdown abort is not a failure: it neither alerts nor counts", async () => {
    const { run, errors } = setup(hang, { attemptTimeoutMs: 5_000, runDeadlineMs: 5_000 });
    for (let i = 0; i < 4; i++) {
      const controller = new AbortController();
      const running = run(controller.signal);
      await flush();
      controller.abort();
      await running;
    }
    assert.deepEqual(errors, []);

    const second = setup(down);
    await second.runTimes(2);
    assert.deepEqual(second.errors, []);
  });

  it("integrity events alert immediately every time, even while the failure count is low", async () => {
    const { run, errors } = setup([
      () => json(page([report(1), report(2), report(3)])),
      () => json(page([report(10)], { head: 10 })),
      () => json(page([report(11)], { head: 11 })),
    ]);
    await run();
    await run();
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /missed reports 4\.\.9/);
  });
});

describe("ingress-data job: the saved cursor", () => {
  it("resumes from the saved cursor instead of replaying", async () => {
    const { store, saves } = memoryCursor({ status: "ok", epoch: "epoch-1", cursor: 3 });
    const { run, calls, logs, errors } = setup(() => json(page([report(4), report(5)], { oldest: 1, head: 5 })), {}, { cursor: store });
    await run();
    assert.equal(after(calls[0]), "3");
    assert.equal(logs.length, 2);
    assert.deepEqual(errors, []);
    assert.deepEqual(saves, [{ epoch: "epoch-1", cursor: 5 }]);
  });

  it("a first start with no saved cursor replays what ingress holds, then saves its place", async () => {
    const { store, saves } = memoryCursor({ status: "missing" });
    const { run, calls, logs } = setup(() => json(page([report(2001), report(2002)], { head: 2002 })), {}, { cursor: store });
    await run();
    assert.equal(after(calls[0]), "0");
    assert.equal(logs.length, 2);
    assert.deepEqual(saves, [{ epoch: "epoch-1", cursor: 2002 }]);
  });

  it("saves only after the whole batch has been logged, and only when something changed", async () => {
    const snapshots: { state: CursorState; logged: number }[] = [];
    const ctx: { logs: string[] } = { logs: [] };
    const store: CursorStore = {
      load: async () => ({ status: "missing" }),
      save: async (state) => void snapshots.push({ state: { ...state }, logged: ctx.logs.length }),
    };
    const made = setup(
      [() => json(page([report(1), report(2), report(3)])), () => json(page([], { head: 3, oldest: 1 })), () => json(page([report(4)], { oldest: 1 }))],
      {},
      { cursor: store },
    );
    ctx.logs = made.logs;
    await made.run();
    await made.run();
    await made.run();
    assert.deepEqual(snapshots, [
      { state: { epoch: "epoch-1", cursor: 3 }, logged: 3 },
      { state: { epoch: "epoch-1", cursor: 4 }, logged: 4 },
    ]);
  });

  it("does not rewrite an unchanged cursor that was loaded from disk", async () => {
    const { store, saves } = memoryCursor({ status: "ok", epoch: "epoch-1", cursor: 3 });
    const { runTimes } = setup(() => json(page([], { head: 3, oldest: 1 })), {}, { cursor: store });
    await runTimes(3);
    assert.deepEqual(saves, []);
  });

  it("a failed save alerts, the in-memory cursor still advances, and the next run tries to save again", async () => {
    let failing = true;
    const attempts: CursorState[] = [];
    const store: CursorStore = {
      load: async () => ({ status: "missing" }),
      save: async (state) => {
        attempts.push({ ...state });
        if (failing) throw Object.assign(new Error("disk is full"), { code: "ENOSPC" });
      },
    };
    const { run, calls, errors, logs } = setup(
      [() => json(page([report(1), report(2)])), () => json(page([], { head: 2, oldest: 1 })), () => json(page([], { head: 2, oldest: 1 }))],
      {},
      { cursor: store },
    );
    await run();
    assert.equal(logs.length, 2);
    assert.deepEqual(errors, ["ingress-data: could not save the cursor: ENOSPC"]);

    await run();
    assert.equal(after(calls[1]), "2");
    assert.equal(errors.length, 2);

    failing = false;
    await run();
    assert.equal(errors.length, 2);
    assert.equal(attempts.length, 3);
    assert.ok(!JSON.stringify(errors).includes("disk is full"));
  });

  it("a corrupt cursor file stops the job: no requests, and exactly one alert however many runs happen", async () => {
    const { store } = memoryCursor({ status: "corrupt", reason: "not valid JSON" });
    const { run, runTimes, calls, errors, logs } = setup(() => json(page([report(1)])), {}, { cursor: store });
    await run();
    await runTimes(5);
    assert.equal(calls.length, 0);
    assert.deepEqual(logs, []);
    assert.deepEqual(errors, ["ingress-data: cursor file unreadable (not valid JSON); refusing to run until it is fixed or deleted"]);
  });

  it("a saved epoch that differs from ingress's is a reset: alert, replay from the start, and save the new place", async () => {
    const { store, saves } = memoryCursor({ status: "ok", epoch: "old-epoch", cursor: 40 });
    const { run, calls, errors } = setup(
      [() => json(page([], { epoch: "new-epoch", head: 7, oldest: 1 })), () => json(page([report(1), report(2)], { epoch: "new-epoch", head: 2 }))],
      {},
      { cursor: store },
    );
    await run();
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /was reset/);
    await run();
    assert.deepEqual(calls.map(after), ["40", "0"]);
    assert.deepEqual(saves, [{ epoch: "new-epoch", cursor: 0 }, { epoch: "new-epoch", cursor: 2 }]);
  });

  it("a gap with nothing left stored saves the jump to head, so it is reported once", async () => {
    const { store, saves } = memoryCursor({ status: "ok", epoch: "epoch-1", cursor: 3 });
    const { run, errors } = setup(() => json(page([], { head: 20, oldest: null })), {}, { cursor: store });
    await run();
    assert.equal(errors.length, 1);
    assert.deepEqual(saves, [{ epoch: "epoch-1", cursor: 20 }]);
  });
});

describe("ingress-data job: settings, redirects and the startup self-check", () => {
  it("re-reads the settings on every run, so a changed URL or secret applies without a restart", async () => {
    let current: SettingsResult = { ok: true, settings: { url: "https://one.test/v1/data", secret: "secret-one" } };
    const { run, calls } = setup(() => json(page([])), {}, { settings: () => current });
    await run();
    current = { ok: true, settings: { url: "https://two.test/v1/data", secret: "secret-two" } };
    await run();
    assert.equal(calls[0]!.url.host, "one.test");
    assert.equal(calls[1]!.url.host, "two.test");
    assert.equal((calls[0]!.init.headers as Record<string, string>).Authorization, "Bearer secret-one");
    assert.equal((calls[1]!.init.headers as Record<string, string>).Authorization, "Bearer secret-two");
  });

  it("invalid settings alert at once and skip the run, and fixing them is announced", async () => {
    let current: SettingsResult = { ok: false, reason: "INGRESS_DATA_URL must use https (http is only allowed for localhost)" };
    const { run, calls, errors, notices } = setup(() => json(page([])), {}, { settings: () => current });
    await run();
    assert.equal(calls.length, 0);
    assert.deepEqual(errors, ["ingress-data: INGRESS_DATA_URL must use https (http is only allowed for localhost)"]);
    current = goodSettings();
    await run();
    assert.equal(calls.length, 1);
    assert.deepEqual(notices, ["ingress-data: recovered after 1 failed runs"]);
  });

  it("does not follow redirects: a 3xx is a configuration failure, sent once, never retried", async () => {
    for (const status of [301, 302, 307, 308]) {
      const { run, calls, errors } = setup(() => new Response(null, { status, headers: { Location: "https://elsewhere.test/steal" } }));
      await run();
      assert.equal(calls.length, 1, `status ${status}`);
      assert.equal(calls[0]!.init.redirect, "manual");
      assert.deepEqual(errors, [`ingress-data: HTTP ${status}: redirects are not followed`]);
    }
  });

  it("every request uses redirect: manual", async () => {
    const { run, calls } = setup(() => json(page([])));
    await run();
    assert.equal(calls[0]!.init.redirect, "manual");
  });

  it("the self-check asks for after=9007199254740991 with the bearer secret, and changes nothing", async () => {
    const { job, calls, logs, errors, notices, saves } = setup(() => json(page([], { head: 5, oldest: 1 })));
    const result = await job.check(new AbortController().signal);
    assert.deepEqual(result, { ok: true });
    assert.equal(after(calls[0]), "9007199254740991");
    assert.equal((calls[0]!.init.headers as Record<string, string>).Authorization, `Bearer ${SECRET}`);
    assert.deepEqual([logs, errors, notices, saves], [[], [], [], []]);
  });

  it("the self-check is fatal for a configuration mistake and not fatal for a transient problem", async () => {
    for (const status of [400, 401, 403, 404, 405, 302]) {
      const { job } = setup(() => new Response(null, { status }));
      const result = await job.check(new AbortController().signal);
      assert.equal(result.ok, false, `status ${status}`);
      if (!result.ok) assert.equal(result.fatal, true, `status ${status}`);
    }
    for (const status of [408, 429, 500, 503]) {
      const { job, calls } = setup(() => new Response(null, { status }));
      const result = await job.check(new AbortController().signal);
      assert.equal(calls.length, 3, `status ${status}`);
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.fatal, false, `status ${status}`);
    }
    const { job } = setup(refused);
    const unreachable = await job.check(new AbortController().signal);
    assert.equal(unreachable.ok, false);
    if (!unreachable.ok) {
      assert.equal(unreachable.fatal, false);
      assert.match(unreachable.reason, /ECONNREFUSED/);
    }
  });

  it("the self-check is fatal for invalid settings and sends no request", async () => {
    const { job, calls } = setup(() => json(page([])), {}, { settings: () => ({ ok: false, reason: "missing required environment variable(s): INGRESS_DATA_URL" }) });
    const result = await job.check(new AbortController().signal);
    assert.deepEqual(result, { ok: false, fatal: true, reason: "missing required environment variable(s): INGRESS_DATA_URL" });
    assert.equal(calls.length, 0);
  });

  it("the self-check treats a malformed answer as a transient problem, and its reason never holds the secret", async () => {
    const { job } = setup(() => json({ nonsense: true }));
    const result = await job.check(new AbortController().signal);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.fatal, false);
      assert.ok(!result.reason.includes(SECRET));
    }
  });

  it("the self-check loads the cursor first, so a corrupt file is reported at startup, once", async () => {
    const { store } = memoryCursor({ status: "corrupt", reason: "cursor is not a non-negative integer" });
    const { job, errors } = setup(() => json(page([])), {}, { cursor: store });
    await job.check(new AbortController().signal);
    await job.run(new AbortController().signal);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /cursor file unreadable \(cursor is not a non-negative integer\)/);
  });
});

describe("ingress-data job: storing reports in the database", () => {
  const mixed = () => [
    report(1, "world one", "world"),
    report(2, "sentiment one", "sentiment"),
    report(3, "grok one", "grok-sentiment"),
    report(4, "world two\r\nwith a second line", "world"),
  ];

  it("the sources are exactly world, sentiment and grok-sentiment", () => {
    assert.deepEqual([...REPORT_SOURCES], ["world", "sentiment", "grok-sentiment"]);
  });

  it("an empty answer stores, prints and alerts nothing (the cursor only learns the epoch, once)", async () => {
    const { run, store, logs, errors, notices, saves } = setup(() => json(page([], { head: 0, oldest: null })));
    await run();
    await run();
    assert.equal(store.count(), 0);
    assert.deepEqual([logs, errors, notices], [[], [], []]);
    assert.deepEqual(saves, [{ epoch: "epoch-1", cursor: 0 }]);
  });

  it("stores each report in its section with the whole body, and still prints every report", async () => {
    const reports = mixed();
    const { run, store, logs, errors } = setup(() => json(page(reports)));
    await run();

    assert.equal(store.count(), 4);
    assert.equal(store.count("world"), 2);
    assert.equal(store.count("sentiment"), 1);
    assert.equal(store.count("grok-sentiment"), 1);
    assert.deepEqual(store.latest({ source: "world" }).map((row) => [row.seq, row.body, row.epoch]), [
      [4, "world two\r\nwith a second line", "epoch-1"],
      [1, "world one", "epoch-1"],
    ]);
    assert.deepEqual(store.latest().map((row) => row.seq), [4, 3, 2, 1]);
    assert.deepEqual(logs.map((line) => JSON.parse(line)), reports);
    assert.deepEqual(errors, []);
  });

  it("stores the reports before the cursor moves, and prints them only once they are stored", async () => {
    const events: string[] = [];
    const real = createReportStore(openDatabase(":memory:"));
    const store: ReportStore = {
      ...real,
      insertMany: (epoch, reports) => {
        events.push(`store ${reports.length}`);
        return real.insertMany(epoch, reports);
      },
    };
    const cursor: CursorStore = {
      load: async () => ({ status: "missing" }),
      save: async (state) => void events.push(`cursor ${state.cursor}`),
    };
    const made = setup(() => json(page(mixed())), {}, { reports: store, cursor });
    const original = made.logs.push.bind(made.logs);
    made.logs.push = (...lines: string[]) => {
      events.push("print");
      return original(...lines);
    };
    await made.run();
    assert.deepEqual(events, ["store 4", "print", "print", "print", "print", "cursor 4"]);
  });

  it("a failed store alerts, prints nothing, leaves the cursor alone, and the next run stores everything", async () => {
    const real = createReportStore(openDatabase(":memory:"));
    let failing = true;
    const store: ReportStore = {
      ...real,
      insertMany: (epoch, reports) => {
        if (failing) throw Object.assign(new Error("secret internal detail"), { code: "ERR_SQLITE_ERROR", errstr: "database or disk is full" });
        return real.insertMany(epoch, reports);
      },
    };
    const { run, calls, errors, logs, saves } = setup(() => json(page(mixed())), {}, { reports: store });
    await run();
    assert.deepEqual(errors, ["ingress-data: could not store reports seq 1..4: ERR_SQLITE_ERROR (database or disk is full)"]);
    assert.deepEqual([logs, real.count()], [[], 0]);
    assert.ok(saves.every((state) => state.cursor === 0));

    failing = false;
    await run();
    assert.deepEqual(calls.map(after), ["0", "0"]);
    assert.equal(real.count(), 4);
    assert.equal(logs.length, 4);
    assert.equal(errors.length, 1);
    assert.equal(saves.at(-1)!.cursor, 4);
  });

  it("if nexus dies after storing but before saving the cursor, the restart fetches the same reports again and nothing is duplicated", async () => {
    const database = createReportStore(openDatabase(":memory:"));
    const first = setup(() => json(page(mixed())), {}, { reports: database, cursor: { load: async () => ({ status: "missing" }), save: async () => { throw new Error("killed before the cursor was saved"); } } });
    await first.run();
    assert.equal(database.count(), 4);

    const restarted = setup(() => json(page(mixed())), {}, { reports: database });
    await restarted.run();
    assert.equal(database.count(), 4);
    assert.deepEqual(restarted.errors, []);
    assert.equal(restarted.logs.length, 4);
  });

  it("an unknown source stores the reports before it, alerts at once, and stops there", async () => {
    const { run, calls, store, errors, saves, logs } = setup(() => json(page([report(1), report(2, "odd", "crypto"), report(3)], { head: 3 })));
    await run();
    assert.deepEqual(store.latest().map((row) => row.seq), [1]);
    assert.deepEqual(errors, ['ingress-data: report seq 2 has the unknown source "crypto"; nexus stops here until that source is added']);
    assert.deepEqual(saves, [{ epoch: "epoch-1", cursor: 1 }]);
    assert.equal(logs.length, 1);

    await run();
    assert.equal(after(calls[1]), "1");
    assert.equal(errors.length, 2);
    assert.equal(store.count(), 1);
  });

  it("a report that does not match its hash stores the ones before it, alerts at once, and stops there", async () => {
    const tampered = { ...report(2, "original text"), body: "tampered text" };
    const { run, store, errors, saves } = setup(() => json(page([report(1), tampered, report(3)], { head: 3 })));
    await run();
    assert.deepEqual(store.latest().map((row) => row.seq), [1]);
    assert.deepEqual(errors, ["ingress-data: report seq 2 does not match its hash; nexus stops here"]);
    assert.deepEqual(saves, [{ epoch: "epoch-1", cursor: 1 }]);
  });

  it("a bad first report stores nothing and does not move the cursor", async () => {
    const { run, store, errors, saves, logs } = setup(() => json(page([report(1, "x", "crypto")])));
    await run();
    assert.deepEqual([store.count(), logs], [0, []]);
    assert.ok(saves.every((state) => state.cursor === 0));
    assert.equal(errors.length, 1);
  });

  it("a hash that differs only in letter case is still wrong", async () => {
    const upper = { ...report(1), sha256: sha256Hex("report 1").toUpperCase() };
    const { run, store, errors } = setup(() => json(page([upper])));
    await run();
    assert.equal(store.count(), 0);
    assert.match(errors[0]!, /does not match its hash/);
  });

  it("a report already stored with different content alerts, keeps the stored copy, and moves on", async () => {
    const database = createReportStore(openDatabase(":memory:"));
    database.insertMany("epoch-1", [report(1, "the copy already stored")]);
    const { run, errors, saves } = setup(() => json(page([report(1, "a different report under the same number")])), {}, { reports: database });
    await run();
    assert.deepEqual(errors, ["ingress-data: report seq 1 is already stored with different content; the stored copy was kept"]);
    assert.equal(database.latest()[0]!.body, "the copy already stored");
    assert.deepEqual(saves, [{ epoch: "epoch-1", cursor: 1 }]);
  });

  it("after the log is reset, the new epoch's reports are stored next to the old ones", async () => {
    const { run, store, errors } = setup([
      () => json(page([report(1, "old one"), report(2, "old two")])),
      () => json(page([], { epoch: "epoch-2", head: 1, oldest: 1 })),
      () => json(page([report(1, "new one")], { epoch: "epoch-2" })),
    ]);
    await run();
    await run();
    await run();
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /was reset/);
    assert.deepEqual(store.latest().map((row) => [row.epoch, row.seq, row.body]), [
      ["epoch-2", 1, "new one"],
      ["epoch-1", 2, "old two"],
      ["epoch-1", 1, "old one"],
    ]);
  });

  it("stores every page of a run that follows hasMore", async () => {
    const { run, store, calls } = setup([
      () => json(page([report(1), report(2)], { hasMore: true, head: 3 })),
      () => json(page([report(3)], { head: 3, oldest: 1 })),
    ]);
    await run();
    assert.equal(calls.length, 2);
    assert.deepEqual(store.latest().map((row) => row.seq), [3, 2, 1]);
  });

  it("the startup self-check never stores anything", async () => {
    const { job, store, logs } = setup(() => json(page([report(1), report(2)])));
    await job.check(new AbortController().signal);
    assert.deepEqual([store.count(), logs], [0, []]);
  });

  it("keeps a full-size report whole", async () => {
    const big = "line of a long report\n".repeat(3_000).slice(0, 64 * 1024);
    assert.equal(Buffer.byteLength(big), 64 * 1024);
    const { run, store } = setup(() => json(page([report(1, big)])));
    await run();
    assert.equal(store.latest()[0]!.body, big);
  });
});

describe("ingress-data job: integrity checks", () => {
  it("detects a reset log (new epoch), logs it, and replays from the start", async () => {
    const { run, errors, calls, logs } = setup([
      () => json(page([report(1), report(2), report(3)])),
      () => json(page([], { epoch: "epoch-2", head: 2, oldest: 1 })),
      () => json(page([report(1), report(2)], { epoch: "epoch-2" })),
    ]);
    await run();
    await run();
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /was reset/);

    await run();
    assert.deepEqual(calls.map(after), ["0", "3", "0"]);
    assert.equal(logs.length, 5);
    assert.equal(errors.length, 1);
  });

  it("detects the cursor being ahead of head even with the same epoch", async () => {
    const { run, errors, calls } = setup([
      () => json(page([report(1), report(2), report(3)])),
      () => json(page([], { head: 1, oldest: 1 })),
      () => json(page([])),
    ]);
    await run();
    await run();
    assert.match(errors[0]!, /was reset/);
    await run();
    assert.equal(after(calls[2]), "0");
  });

  it("reports reports lost to pruning (a gap) and continues with what is available", async () => {
    const { run, errors, logs } = setup([
      () => json(page([report(1), report(2), report(3)])),
      () => json(page([report(10), report(11)], { head: 11 })),
    ]);
    await run();
    await run();
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /missed reports 4\.\.9/);
    assert.deepEqual(logs.slice(3).map((line) => JSON.parse(line).seq), [10, 11]);
  });

  it("a gap with nothing left stored is reported once and the cursor jumps to head", async () => {
    const { run, errors, calls } = setup([
      () => json(page([report(1), report(2), report(3)])),
      () => json(page([], { head: 20, oldest: null })),
      () => json(page([], { head: 20, oldest: null })),
    ]);
    await run();
    await run();
    await run();
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /missed reports 4\.\.20/);
    assert.deepEqual(calls.map(after), ["0", "3", "20"]);
  });

  it("logs the contiguous reports, then reports a hole and does not advance past it", async () => {
    const { run, errors, logs, calls } = setup([
      () => json(page([report(1), report(2), report(3)])),
      () => json(page([report(4), report(5), report(7)], { head: 7, oldest: 1 })),
      () => json(page([report(6), report(7)], { head: 7, oldest: 1 })),
    ]);
    await run();
    await run();
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /non-contiguous.*expected seq 6, got 7/);
    assert.deepEqual(logs.slice(3).map((line) => JSON.parse(line).seq), [4, 5]);

    await run();
    assert.equal(after(calls[2]), "5");
    assert.deepEqual(logs.slice(5).map((line) => JSON.parse(line).seq), [6, 7]);
  });

  it("rejects a first report that does not follow the cursor, and logs none of the batch", async () => {
    const { run, errors, logs, calls } = setup([
      () => json(page([report(1), report(2), report(3)])),
      () => json(page([report(5), report(6)], { head: 6, oldest: 1 })),
      () => json(page([])),
    ]);
    await run();
    await run();
    await run();
    assert.equal(logs.length, 3);
    assert.match(errors[0]!, /expected seq 4, got 5/);
    assert.equal(after(calls[2]), "3");
  });

  it("rejects duplicated and out-of-order seqs", async () => {
    for (const seqs of [[1, 1], [2, 1], [1, 3]]) {
      const { run, errors } = setup(() => json(page(seqs.map((seq) => report(seq)), { head: 3, oldest: 1 })));
      await run();
      assert.equal(errors.length, 1, `seqs ${seqs}`);
      assert.match(errors[0]!, /non-contiguous/);
    }
  });

  it("flags hasMore with no reports instead of looping", async () => {
    const { run, errors, calls } = setup(() => json(page([], { hasMore: true, head: 5, oldest: 1 })));
    await run();
    assert.equal(calls.length, 1);
    assert.match(errors[0]!, /hasMore without returning any reports/);
  });
});
