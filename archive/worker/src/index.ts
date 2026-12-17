/**
 * Takes finished reports from the data agent and keeps them in KV for a week (locked upload routes), and serves the two newest of each type to anyone
 * (public read routes).
 */

interface Env {
  REPORTS: KVNamespace;
  /** Worker secret, shared with the data agent's .env. Uploads are refused while it is missing or short. */
  UPLOAD_TOKEN?: string;
}

const UPLOAD_PREFIX = "/v1/upload/";
const UPLOAD_ROUTES: Record<string, string> = {
  "/v1/upload/15-minute-report": "15-minute",
  "/v1/upload/1-hour-report": "1-hour",
  "/v1/upload/pre-market-report": "pre-market",
  "/v1/upload/post-market-report": "post-market",
};
/** The public routes, each answered from one KV key. Nothing from the request ever becomes a key. */
const REPORT_ROUTES: Record<string, string> = {
  "/v1/reports/15-minute/latest": "15-minute:latest",
  "/v1/reports/15-minute/previous": "15-minute:previous",
  "/v1/reports/1-hour/latest": "1-hour:latest",
  "/v1/reports/1-hour/previous": "1-hour:previous",
  "/v1/reports/pre-market/latest": "pre-market:latest",
  "/v1/reports/pre-market/previous": "pre-market:previous",
  "/v1/reports/post-market/latest": "post-market:latest",
  "/v1/reports/post-market/previous": "post-market:previous",
};
/** Every report response points to these. */
const LEGAL = {
  disclaimer: "https://mdataagent.com/legal/disclaimer",
  privacyPolicy: "https://mdataagent.com/legal/privacy",
  termsOfService: "https://mdataagent.com/legal/terms",
  acceptableUsePolicy: "https://mdataagent.com/legal/use",
};
const READ_METHODS = "GET, HEAD, OPTIONS";
const REPORT_CACHE = "public, max-age=30";
const MIN_TOKEN_LENGTH = 32;
const MAX_BODY_BYTES = 64 * 1024;
/** A report is deleted from KV when it is this old. */
const KEEP_SECONDS = 7 * 24 * 60 * 60;
const MAX_FUTURE_MS = 10 * 60 * 1000;
/** KV refuses an expiration closer than this. */
const MIN_EXPIRATION_SECONDS = 60;
const WRITTEN_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const encoder = new TextEncoder();

function reply(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "cache-control": "no-store", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
  });
}

/** Public routes can be called from anywhere, browsers included. The upload routes are server to server and send no CORS headers. */
const publicReply = (status: number, body?: unknown, headers: Record<string, string> = {}) =>
  reply(status, body, { "access-control-allow-origin": "*", ...headers });

const digest = (text: string) => crypto.subtle.digest("SHA-256", encoder.encode(text));

/** Compares SHA-256 hashes in constant time, so neither the content nor the length of the token shows in the timing. */
async function authorized(request: Request, token: string): Promise<boolean> {
  const given = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  if (given === undefined) return false;
  return crypto.subtle.timingSafeEqual(await digest(given), await digest(token));
}

/** The report from the request body, or the reason it was refused. */
async function readReport(request: Request): Promise<{ writtenAt: string; text: string; expiration: number } | { status: number; error: string }> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) return { status: 413, error: "body too large" };
  const raw = await request.text();
  if (encoder.encode(raw).length > MAX_BODY_BYTES) return { status: 413, error: "body too large" };

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { status: 400, error: "body is not valid JSON" };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data) || Object.keys(data).sort().join() !== "text,writtenAt") {
    return { status: 400, error: "body must be exactly { writtenAt, text }" };
  }
  const { writtenAt, text } = data as Record<string, unknown>;
  if (typeof text !== "string" || !text.trim()) return { status: 400, error: "text must be a non-empty string" };
  if (typeof writtenAt !== "string" || !WRITTEN_AT.test(writtenAt)) return { status: 400, error: "writtenAt must look like 2026-01-31T14:05:09Z" };

  const written = Date.parse(writtenAt);
  if (Number.isNaN(written) || new Date(written).toISOString().slice(0, 19) + "Z" !== writtenAt) return { status: 400, error: "writtenAt is not a real time" };
  const now = Date.now();
  if (written > now + MAX_FUTURE_MS) return { status: 400, error: "writtenAt is in the future" };
  const expiration = Math.floor(written / 1000) + KEEP_SECONDS;
  if (expiration < now / 1000 + MIN_EXPIRATION_SECONDS) return { status: 400, error: "writtenAt is too old" };
  return { writtenAt, text, expiration };
}

interface Stored {
  writtenAt: string;
  text: string;
}

