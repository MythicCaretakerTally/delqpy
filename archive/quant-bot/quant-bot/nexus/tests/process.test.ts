// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { fakeS3 } from "./fake-s3.ts";

const NEXUS_DIR = path.resolve(import.meta.dirname, "..");
const PREFIX = "[ QUANT-BOT NEXUS-ERROR ] : ";
const HOOK_SECRET = "HOOK-PATH-SECRET-VALUE";
const scratch = mkdtempSync(path.join(tmpdir(), "nexus-process-test-"));
const children: ChildProcess[] = [];

after(() => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await wait(25);
  }
}

interface Server {
  url: string;
  requests: string[];
  close(): Promise<void>;
}

async function startServer(respond: (request: IncomingMessage, response: ServerResponse) => void, pathName = ""): Promise<Server> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      requests.push(Buffer.concat(chunks).toString("utf8"));
      respond(request, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${pathName}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const okHook = (): Promise<Server> => startServer((_req, res) => res.end("ok"), `/services/${HOOK_SECRET}`);
const hangingHook = (): Promise<Server> => startServer(() => undefined, `/services/${HOOK_SECRET}`);
const emptyIngress = (): Promise<Server> =>
  startServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ epoch: "e", head: 0, oldest: null, hasMore: false, reports: [] }));
  }, "/v1/data");
const unauthorizedIngress = (): Promise<Server> =>
  startServer((_req, res) => {
    res.statusCode = 401;
    res.end();
  }, "/v1/data");

// Answers the startup self-check normally, then refuses every later request.
const flakyIngress = (): Promise<Server> => {
  let seen = 0;
  return startServer((_req, res) => {
    seen += 1;
    if (seen === 1) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ epoch: "e", head: 0, oldest: null, hasMore: false, reports: [] }));
      return;
    }
    res.statusCode = 401;
    res.end();
  }, "/v1/data");
};

const REPORTS = [1, 2].map((seq) => ({
  seq,
  source: "world",
  idempotencyKey: `world/2026-11-04T10-00-0${seq}`,
  reportTime: "2026-11-04T10:00:00Z",
  receivedAt: "2026-11-04T10:00:01Z",
  sha256: createHash("sha256").update(`child report ${seq}`, "utf8").digest("hex"),
  body: `child report ${seq}`,
}));

async function recordingIngress(): Promise<Server & { afters: string[] }> {
  const afters: string[] = [];
  const server = await startServer((request, response) => {
    const after = new URL(request.url ?? "", "http://x").searchParams.get("after") ?? "";
    afters.push(after);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ epoch: "e1", head: 2, oldest: 1, hasMore: false, reports: after === "0" ? REPORTS : [] }));
  }, "/v1/data");
  return Object.assign(server, { afters });
}

const texts = (hook: Server): string[] => hook.requests.map((body) => (JSON.parse(body) as { text: string }).text);

