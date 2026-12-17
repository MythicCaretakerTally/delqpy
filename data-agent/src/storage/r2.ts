// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { createHash, createHmac } from "node:crypto";
import { R2_ENV, R2_REQUEST_TIMEOUT_MS, R2_RETRY_WAITS_MS } from "../config.ts";
import { loadEnv, sleep } from "./common.ts";
import type { UploadResult } from "./common.ts";

interface Settings {
  origin: string;
  host: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
}

export interface UploadOptions {
  retryWaitsMs?: readonly number[];
  timeoutMs?: number;
  contentType?: string;
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// Reports the names that are missing, never the values.
function loadSettings(): { settings: Settings } | { error: string } {
  const value = loadEnv();
  const missing = Object.values(R2_ENV).filter((name) => !value(name));
  if (missing.length) return { error: `missing in .env: ${missing.join(", ")}` };

  let origin: string;
  try {
    origin = new URL(value(R2_ENV.endpoint)!).origin;
  } catch {
    return { error: `${R2_ENV.endpoint} is not a valid URL` };
  }
  return {
    settings: {
      origin,
      host: new URL(origin).host,
      bucket: value(R2_ENV.bucket)!,
      accessKey: value(R2_ENV.accessKey)!,
      secretKey: value(R2_ENV.secretKey)!,
    },
  };
}

// AWS Signature V4 PUT for R2 (region "auto", service "s3"), with the bucket in the path.
function signedPut(settings: Settings, key: string, body: Buffer): { url: string; headers: Record<string, string> } {
  const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256(body);
  const canonicalUri = `/${settings.bucket}/${key.split("/").map(encode).join("/")}`;
  const signed: Record<string, string> = { host: settings.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const signedNames = Object.keys(signed).sort();
  const canonicalHeaders = signedNames.map((name) => `${name}:${signed[name]}\n`).join("");
  const canonicalRequest = ["PUT", canonicalUri, "", canonicalHeaders, signedNames.join(";"), payloadHash].join("\n");
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${settings.secretKey}`, dateStamp), "auto"), "s3"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return {
    url: `${settings.origin}${canonicalUri}`,
    headers: {
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${settings.accessKey}/${scope}, SignedHeaders=${signedNames.join(";")}, Signature=${signature}`,
    },
  };
}

// Undefined means R2 confirmed the object, otherwise the reason it did not.
async function attempt(settings: Settings, key: string, body: Buffer, md5: string, contentType: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<string | undefined> {
  try {
    const { url, headers } = signedPut(settings, key, body);
    const response = await fetch(url, {
      method: "PUT",
      headers: { ...headers, "content-type": contentType },
      body: new Uint8Array(body),
      signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
    });
    const etag = response.headers.get("etag")?.replaceAll('"', "").toLowerCase();
    const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    if (!response.ok) return `HTTP ${response.status}${detail ? `: ${detail}` : ""}`;
    if (etag !== md5) return `R2 answered ${response.status} but its ETag (${etag ?? "none"}) does not match the upload's MD5 (${md5})`;
    return undefined;
  } catch (err) {
    return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
}

// Counts as uploaded only when R2 answers success with an ETag equal to the content's MD5. Text is sent as UTF-8, a Buffer as it is.
// Never throws and never reports the credentials.
export async function uploadToR2(key: string, content: string | Buffer, signal?: AbortSignal, options: UploadOptions = {}): Promise<UploadResult> {
  const { retryWaitsMs = R2_RETRY_WAITS_MS, timeoutMs = R2_REQUEST_TIMEOUT_MS, contentType = "text/plain; charset=utf-8" } = options;
  if (signal?.aborted) return { ok: false, error: "stopped by shutdown before the upload started" };
  const loaded = loadSettings();
  if ("error" in loaded) return { ok: false, error: loaded.error };

  const body = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const md5 = createHash("md5").update(body).digest("hex");
  const attempts = retryWaitsMs.length + 1;
  let reason = "";
  for (let n = 1; n <= attempts; n++) {
    if (n > 1) {
      await sleep(retryWaitsMs[n - 2] ?? 0, signal);
      if (signal?.aborted) return { ok: false, error: `${reason} (retries stopped by shutdown after ${n - 1} attempt${n === 2 ? "" : "s"})` };
    }
    const failure = await attempt(loaded.settings, key, body, md5, contentType, timeoutMs, signal);
    if (failure === undefined) return { ok: true };
    reason = failure;
  }
  return { ok: false, error: `${reason} (after ${attempts} attempts)` };
}
