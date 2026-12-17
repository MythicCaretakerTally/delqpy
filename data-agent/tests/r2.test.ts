import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { uploadToR2 } from "../src/storage/r2.ts";

interface Seen {
  method: string;
  path: string;
  authorization: string;
  hash: string;
  body: string;
  bytes: Buffer;
  contentType: string;
}

const seen: Seen[] = [];
let replies: { status: number; etag?: "md5" | string }[] = [];
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const bytes = Buffer.concat(chunks);
    const body = bytes.toString("utf8");
    seen.push({ method: req.method ?? "", path: req.url ?? "", authorization: String(req.headers.authorization), hash: String(req.headers["x-amz-content-sha256"]), body, bytes, contentType: String(req.headers["content-type"]) });
    const reply = replies.shift() ?? { status: 200, etag: "md5" };
    const etag = reply.etag === "md5" ? createHash("md5").update(bytes).digest("hex") : reply.etag;
    res.writeHead(reply.status, etag ? { etag: `"${etag}"` } : {});
    res.end(reply.status === 200 ? "" : "<Error>nope</Error>");
  });
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.CLOUDFLARE_R2_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ignored-path`;
  process.env.CLOUDFLARE_R2_NAME = "test-bucket";
  process.env.CLOUDFLARE_R2_ACCESS_KEY = "AKIATESTACCESSKEY";
  process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = "super-secret-value";
});
after(() => server.close());

const fast = { retryWaitsMs: [5, 5, 5, 5] };
const reset = (next: typeof replies = []) => {
  seen.length = 0;
  replies = next;
};

test("a good upload is a signed PUT to bucket/key, confirmed by an ETag equal to the MD5", async () => {
  reset();
  const result = await uploadToR2("session_exports/stock_market_sentiment_researcher/2026-11-05/14-00-00.json", '{"a":"é"}', undefined, fast);
  assert.deepEqual(result, { ok: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.method, "PUT");
  assert.equal(seen[0]!.path, "/test-bucket/session_exports/stock_market_sentiment_researcher/2026-11-05/14-00-00.json");
  assert.match(seen[0]!.authorization, /^AWS4-HMAC-SHA256 Credential=AKIATESTACCESSKEY\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.equal(seen[0]!.hash, createHash("sha256").update('{"a":"é"}').digest("hex"));
  assert.equal(seen[0]!.body, '{"a":"é"}');
});

test("a 500 is retried, then succeeds", async () => {
  reset([{ status: 500 }, { status: 200, etag: "md5" }]);
  assert.deepEqual(await uploadToR2("k", "text", undefined, fast), { ok: true });
  assert.equal(seen.length, 2);
});

test("an answer whose ETag is not the MD5 does not count as uploaded", async () => {
  reset(Array.from({ length: 5 }, () => ({ status: 200, etag: "0".repeat(32) })));
  const result = await uploadToR2("k", "text", undefined, fast);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.error, /does not match the upload's MD5/);
  assert.match(result.error, /after 5 attempts/);
  assert.equal(seen.length, 5);
});

test("a server that never answers times out, and the error never contains the credentials", async () => {
  const hang = createServer(() => undefined);
  await new Promise<void>((resolve) => hang.listen(0, "127.0.0.1", resolve));
  const original = process.env.CLOUDFLARE_R2_ENDPOINT;
  process.env.CLOUDFLARE_R2_ENDPOINT = `http://127.0.0.1:${(hang.address() as AddressInfo).port}`;
  const result = await uploadToR2("k", "text", undefined, { retryWaitsMs: [5], timeoutMs: 150 });
  process.env.CLOUDFLARE_R2_ENDPOINT = original;
  hang.closeAllConnections();
  hang.close();
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.error, /TimeoutError/);
  assert.doesNotMatch(result.error, /super-secret-value|AKIATESTACCESSKEY/);
});

test("missing settings are reported by name, never by value", async () => {
  const saved = process.env.CLOUDFLARE_R2_NAME;
  delete process.env.CLOUDFLARE_R2_NAME;
  const result = await uploadToR2("k", "text", undefined, fast);
  process.env.CLOUDFLARE_R2_NAME = saved;
  assert.deepEqual(result, { ok: false, error: "missing in .env: CLOUDFLARE_R2_NAME" });
});

test("a shutdown between attempts stops the retries", async () => {
  reset(Array.from({ length: 5 }, () => ({ status: 500 })));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const result = await uploadToR2("k", "text", controller.signal, { retryWaitsMs: [5_000, 5_000] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.error, /retries stopped by shutdown after 1 attempt/);
  assert.equal(seen.length, 1);
});

test("a shutdown cuts an upload that is in flight, without waiting for the timeout", async () => {
  const hang = createServer(() => undefined);
  await new Promise<void>((resolve) => hang.listen(0, "127.0.0.1", resolve));
  const original = process.env.CLOUDFLARE_R2_ENDPOINT;
  process.env.CLOUDFLARE_R2_ENDPOINT = `http://127.0.0.1:${(hang.address() as AddressInfo).port}`;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const started = Date.now();
  const result = await uploadToR2("k", "text", controller.signal, { retryWaitsMs: [5_000], timeoutMs: 30_000 });
  process.env.CLOUDFLARE_R2_ENDPOINT = original;
  hang.closeAllConnections();
  hang.close();
  assert.equal(result.ok, false);
  assert.ok(Date.now() - started < 2_000, "the abort did not cut the upload");
});

test("an upload that is asked to start during shutdown does not start", async () => {
  reset();
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await uploadToR2("k", "text", controller.signal, fast), { ok: false, error: "stopped by shutdown before the upload started" });
  assert.equal(seen.length, 0);
});

test("a Buffer is uploaded byte for byte, signed and confirmed over its own bytes, with the content type asked for", async () => {
  reset();
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i).concat([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe]));
  assert.deepEqual(await uploadToR2("database/data-agent-db/2026-11-06/00-00-03.sqlite.gz", bytes, undefined, { ...fast, contentType: "application/gzip" }), { ok: true });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.bytes, bytes);
  assert.equal(seen[0]!.hash, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(seen[0]!.contentType, "application/gzip");
  assert.equal(seen[0]!.path, "/test-bucket/database/data-agent-db/2026-11-06/00-00-03.sqlite.gz");
});

test("text is still sent as UTF-8 plain text unless another content type is asked for", async () => {
  reset();
  assert.deepEqual(await uploadToR2("k", "é", undefined, fast), { ok: true });
  assert.equal(seen[0]!.contentType, "text/plain; charset=utf-8");
  assert.deepEqual(seen[0]!.bytes, Buffer.from("é", "utf8"));
});

test("a Buffer whose ETag does not match is a failure too", async () => {
  reset(Array.from({ length: 5 }, () => ({ status: 200, etag: "0".repeat(32) })));
  const result = await uploadToR2("k", Buffer.from([1, 2, 3]), undefined, fast);
  assert.equal(result.ok, false);
  assert.equal(seen.length, 5);
});