let counter = 0;
function envFile(values: Record<string, string>): string {
  const file = path.join(scratch, `env-${++counter}`);
  writeFileSync(file, Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n") + "\n");
  return file;
}

interface Running {
  child: ChildProcess;
  stdout(): string;
  stderr(): string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

// The child is started directly (never through a shell), so its PID is the node process itself.
function run(options: { env: Record<string, string>; evalSource?: string; stateDir?: string; dataDir?: string }): Running {
  const args = options.evalSource ? ["--input-type=module", "-e", options.evalSource] : ["src/index.ts"];
  const stateDir = options.stateDir ?? path.join(scratch, `state-${++counter}`);
  const child = spawn(process.execPath, args, {
    cwd: NEXUS_DIR,
    env: { PATH: process.env.PATH ?? "", NEXUS_STATE_DIR: stateDir, NEXUS_DATA_DIR: options.dataDir ?? path.join(scratch, `data-${++counter}`), ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    const guard = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("close", (code, signal) => {
      clearTimeout(guard);
      resolve({ code, signal });
    });
  });
  return { child, stdout: () => out, stderr: () => err, exited };
}

describe("startup failure", () => {
  it("an invalid configuration is sent to Slack, flushed, and exits 1", async () => {
    const hook = await okHook();
    try {
      const running = run({ env: { NEXUS_ENV_FILE: envFile({ SLACK_SERVER_MESSENGER_URL: hook.url }) } });
      const { code } = await running.exited;

      assert.equal(code, 1);
      assert.deepEqual(texts(hook), [
        `${PREFIX}startup: missing required environment variable(s): INGRESS_DATA_URL, INGRESS_READ_SECRET`,
      ]);
      assert.equal(running.stderr(), "");
      assert.ok(!running.stdout().includes(HOOK_SECRET), "the webhook URL leaked to stdout");
    } finally {
      await hook.close();
    }
  });
});

describe("crashes", () => {
  for (const [label, trigger, message] of [
    ["an uncaught exception", `throw new Error("test crash")`, "test crash"],
    ["an unhandled promise rejection", `Promise.reject(new Error("test rejection"))`, "test rejection"],
  ] as const) {
    it(`${label} is sent to Slack as fatal and exits 1`, async () => {
      const hook = await okHook();
      const ingress = await emptyIngress();
      try {
        const running = run({
          env: {
            NEXUS_ENV_FILE: envFile({
              SLACK_SERVER_MESSENGER_URL: hook.url,
              INGRESS_DATA_URL: `${ingress.url}`,
              INGRESS_READ_SECRET: "child-test-secret",
            }),
            INGRESS_DATA_URL: ingress.url,
            INGRESS_READ_SECRET: "child-test-secret",
          },
          evalSource: `import("./src/index.ts"); setTimeout(() => { ${trigger}; }, 500);`,
        });
        const { code } = await running.exited;

        assert.equal(code, 1);
        const fatal = texts(hook).filter((text) => text.includes("fatal:"));
        assert.equal(fatal.length, 1);
        assert.match(fatal[0]!, new RegExp(`^${PREFIX.replace(/[[\]]/g, "\\$&")}fatal: Error: ${message}`));
        assert.ok(!running.stdout().includes(HOOK_SECRET));
        assert.ok(!running.stdout().includes("child-test-secret"));
      } finally {
        await hook.close();
        await ingress.close();
      }
    });
  }
});

describe("signals", () => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`${signal} stops nexus gracefully with exit code 0`, async () => {
      const ingress = await emptyIngress();
      const hook = await okHook();
      try {
        const running = run({
          env: {
            NEXUS_ENV_FILE: envFile({ SLACK_SERVER_MESSENGER_URL: hook.url }),
            INGRESS_DATA_URL: ingress.url,
            INGRESS_READ_SECRET: "child-test-secret",
          },
        });
        await until(() => running.stdout().includes("started"), 10_000, "nexus to start");
        running.child.kill(signal);
        const { code } = await running.exited;

        assert.equal(code, 0);
        assert.match(running.stdout(), new RegExp(`${signal} received, stopping`));
        assert.match(running.stdout(), /\[nexus\] stopped/);
        assert.equal(running.stderr(), "");
      } finally {
        await ingress.close();
        await hook.close();
      }
    });
  }

  it("a second signal while stopping forces an immediate exit with code 1", async () => {
    const ingress = await flakyIngress();
    const hook = await hangingHook();
    try {
      const running = run({
        env: {
          NEXUS_ENV_FILE: envFile({ SLACK_SERVER_MESSENGER_URL: hook.url }),
          INGRESS_DATA_URL: ingress.url,
          INGRESS_READ_SECRET: "child-test-secret",
        },
      });
      await until(() => hook.requests.length >= 1, 15_000, "an alert to be pending on the hanging webhook");

      const started = Date.now();
      running.child.kill("SIGINT");
      await wait(300);
      running.child.kill("SIGINT");
      const { code } = await running.exited;

      assert.equal(code, 1);
      assert.ok(Date.now() - started < 4_000, "the forced exit took too long");
      assert.match(running.stdout(), /SIGINT received again, forcing exit/);
    } finally {
      await ingress.close();
      await hook.close();
    }
  });
});

