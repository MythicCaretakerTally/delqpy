// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { formatUtcSeconds, type ReportLog } from "./report-log";

// Cloudflare requires Durable Object classes to be exported from the entry module.
export { ReportLog } from "./report-log";

interface Env {
  INGRESS_SECRET_ONE?: string;
  INGRESS_SECRET_TWO?: string;
  INGRESS_READ_SECRET_ONE?: string;
  INGRESS_READ_SECRET_TWO?: string;
  REPORT_LOG: DurableObjectNamespace<ReportLog>;
}

// Upload and read secrets are separate sets: an upload secret never authorizes a read, and vice versa.
// Secrets are not bound to sources: either may upload any key. The source comes from the Idempotency-Key.
const UPLOAD_SECRET_NAMES = ["INGRESS_SECRET_ONE", "INGRESS_SECRET_TWO"] as const;
const READ_SECRET_NAMES = ["INGRESS_READ_SECRET_ONE", "INGRESS_READ_SECRET_TWO"] as const;
type SecretName = (typeof UPLOAD_SECRET_NAMES)[number] | (typeof READ_SECRET_NAMES)[number];

const SOURCES = ["world", "sentiment", "grok-sentiment"] as const;

const UPLOAD_PATH = "/v1/upload";
const DATA_PATH = "/v1/data";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_REPORT_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const REPORT_LOG_NAME = "ingress"; // always the single ReportLog instance

// <source>/<run start in UTC>, hyphens instead of colons: world/2026-11-03T11-40-00
const IDEMPOTENCY_KEY = new RegExp(
  `^(${SOURCES.join("|")})/(\\d{4}-\\d{2}-\\d{2})T(\\d{2})-(\\d{2})-(\\d{2})$`,
);
const REPORT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const encoder = new TextEncoder();

function status(code: number, headers?: HeadersInit): Response {
  return new Response(null, { status: code, headers });
}

async function sha256(value: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", value));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Checks both secrets with no early exit, in constant time on fixed-length digests. An unset secret never matches.
async function isAuthorized(
  request: Request,
  env: Env,
  secretNames: readonly SecretName[],
): Promise<boolean> {
  const match = /^Bearer (.+)$/i.exec(request.headers.get("Authorization") ?? "");
  if (!match) return false;

  const provided = await sha256(encoder.encode(match[1]));
  let authorized = false;
  for (const name of secretNames) {
    const secret = env[name];
    if (!secret) continue;
    if (crypto.subtle.timingSafeEqual(provided, await sha256(encoder.encode(secret)))) {
      authorized = true;
    }
  }
  return authorized;
}

// Rejects dates Date.parse would silently roll over (e.g. Feb 30).
function parseStrictUtc(value: string): number | null {
  if (!REPORT_TIME.test(value)) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  return new Date(time).toISOString().replace(".000Z", "Z") === value ? time : null;
}

// The run time is deliberately not checked against now: a restarted producer may resend an old run.
function parseIdempotencyKey(key: string): string | null {
  const match = IDEMPOTENCY_KEY.exec(key);
  if (!match) return null;
  const [, source, date, hours, minutes, seconds] = match;
  return parseStrictUtc(`${date}T${hours}:${minutes}:${seconds}Z`) === null ? null : source!;
}

function isTextPlain(request: Request): boolean {
  const [mediaType, ...parameters] = (request.headers.get("Content-Type") ?? "")
    .split(";")
    .map((part) => part.trim());
  if (mediaType?.toLowerCase() !== "text/plain") return false;
  for (const parameter of parameters) {
    const [name, value] = parameter.split("=").map((part) => part.trim());
    if (name?.toLowerCase() === "charset" && value?.replace(/^"|"$/g, "").toLowerCase() !== "utf-8") {
      return false;
    }
  }
  return true;
}

function isValidReportTime(value: string | null, now: number): value is string {
  if (value === null) return false;
  const time = parseStrictUtc(value);
  if (time === null) return false;
  return time <= now + MAX_FUTURE_SKEW_MS && time >= now - MAX_REPORT_AGE_MS;
}

async function readCapped(request: Request): Promise<Uint8Array | null> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) return null;
  if (request.body === null) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function handleUpload(request: Request, env: Env): Promise<Response> {
  if (!isTextPlain(request)) return status(415);

  const idempotencyKey = request.headers.get("Idempotency-Key") ?? "";
  const source = parseIdempotencyKey(idempotencyKey);
  if (source === null) return status(400);

  const reportTime = request.headers.get("X-Report-Time");
  if (!isValidReportTime(reportTime, Date.now())) return status(400);

  const bytes = await readCapped(request);
  if (bytes === null) return status(413);
  if (bytes.byteLength === 0) return status(400);

  let body: string;
  try {
    // fatal rejects invalid UTF-8; ignoreBOM keeps a leading BOM so the text matches the hashed bytes.
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return status(400);
  }

  const hash = toHex(await sha256(bytes));

  try {
    const log = env.REPORT_LOG.get(env.REPORT_LOG.idFromName(REPORT_LOG_NAME));
    const result = await log.store({ idempotencyKey, source, reportTime, sha256: hash, body });
    if (result.status === "conflict") return status(409);
    return Response.json({ seq: result.seq }, { status: result.status === "created" ? 201 : 200 });
  } catch {
    return status(500);
  }
}

async function handleData(request: Request, env: Env): Promise<Response> {
  const afterParam = new URL(request.url).searchParams.get("after");
  const after = afterParam === null ? 0 : /^\d+$/.test(afterParam) ? Number(afterParam) : NaN;
  if (!Number.isSafeInteger(after)) return status(400);

  try {
    const log = env.REPORT_LOG.get(env.REPORT_LOG.idFromName(REPORT_LOG_NAME));
    const { epoch, head, oldest, hasMore, reports } = await log.list(after);
    return Response.json(
      { epoch, serverTime: formatUtcSeconds(Date.now()), head, oldest, hasMore, reports },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return status(500);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);

    // Auth runs before the method check so unauthenticated callers learn nothing about the route.
    if (pathname === UPLOAD_PATH) {
      if (!(await isAuthorized(request, env, UPLOAD_SECRET_NAMES))) return status(401);
      if (request.method !== "POST") return status(405, { Allow: "POST" });
      return handleUpload(request, env);
    }

    if (pathname === DATA_PATH) {
      if (!(await isAuthorized(request, env, READ_SECRET_NAMES))) return status(401);
      if (request.method !== "GET") return status(405, { Allow: "GET" });
      return handleData(request, env);
    }

    return status(404);
  },
} satisfies ExportedHandler<Env>;
