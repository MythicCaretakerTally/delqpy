// free signals: https://194-242-56-10.sslip.io/m/gh
import { createHash, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { LOCAL_HOSTS, R2_ENV, R2_REQUEST_TIMEOUT_MS, R2_RETRY_WAITS_MS } from "../config.ts";
import { sleep } from "../scheduling/sleep.ts";

export interface R2Settings {
  origin: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
}

export type R2SettingsResult = { ok: true; settings: R2Settings } | { ok: false; reason: string };

export interface UploadFile {
  path: string;
  size: number;
  sha256: string;
  md5: string;
}

export type UploadResult = { ok: true } | { ok: false; error: string };

export interface UploadOptions {
  settings: R2Settings;
  key: string;
  file: UploadFile;
  signal?: AbortSignal;
  retryWaitsMs?: readonly number[];
  requestTimeoutMs?: number;
  now?: () => Date;
}

const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

// The reason is safe to print and send: it names the settings, never their values.
export function loadR2Settings(read: (name: string) => string | undefined): R2SettingsResult {
  const missing = Object.values(R2_ENV).filter((name) => !read(name));
  if (missing.length > 0) return { ok: false, reason: `missing required environment variable(s): ${missing.join(", ")}` };

  let parsed: URL;
  try {
    parsed = new URL(read(R2_ENV.endpoint)!);
  } catch {
    return { ok: false, reason: `${R2_ENV.endpoint} is not a valid URL` };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: `${R2_ENV.endpoint} must not contain credentials` };
  }
  const secure = parsed.protocol === "https:";
  const localHttp = parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname);
  if (!secure && !localHttp) {
    return { ok: false, reason: `${R2_ENV.endpoint} must use https (http is only allowed for localhost)` };
  }
  const bucket = read(R2_ENV.bucket)!;
  if (!BUCKET_NAME.test(bucket)) return { ok: false, reason: `${R2_ENV.bucket} is not a valid bucket name` };

  return {
    ok: true,
    settings: { origin: parsed.origin, bucket, accessKey: read(R2_ENV.accessKey)!, secretKey: read(R2_ENV.secretKey)! },
  };
}

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest();
const encode = (value: string): string =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = (path: string): string => path.split("/").map(encode).join("/");

export interface SignInput {
  method: string;
  path: string;
  headers: Record<string, string>;
  payloadSha256: string;
  region: string;
  service: string;
  accessKey: string;
  secretKey: string;
  amzDate: string;
}

// AWS Signature Version 4, for a request without a query string. The path is given unencoded.
export function authorization(input: SignInput): string {
  const dateStamp = input.amzDate.slice(0, 8);
  const names = Object.keys(input.headers).map((name) => name.toLowerCase()).sort();
  const byName = new Map(Object.entries(input.headers).map(([name, value]) => [name.toLowerCase(), value.trim()]));
  const canonicalHeaders = names.map((name) => `${name}:${byName.get(name)!}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [input.method, encodePath(input.path), "", canonicalHeaders, signedHeaders, input.payloadSha256].join("\n");
  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", input.amzDate, scope, sha256(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${input.secretKey}`, dateStamp), input.region), input.service), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

export function signPut(settings: R2Settings, key: string, payloadSha256: string, now: Date): { url: string; headers: Record<string, string> } {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const path = `/${settings.bucket}/${key}`;
  const signed = { host: new URL(settings.origin).host, "x-amz-content-sha256": payloadSha256, "x-amz-date": amzDate };
  return {
    url: `${settings.origin}${encodePath(path)}`,
    headers: {
      "x-amz-content-sha256": payloadSha256,
      "x-amz-date": amzDate,
      authorization: authorization({
        method: "PUT",
        path,
        headers: signed,
        payloadSha256,
        region: "auto",
        service: "s3",
        accessKey: settings.accessKey,
        secretKey: settings.secretKey,
        amzDate,
      }),
    },
  };
}

// One attempt. Undefined means R2 confirmed the object, otherwise the reason it did not.
async function attempt(options: UploadOptions, requestTimeoutMs: number): Promise<string | undefined> {
  const { settings, key, file } = options;
  const stream = createReadStream(file.path);
  try {
    const { url, headers } = signPut(settings, key, file.sha256, (options.now ?? (() => new Date()))());
    const signals = [AbortSignal.timeout(requestTimeoutMs)];
    if (options.signal) signals.push(options.signal);
    const response = await fetch(url, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/gzip", "content-length": String(file.size) },
      body: Readable.toWeb(stream) as ReadableStream,
      duplex: "half",
      signal: AbortSignal.any(signals),
    } as RequestInit);
    const etag = response.headers.get("etag")?.replaceAll('"', "").toLowerCase();
    const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    if (!response.ok) return `HTTP ${response.status}${detail ? `: ${detail}` : ""}`;
    if (etag !== file.md5) return `R2 answered ${response.status} but its ETag (${etag ?? "none"}) does not match the file's MD5 (${file.md5})`;
    return undefined;
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  } finally {
    stream.destroy();
  }
}

// Up to 5 attempts with growing waits. It counts as uploaded only when R2 answers success with an ETag equal to the
// file's MD5. A shutdown stops further retries. It never throws and never reports the credentials.
export async function uploadToR2(options: UploadOptions): Promise<UploadResult> {
  const waits = options.retryWaitsMs ?? R2_RETRY_WAITS_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? R2_REQUEST_TIMEOUT_MS;
  const never = new AbortController().signal;
  const signal = options.signal ?? never;
  const scrub = (text: string): string =>
    text.replaceAll(options.settings.secretKey, "[redacted]").replaceAll(options.settings.accessKey, "[redacted]");

  const attempts = waits.length + 1;
  let reason = "";
  for (let n = 1; n <= attempts; n++) {
    if (n > 1) {
      await sleep(waits[n - 2]!, signal);
      if (signal.aborted) return { ok: false, error: scrub(`${reason} (retries stopped by shutdown after ${n - 1} attempt${n === 2 ? "" : "s"})`) };
    }
    const failure = await attempt(options, requestTimeoutMs);
    if (failure === undefined) return { ok: true };
    reason = failure;
  }
  return { ok: false, error: scrub(`${reason} (after ${attempts} attempts)`) };
}