describe("startup self-check", () => {
  it("a configuration mistake (401) is sent to Slack and nexus exits 1 before starting", async () => {
    const ingress = await unauthorizedIngress();
    const hook = await okHook();
    try {
      const running = run({
        env: {
          NEXUS_ENV_FILE: envFile({
            SLACK_SERVER_MESSENGER_URL: hook.url,
            INGRESS_DATA_URL: ingress.url,
            INGRESS_READ_SECRET: "child-test-secret",
          }),
        },
      });
      const { code } = await running.exited;

      assert.equal(code, 1);
      assert.deepEqual(texts(hook), [`${PREFIX}startup: ingress self-check failed: HTTP 401`]);
      assert.ok(!running.stdout().includes("started"));
      assert.equal(running.stderr(), "");
    } finally {
      await ingress.close();
      await hook.close();
    }
  });

  it("an unreachable ingress is reported once, and nexus keeps running and still stops cleanly", async () => {
    const gone = await emptyIngress();
    const deadUrl = gone.url;
    await gone.close();
    const hook = await okHook();
    try {
      const running = run({
        env: {
          NEXUS_ENV_FILE: envFile({
            SLACK_SERVER_MESSENGER_URL: hook.url,
            INGRESS_DATA_URL: deadUrl,
            INGRESS_READ_SECRET: "child-test-secret",
          }),
        },
      });
      await until(() => texts(hook).some((text) => text.includes("self-check failed")), 15_000, "the self-check alert");
      assert.ok(running.child.exitCode === null, "nexus exited instead of carrying on");
      assert.match(texts(hook)[0]!, new RegExp(`^${PREFIX.replace(/[[\]]/g, "\\$&")}startup: ingress self-check failed, nexus keeps running and will retry: .*ECONNREFUSED`));

      running.child.kill("SIGINT");
      const { code } = await running.exited;
      assert.equal(code, 0);
      assert.match(running.stdout(), /started/);
    } finally {
      await hook.close();
    }
  });
});

describe("the saved cursor", () => {
  it("is written after the reports are logged, and a restart resumes from it instead of replaying", async () => {
    const ingress = await recordingIngress();
    const hook = await okHook();
    const stateDir = path.join(scratch, "state-persist");
    const cursorFile = path.join(stateDir, "ingress-cursor.json");
    const env = {
      NEXUS_ENV_FILE: envFile({
        SLACK_SERVER_MESSENGER_URL: hook.url,
        INGRESS_DATA_URL: ingress.url,
        INGRESS_READ_SECRET: "child-test-secret",
      }),
    };
    try {
      const first = run({ env, stateDir });
      await until(() => (first.stdout().match(/"seq":/g) ?? []).length >= 2, 15_000, "two reports to be logged");
      await until(() => existsSync(cursorFile), 5_000, "the cursor file");
      first.child.kill("SIGINT");
      assert.equal((await first.exited).code, 0);
      assert.deepEqual(ingress.afters.slice(0, 2), ["9007199254740991", "0"]);

      const saved = JSON.parse(readFileSync(cursorFile, "utf8")) as { epoch: string; cursor: number };
      assert.equal(saved.epoch, "e1");
      assert.equal(saved.cursor, 2);

      ingress.afters.length = 0;
      const second = run({ env, stateDir });
      await until(() => ingress.afters.length >= 2, 15_000, "the second start to ask ingress for data");
      second.child.kill("SIGINT");
      assert.equal((await second.exited).code, 0);

      assert.deepEqual(ingress.afters.slice(0, 2), ["9007199254740991", "2"]);
      assert.equal((second.stdout().match(/"seq":/g) ?? []).length, 0, "the restart replayed reports");
      assert.deepEqual(texts(hook), []);
    } finally {
      await ingress.close();
      await hook.close();
    }
  });

  it("a corrupt cursor file is reported once at startup and the job asks ingress for nothing more", async () => {
    const ingress = await emptyIngress();
    const hook = await okHook();
    const stateDir = path.join(scratch, "state-corrupt");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, "ingress-cursor.json"), "garbage that is not json");
    try {
      const running = run({
        env: {
          NEXUS_ENV_FILE: envFile({
            SLACK_SERVER_MESSENGER_URL: hook.url,
            INGRESS_DATA_URL: ingress.url,
            INGRESS_READ_SECRET: "child-test-secret",
          }),
        },
        stateDir,
      });
      await until(() => texts(hook).length >= 1, 15_000, "the corrupt-cursor alert");
      await wait(1_500);

      assert.deepEqual(texts(hook), [
        `${PREFIX}ingress-data: cursor file unreadable (not valid JSON); refusing to run until it is fixed or deleted`,
      ]);
      assert.equal(ingress.requests.length, 1, "only the startup self-check may reach ingress");
      assert.ok(!running.stdout().includes("garbage"));

      running.child.kill("SIGINT");
      assert.equal((await running.exited).code, 0);
    } finally {
      await ingress.close();
      await hook.close();
    }
  });
});

