// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { R2_ENV } from "../src/config.ts";
import { authorization, loadR2Settings, signPut, uploadToR2, type R2Settings, type UploadFile } from "../src/storage/r2.ts";
import { fakeS3, type FakeS3, type Reply } from "./fake-s3.ts";

const root = mkdtempSync(path.join(tmpdir(), "nexus-r2-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const SECRET = "test-secret-value-1234567890";
const ACCESS = "test-access-key-id";
const hash = (algorithm: string, data: string | Buffer): string => createHash(algorithm).update(data).digest("hex");

const values: Record<string, string> = {
  [R2_ENV.endpoint]: "https://abc123.r2.cloudflarestorage.com",
  [R2_ENV.bucket]: "quant-bot",
  [R2_ENV.accessKey]: ACCESS,
  [R2_ENV.secretKey]: SECRET,
};
const read = (overrides: Record<string, string | undefined> = {}) => (name: string) => (name in overrides ? overrides[name] : values[name]);

describe("R2 settings", () => {
  it("accepts the four values and keeps only the origin of the endpoint", () => {
    const result = loadR2Settings(read({ [R2_ENV.endpoint]: "https://abc123.r2.cloudflarestorage.com/some/path?x=1" }));
    assert.deepEqual(result, {
      ok: true,
      settings: { origin: "https://abc123.r2.cloudflarestorage.com", bucket: "quant-bot", accessKey: ACCESS, secretKey: SECRET },
    });
  });

  it("names every missing setting, never a value", () => {
    const result = loadR2Settings(read({ [R2_ENV.endpoint]: undefined, [R2_ENV.secretKey]: undefined }));
    assert.deepEqual(result, { ok: false, reason: "missing required environment variable(s): CLOUDFLARE_R2_ENDPOINT, CLOUDFLARE_R2_SECRET_ACCESS_KEY" });
    const none = loadR2Settings(() => undefined);
    assert.ok(!none.ok && none.reason.includes("CLOUDFLARE_R2_NAME") && none.reason.includes("CLOUDFLARE_R2_ACCESS_KEY"));
  });

  it("rejects a bad endpoint: not a URL, credentials in it, or http away from localhost", () => {
    const reasons = [
      loadR2Settings(read({ [R2_ENV.endpoint]: "not a url" })),
      loadR2Settings(read({ [R2_ENV.endpoint]: "https://user:pass@abc123.r2.cloudflarestorage.com" })),
      loadR2Settings(read({ [R2_ENV.endpoint]: "http://abc123.r2.cloudflarestorage.com" })),
      loadR2Settings(read({ [R2_ENV.endpoint]: "ftp://abc123.r2.cloudflarestorage.com" })),
    ];
    assert.deepEqual(
      reasons.map((result) => !result.ok && result.reason),
      [
        "CLOUDFLARE_R2_ENDPOINT is not a valid URL",
        "CLOUDFLARE_R2_ENDPOINT must not contain credentials",
        "CLOUDFLARE_R2_ENDPOINT must use https (http is only allowed for localhost)",
        "CLOUDFLARE_R2_ENDPOINT must use https (http is only allowed for localhost)",
      ],
    );
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      assert.equal(loadR2Settings(read({ [R2_ENV.endpoint]: `http://${host}:9000` })).ok, true, host);
    }
  });

  it("rejects bucket names that are not bucket names", () => {
    for (const bucket of ["Quant-Bot", "quant/bot", "ab", "-quant", "quant-", "quant bot", "../x", "a".repeat(64)]) {
      const result = loadR2Settings(read({ [R2_ENV.bucket]: bucket }));
      assert.deepEqual(result, { ok: false, reason: "CLOUDFLARE_R2_NAME is not a valid bucket name" }, bucket);
    }
  });

  it("no reason ever contains a secret value", () => {
    const attempts = [
      read({ [R2_ENV.endpoint]: `https://${ACCESS}:${SECRET}@abc123.r2.cloudflarestorage.com` }),
      read({ [R2_ENV.bucket]: SECRET.toUpperCase() }),
      read({ [R2_ENV.endpoint]: undefined }),
    ];
    for (const attempt of attempts) {
      const result = loadR2Settings(attempt);
      assert.ok(!result.ok);
      assert.ok(!result.reason.toLowerCase().includes(SECRET) && !result.reason.includes(ACCESS));
    }
  });
});

describe("request signing (AWS Signature Version 4)", () => {
  const signatureOf = (header: string): string => header.match(/Signature=([0-9a-f]{64})$/)![1]!;

  it("matches the published AWS test-suite example (get-vanilla)", () => {
    const header = authorization({
      method: "GET",
      path: "/",
      headers: { host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z" },
      payloadSha256: hash("sha256", ""),
      region: "us-east-1",
      service: "service",
      accessKey: "AKIDEXAMPLE",
      secretKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      amzDate: "20150830T123600Z",
    });
    assert.equal(header, "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });

  it("matches the S3 documentation example for a PUT (including the encoded $ in the path)", () => {
    const body = "Welcome to Amazon S3.";
    const header = authorization({
      method: "PUT",
      path: "/test$file.text",
      headers: {
        date: "Fri, 24 May 2013 00:00:00 GMT",
        host: "examplebucket.s3.amazonaws.com",
        "x-amz-content-sha256": hash("sha256", body),
        "x-amz-date": "20130524T000000Z",
        "x-amz-storage-class": "REDUCED_REDUNDANCY",
      },
      payloadSha256: hash("sha256", body),
      region: "us-east-1",
      service: "s3",
      accessKey: "AKIAIOSFODNN7EXAMPLE",
      secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      amzDate: "20130524T000000Z",
    });
    assert.equal(signatureOf(header), "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
  });

  it("matches the S3 documentation example for a GET with a Range header", () => {
    const header = authorization({
      method: "GET",
      path: "/test.txt",
      headers: {
        host: "examplebucket.s3.amazonaws.com",
        range: "bytes=0-9",
        "x-amz-content-sha256": hash("sha256", ""),
        "x-amz-date": "20130524T000000Z",
      },
      payloadSha256: hash("sha256", ""),
      region: "us-east-1",
      service: "s3",
      accessKey: "AKIAIOSFODNN7EXAMPLE",
      secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      amzDate: "20130524T000000Z",
    });
    assert.equal(signatureOf(header), "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  it("signs the PUT for R2: region auto, service s3, the bucket in the path, three signed headers", () => {
    const settings: R2Settings = { origin: "https://abc123.r2.cloudflarestorage.com", bucket: "quant-bot", accessKey: ACCESS, secretKey: SECRET };
    const { url, headers } = signPut(settings, "nexus-db/2026-11-04/nexus-2026-11-04T21-00-00.db.gz", "ab".repeat(32), new Date("2026-11-04T21:00:00.123Z"));
    assert.equal(url, "https://abc123.r2.cloudflarestorage.com/quant-bot/nexus-db/2026-11-04/nexus-2026-11-04T21-00-00.db.gz");
    assert.equal(headers["x-amz-date"], "20261104T210000Z");
    assert.equal(headers["x-amz-content-sha256"], "ab".repeat(32));
    assert.match(headers.authorization!, new RegExp(`^AWS4-HMAC-SHA256 Credential=${ACCESS}/20261104/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$`));
    assert.ok(!headers.authorization!.includes(SECRET));
  });

  it("encodes awkward characters in a key, one path segment at a time", () => {
    const settings: R2Settings = { origin: "https://x.example", bucket: "quant-bot", accessKey: ACCESS, secretKey: SECRET };
    const { url } = signPut(settings, "a b/c(d)!/é.gz", "00".repeat(32), new Date(0));
    assert.equal(url, "https://x.example/quant-bot/a%20b/c%28d%29%21/%C3%A9.gz");
  });
});

describe("uploading to R2", () => {
  const servers: FakeS3[] = [];
  after(async () => {
    for (const server of servers) await server.close();
  });

  let counter = 0;
  function makeFile(content: Buffer | string = "the gzipped snapshot stands in as bytes") {
    const body = Buffer.from(content);
    const file = path.join(root, `file-${++counter}.gz`);
    writeFileSync(file, body);
    const upload: UploadFile = { path: file, size: body.length, sha256: hash("sha256", body), md5: hash("md5", body) };
    return { body, upload };
  }
  async function serve(replies: Reply[] = []) {
    const server = await fakeS3(replies);
    servers.push(server);
    const settings: R2Settings = { origin: server.origin, bucket: "quant-bot", accessKey: ACCESS, secretKey: SECRET };
    return { server, settings };
  }
  const fast = { retryWaitsMs: [5, 5, 5, 5], requestTimeoutMs: 5_000 };
  const KEY = "nexus-db/2026-11-04/nexus-2026-11-04T21-00-00.db.gz";

  it("sends the file as one signed PUT and counts it uploaded once R2 confirms the ETag", async () => {
    const { server, settings } = await serve();
    const { body, upload } = makeFile();
    const result = await uploadToR2({ settings, key: KEY, file: upload, ...fast });
    assert.deepEqual(result, { ok: true });

    assert.equal(server.requests.length, 1);
    const request = server.requests[0]!;
    assert.equal(request.method, "PUT");
    assert.equal(request.url, `/quant-bot/${KEY}`);
    assert.deepEqual(request.body, body);
    assert.equal(request.headers["content-length"], String(body.length));
    assert.equal(request.headers["transfer-encoding"], undefined);
    assert.equal(request.headers["content-type"], "application/gzip");
    assert.equal(request.headers["x-amz-content-sha256"], hash("sha256", body));
    assert.deepEqual(server.stored.get(request.url), body);
  });

  it("signs exactly what it sends: recomputing the signature from the received request gives the same one", async () => {
    const { server, settings } = await serve();
    const { upload } = makeFile();
    await uploadToR2({ settings, key: KEY, file: upload, ...fast });
    const request = server.requests[0]!;
    const sent = String(request.headers.authorization);
    const amzDate = String(request.headers["x-amz-date"]);
    assert.match(amzDate, /^\d{8}T\d{6}Z$/);
    assert.ok(Math.abs(Date.parse(`${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`) - Date.now()) < 60_000);
    const again = authorization({
      method: request.method,
      path: request.url,
      headers: { host: String(request.headers.host), "x-amz-content-sha256": String(request.headers["x-amz-content-sha256"]), "x-amz-date": amzDate },
      payloadSha256: hash("sha256", request.body),
      region: "auto",
      service: "s3",
      accessKey: ACCESS,
      secretKey: SECRET,
      amzDate,
    });
    assert.equal(sent, again);
  });

  it("uploads a large file by streaming it, byte for byte", async () => {
    const { server, settings } = await serve();
    const big = Buffer.alloc(24 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 4) big.writeUInt32LE((i * 2654435761) >>> 0, i);
    const { upload } = makeFile(big);
    assert.deepEqual(await uploadToR2({ settings, key: KEY, file: upload, ...fast }), { ok: true });
    assert.equal(hash("sha256", server.requests[0]!.body), upload.sha256);
    assert.equal(server.requests[0]!.headers["content-length"], String(big.length));
  });

  it("retries a failure and succeeds on a later attempt", async () => {
    const { server, settings } = await serve([{ status: 500, body: "boom" }, { status: 503 }]);
    const { upload } = makeFile();
    assert.deepEqual(await uploadToR2({ settings, key: KEY, file: upload, ...fast }), { ok: true });
    assert.equal(server.requests.length, 3);
  });

  it("gives up after 5 attempts and reports the last reason", async () => {
    const { server, settings } = await serve(Array.from({ length: 5 }, () => ({ status: 500, body: "storage unavailable" })));
    const { upload } = makeFile();
    const result = await uploadToR2({ settings, key: KEY, file: upload, ...fast });
    assert.deepEqual(result, { ok: false, error: "HTTP 500: storage unavailable (after 5 attempts)" });
    assert.equal(server.requests.length, 5);
  });

  it("waits between attempts as configured", async () => {
    const { settings } = await serve([{ status: 500 }, { status: 500 }]);
    const { upload } = makeFile();
    const started = Date.now();
    await uploadToR2({ settings, key: KEY, file: upload, retryWaitsMs: [80, 120], requestTimeoutMs: 5_000 });
    assert.ok(Date.now() - started >= 190);
  });

  it("an answer of success with the wrong ETag is a failure, not an upload", async () => {
    const { server, settings } = await serve(Array.from({ length: 5 }, () => ({ etag: "0".repeat(32) })));
    const { upload } = makeFile();
    const result = await uploadToR2({ settings, key: KEY, file: upload, ...fast });
    assert.ok(!result.ok);
    assert.match(result.error, /^R2 answered 200 but its ETag \(0{32}\) does not match the file's MD5 \([0-9a-f]{32}\) \(after 5 attempts\)$/);
    assert.equal(server.requests.length, 5);
  });

  it("a missing ETag is a failure too", async () => {
    const { settings } = await serve(Array.from({ length: 2 }, () => ({ etag: "" })));
    const { upload } = makeFile();
    const result = await uploadToR2({ settings, key: KEY, file: upload, retryWaitsMs: [1], requestTimeoutMs: 5_000 });
    assert.ok(!result.ok && /ETag \(\) does not match/.test(result.error));
  });

  it("never reports the credentials, even when the server echoes them back", async () => {
    const echo = `The Access Key Id ${ACCESS} is wrong; secret ${SECRET} was used`;
    const { settings } = await serve(Array.from({ length: 5 }, () => ({ status: 403, body: echo })));
    const { upload } = makeFile();
    const result = await uploadToR2({ settings, key: KEY, file: upload, ...fast });
    assert.ok(!result.ok);
    assert.ok(!result.error.includes(SECRET) && !result.error.includes(ACCESS));
    assert.match(result.error, /HTTP 403: The Access Key Id \[redacted\] is wrong; secret \[redacted\] was used/);
  });

  it("a request that takes too long is stopped and counted as a failed attempt", async () => {
    const { server, settings } = await serve([{ delayMs: 1_500 }, {}]);
    const { upload } = makeFile();
    const started = Date.now();
    const result = await uploadToR2({ settings, key: KEY, file: upload, retryWaitsMs: [5], requestTimeoutMs: 200 });
    assert.deepEqual(result, { ok: true });
    assert.equal(server.requests.length, 2);
    assert.ok(Date.now() - started < 1_400);
  });

  it("a server that cannot be reached is a failure with a printable reason", async () => {
    const { server, settings } = await serve();
    await server.close();
    const { upload } = makeFile();
    const result = await uploadToR2({ settings, key: KEY, file: upload, retryWaitsMs: [1, 1], requestTimeoutMs: 2_000 });
    assert.ok(!result.ok);
    assert.match(result.error, /\(after 3 attempts\)$/);
    assert.ok(!result.error.includes(SECRET) && !result.error.includes(ACCESS));
  });

  it("a shutdown stops further retries at once", async () => {
    const { server, settings } = await serve(Array.from({ length: 5 }, () => ({ status: 500, body: "down" })));
    const { upload } = makeFile();
    const controller = new AbortController();
    const pending = uploadToR2({ settings, key: KEY, file: upload, signal: controller.signal, retryWaitsMs: [60_000, 60_000], requestTimeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const started = Date.now();
    controller.abort();
    const result = await pending;
    assert.ok(Date.now() - started < 1_000);
    assert.deepEqual(result, { ok: false, error: "HTTP 500: down (retries stopped by shutdown after 1 attempt)" });
    assert.equal(server.requests.length, 1);
  });

  it("a shutdown during a request stops it", async () => {
    const { settings } = await serve([{ delayMs: 5_000 }]);
    const { upload } = makeFile();
    const controller = new AbortController();
    const pending = uploadToR2({ settings, key: KEY, file: upload, signal: controller.signal, retryWaitsMs: [60_000], requestTimeoutMs: 30_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    const started = Date.now();
    const result = await pending;
    assert.ok(Date.now() - started < 1_000);
    assert.ok(!result.ok);
  });

  it("a file that is not there is a failure, not a crash", async () => {
    const { settings } = await serve();
    const { upload } = makeFile();
    const result = await uploadToR2({ settings, key: KEY, file: { ...upload, path: path.join(root, "missing.gz") }, retryWaitsMs: [1], requestTimeoutMs: 2_000 });
    assert.ok(!result.ok);
  });
});