/** The report under a key, or undefined when there is none or it cannot be read. */
async function readStored(env: Env, key: string): Promise<Stored | undefined> {
  try {
    const stored = JSON.parse((await env.REPORTS.get(key)) ?? "null") as Partial<Stored> | null;
    if (typeof stored?.writtenAt === "string" && typeof stored.text === "string") return { writtenAt: stored.writtenAt, text: stored.text };
  } catch {
    // A key that cannot be read counts as empty and is replaced.
  }
  return undefined;
}

/** The report under a key for a reader: null when there is none. Throws when KV fails or the value is damaged, which is not the same as having no report. */
async function loadReport(env: Env, key: string): Promise<Stored | null> {
  const raw = await env.REPORTS.get(key);
  if (raw === null) return null;
  const stored = JSON.parse(raw) as Partial<Stored>;
  if (typeof stored.writtenAt !== "string" || typeof stored.text !== "string") throw new Error("damaged report");
  return { writtenAt: stored.writtenAt, text: stored.text };
}

const expirationOf = (writtenAt: string) => Math.floor(Date.parse(writtenAt) / 1000) + KEEP_SECONDS;

/**
 * Keeps the report under its own key, and keeps the two newest of each type as `latest` and `previous`. All are deleted when their report is a week old.
 * A report newer than the latest pushes the latest down to previous. One between the two replaces the previous. One written at the same time as either
 * replaces it, so sending a report again is harmless. An older one only stays under its own key, so a late upload cannot put an older report on top.
 * The previous is written before the latest: if the second write fails, the retry finds the same state again and finishes the job.
 */
async function keepReport(env: Env, type: string, report: { writtenAt: string; text: string; expiration: number }): Promise<{ latest: boolean }> {
  const value = JSON.stringify({ writtenAt: report.writtenAt, text: report.text });
  await env.REPORTS.put(`${type}:${report.writtenAt}`, value, { expiration: report.expiration });

  const [latest, previous] = await Promise.all([readStored(env, `${type}:latest`), readStored(env, `${type}:previous`)]);
  const keep = (key: string, stored: Stored, expiration: number) => env.REPORTS.put(key, JSON.stringify({ writtenAt: stored.writtenAt, text: stored.text }), { expiration });

  if (latest !== undefined && report.writtenAt < latest.writtenAt) {
    if (previous === undefined || report.writtenAt >= previous.writtenAt) await keep(`${type}:previous`, report, report.expiration);
    return { latest: false };
  }
  // The latest moves down only if it still has time left, KV refuses an expiration that is nearly due.
  if (latest !== undefined && report.writtenAt > latest.writtenAt && expirationOf(latest.writtenAt) >= Date.now() / 1000 + MIN_EXPIRATION_SECONDS) {
    await keep(`${type}:previous`, latest, expirationOf(latest.writtenAt));
  }
  await keep(`${type}:latest`, report, report.expiration);
  return { latest: true };
}

/** The locked upload routes. Everything under the upload prefix is checked before anything is said about which routes exist. */
async function upload(request: Request, env: Env, path: string): Promise<Response> {
  if (!env.UPLOAD_TOKEN || env.UPLOAD_TOKEN.length < MIN_TOKEN_LENGTH) return reply(503, { error: "uploads are not configured" });
  if (!(await authorized(request, env.UPLOAD_TOKEN))) return reply(401);

  const type = UPLOAD_ROUTES[path];
  if (type === undefined) return reply(404);
  if (request.method !== "POST") return reply(405, undefined, { allow: "POST" });

  const report = await readReport(request);
  if ("error" in report) return reply(report.status, { error: report.error });
  try {
    return reply(200, { ok: true, ...(await keepReport(env, type, report)) });
  } catch {
    return reply(500, { error: "could not store the report" });
  }
}

/** The public routes: the policies and one stored report, with the report text exactly as it was uploaded. */
async function serveReport(request: Request, env: Env, path: string): Promise<Response> {
  const key = REPORT_ROUTES[path];
  if (key === undefined) return publicReply(404);
  if (request.method === "OPTIONS") return publicReply(204, undefined, { "access-control-allow-methods": READ_METHODS, "access-control-max-age": "86400" });
  if (request.method !== "GET" && request.method !== "HEAD") return publicReply(405, undefined, { allow: READ_METHODS });

  try {
    const stored = await loadReport(env, key);
    if (stored === null) return publicReply(404, { error: "no report yet" });
    return publicReply(200, { ...LEGAL, writtenAt: stored.writtenAt, content: stored.text }, { "cache-control": REPORT_CACHE });
  } catch {
    return publicReply(500, { error: "could not read the report" });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    const response = await (`${path}/`.startsWith(UPLOAD_PREFIX) ? upload(request, env, path) : serveReport(request, env, path));
    // A HEAD answer has the headers of the GET answer and no body.
    return request.method === "HEAD" ? new Response(null, response) : response;
  },
} satisfies ExportedHandler<Env>;