describe("the database", () => {
  const rows = (dataDir: string) => {
    const db = new DatabaseSync(path.join(dataDir, "nexus.db"), { readOnly: true });
    try {
      return (db.prepare("SELECT epoch, seq, source, body FROM reports ORDER BY seq").all() as { epoch: string; seq: number; source: string; body: string }[]).map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  };

  it("stores the full reports, and a restart that fetches them again adds no duplicates", async () => {
    const ingress = await recordingIngress();
    const hook = await okHook();
    const dataDir = path.join(scratch, "data-store");
    const env = {
      NEXUS_ENV_FILE: envFile({
        SLACK_SERVER_MESSENGER_URL: hook.url,
        INGRESS_DATA_URL: ingress.url,
        INGRESS_READ_SECRET: "child-test-secret",
      }),
    };
    try {
      const first = run({ env, dataDir });
      await until(() => (first.stdout().match(/"seq":/g) ?? []).length >= 2, 15_000, "two reports to be printed");
      first.child.kill("SIGINT");
      assert.equal((await first.exited).code, 0);
      assert.ok(!existsSync(path.join(dataDir, "nexus.db-wal")), "a clean stop closes the database, which removes the write-ahead log");
      assert.deepEqual(rows(dataDir), [
        { epoch: "e1", seq: 1, source: "world", body: "child report 1" },
        { epoch: "e1", seq: 2, source: "world", body: "child report 2" },
      ]);

      const second = run({ env, dataDir });
      await until(() => (second.stdout().match(/"seq":/g) ?? []).length >= 2, 15_000, "the replayed reports to be printed");
      second.child.kill("SIGINT");
      assert.equal((await second.exited).code, 0);
      assert.equal(rows(dataDir).length, 2);
      assert.deepEqual(texts(hook), []);
    } finally {
      await ingress.close();
      await hook.close();
    }
  });

  it("an unusable data folder is sent to Slack and nexus exits 1 before starting", async () => {
    const ingress = await emptyIngress();
    const hook = await okHook();
    try {
      const running = run({
        env: {
          NEXUS_ENV_FILE: envFile({ SLACK_SERVER_MESSENGER_URL: hook.url, INGRESS_DATA_URL: ingress.url, INGRESS_READ_SECRET: "child-test-secret" }),
        },
        dataDir: "/dev/null/data",
      });
      assert.equal((await running.exited).code, 1);
      assert.equal(texts(hook).length, 1);
      assert.match(texts(hook)[0]!, new RegExp(`^${PREFIX.replace(/[[\]]/g, "\\$&")}startup: could not open the database: .*ENOTDIR`));
      assert.ok(!running.stdout().includes("started"));
    } finally {
      await ingress.close();
      await hook.close();
    }
  });

  it("a database that fails its check stops nexus (exit 1) and is left untouched", async () => {
    const ingress = await emptyIngress();
    const hook = await okHook();
    const dataDir = path.join(scratch, "data-corrupt");
    mkdirSync(dataDir, { recursive: true });
    const garbage = "this is not a sqlite database ".repeat(300);
    writeFileSync(path.join(dataDir, "nexus.db"), garbage);
    try {
      const running = run({
        env: {
          NEXUS_ENV_FILE: envFile({ SLACK_SERVER_MESSENGER_URL: hook.url, INGRESS_DATA_URL: ingress.url, INGRESS_READ_SECRET: "child-test-secret" }),
        },
        dataDir,
      });
      assert.equal((await running.exited).code, 1);
      assert.match(texts(hook)[0]!, /startup: could not open the database: /);
      assert.equal(readFileSync(path.join(dataDir, "nexus.db"), "utf8"), garbage);
      assert.ok(!running.stdout().includes("started"));
    } finally {
      await ingress.close();
      await hook.close();
    }
  });
});

describe("the database backup", () => {
  it("does not start when the data folder is overridden, even with every R2 setting present", async () => {
    const ingress = await recordingIngress();
    const hook = await okHook();
    const s3 = await fakeS3();
    try {
      const running = run({
        env: {
          NEXUS_ENV_FILE: envFile({
            SLACK_SERVER_MESSENGER_URL: hook.url,
            INGRESS_DATA_URL: ingress.url,
            INGRESS_READ_SECRET: "child-test-secret",
            CLOUDFLARE_R2_ENDPOINT: s3.origin,
            CLOUDFLARE_R2_NAME: "quant-bot",
            CLOUDFLARE_R2_ACCESS_KEY: "child-access",
            CLOUDFLARE_R2_SECRET_ACCESS_KEY: "child-secret",
          }),
        },
      });
      await until(() => (running.stdout().match(/"seq":/g) ?? []).length >= 2, 15_000, "two reports to be printed");
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      running.child.kill("SIGINT");
      assert.equal((await running.exited).code, 0);
      assert.equal(s3.requests.length, 0);
      assert.ok(!running.stdout().includes("db-backup"));
      assert.deepEqual(texts(hook), []);
    } finally {
      await s3.close();
      await ingress.close();
      await hook.close();
    }
  });
});
