// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { ENV_FILE, X_API_BASE, X_BANNER, X_DISCLAIMER, X_MAX_POST_LENGTH, X_TIMEOUT_MS } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";

/**
 * ok: posted and confirmed.
 * rejected: never sent (empty, link, too long).
 * error: sent but X refused it, or we could not reach X. Not posted.
 * unconfirmed: no clear answer, so it may or may not be posted. Never retry.
 */
export type PostResult =
  | { ok: true; id: string; url: string }
  | { ok: false; status: "rejected" | "error" | "unconfirmed"; error: string };

// A post with a link costs much more through the API ($0.20 instead of $0.015), and X's rule for what counts as a link is not published.
// breakLinks removes what it can first. This stays as the last check on the finished post.
const LINK = /https?:\/\/|www\.|\b[a-z0-9][a-z0-9-]*\.(?:com|org|net|io|gov|edu|co|me|ai|xyz|info|us|uk|eu|ly|app|dev|news)\b/i;

// A link with a scheme, or starting with www. It ends before any punctuation that follows it.
const URL_WITH_SCHEME = /[ \t]?(?:https?:\/\/|www\.)[^\s<>"']*[^\s<>"'.,;:!?)\]}]/gi;
// Something that looks like a domain: labels joined by dots, ending in letters.
const DOMAIN = /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+([a-z]{2,24})\b/gi;
// Endings X turns into a link. A domain with one of these loses it: Investing.com becomes Investing, finance.yahoo.com becomes yahoo, bbc.co.uk becomes bbc.
const DROP_ENDINGS = new Set(
  ("com org net io gov edu co ai xyz info biz app dev ly tv fm gg cc ws uk eu de fr ca au jp cn ru br ch se es pl kr sg hk nz za mx ar be at dk fi ie il gr tr ua cz ro pt hu vn my ph th tw ae sa ng ke eg pk bd lk cl pe ve ec uy kz by lt lv ee si sk hr rs bg lu li mt cy mc gl pw la mn nu tk ml ga cf gq vc sc ac sh tl cx gs ms tc vg ag bz hn lc pr pa gt sv cr do cu ni").split(" "),
);
// Endings that are also ordinary words. After one, the missing space of a sentence that ran together is put back instead: said.It becomes "said. It".
const SPACE_ENDINGS = new Set(
  ("it is in to so no at us me one top news live life today world site online tech media press group money fund trade page link tools art wiki blog store shop cloud pro name my id as am an by be do go").split(" "),
);

/** Rewrites what X would turn into a link, so the post is not billed as a post with a URL. Full links are removed, a bare domain loses its ending. */
export function breakLinks(text: string): string {
  return text
    .replace(URL_WITH_SCHEME, "")
    .replace(DOMAIN, (match: string, ending: string) => {
      const last = ending.toLowerCase();
      if (SPACE_ENDINGS.has(last)) return match.replace(/\.([a-z]+)$/i, ". $1");
      if (!DROP_ENDINGS.has(last)) return match;
      const labels = match.split(".");
      labels.pop();
      while (labels.length > 1 && DROP_ENDINGS.has(labels[labels.length - 1].toLowerCase())) labels.pop();
      return labels[labels.length - 1];
    })
    .replace(/[ \t]?\(\s*\)/g, "");
}

/**
 * The finished post: the banner and the disclaimer around the text. A breaking post is the news first, because it is short and the news is what is read,
 * then the banner and the disclaimer. Every other post (reports, manual) starts with the banner, because long posts are cut off in the timeline.
 */
export function composePost(text: string, type: string): string {
  return type === "breaking" ? `${text}\n\n${X_BANNER}\n${X_DISCLAIMER}` : `${X_BANNER}\n\n${text}\n\n${X_DISCLAIMER}`;
}

// X's weighted counting: these ranges cost 1, everything else (emoji, CJK, ...) costs 2.
const SINGLE_WEIGHT: [number, number][] = [[0, 4351], [8192, 8205], [8208, 8223], [8242, 8247]];

export function weightedLength(text: string): number {
  let total = 0;
  for (const char of text.normalize("NFC")) {
    const code = char.codePointAt(0)!;
    total += SINGLE_WEIGHT.some(([low, high]) => code >= low && code <= high) ? 1 : 2;
  }
  return total;
}

const encode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** OAuth 1.0a HMAC-SHA1 signature. JSON bodies are not part of the signed parameters. */
export function oauthSignature(
  method: string,
  url: string,
  params: Record<string, string>,
  consumerSecret: string,
  tokenSecret: string,
): string {
  const paramString = Object.entries(params)
    .map(([key, value]) => [encode(key), encode(value)] as const)
    .sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const base = [method.toUpperCase(), encode(url), encode(paramString)].join("&");
  return createHmac("sha1", `${encode(consumerSecret)}&${encode(tokenSecret)}`).update(base).digest("base64");
}

interface Credentials {
  consumerKey: string;
  consumerSecret: string;
  accessToken: string;
  accessTokenSecret: string;
}

/** Read on every call so edits to .env apply without a restart. Parsed, not loaded into process.env. */
function loadCredentials(): Credentials {
  const names = {
    consumerKey: "X_CONSUMER_KEY",
    consumerSecret: "X_SECRET_KEY",
    accessToken: "X_ACCESS_TOKEN",
    accessTokenSecret: "X_ACCESS_TOKEN_SECRET",
  } as const;
  let env: Record<string, string | undefined>;
  try {
    env = parseEnv(readFileSync(ENV_FILE, "utf8"));
  } catch {
    throw new Error("could not read the .env file");
  }
  const missing = Object.values(names).filter((name) => !env[name]);
  if (missing.length) throw new Error(`missing in .env: ${missing.join(", ")}`);
  return {
    consumerKey: env[names.consumerKey]!,
    consumerSecret: env[names.consumerSecret]!,
    accessToken: env[names.accessToken]!,
    accessTokenSecret: env[names.accessTokenSecret]!,
  };
}

function authorization(method: string, url: string, creds: Credentials): string {
  const oauth: Record<string, string> = {
    oauth_consumer_key: creds.consumerKey,
    oauth_nonce: randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: creds.accessToken,
    oauth_version: "1.0",
  };
  oauth.oauth_signature = oauthSignature(method, url, { ...oauth }, creds.consumerSecret, creds.accessTokenSecret);
  return "OAuth " + Object.entries(oauth).map(([key, value]) => `${encode(key)}="${encode(value)}"`).join(", ");
}

function request(method: "GET" | "POST", url: string, creds: Credentials, body?: unknown): Promise<Response> {
  return fetch(url, {
    method,
    headers: {
      Authorization: authorization(method, url, creds),
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(X_TIMEOUT_MS),
  });
}

interface XBody {
  data?: { id?: string; username?: string };
  detail?: string;
  title?: string;
  error?: string;
}

function parseBody(raw: string): XBody | undefined {
  try {
    return JSON.parse(raw) as XBody;
  } catch {
    return undefined;
  }
}

function describeFailure(status: number, raw: string, body: XBody | undefined): string {
  const detail = body?.detail ?? body?.title ?? body?.error ?? raw;
  return `X returned HTTP ${status}${detail ? `: ${String(detail).slice(0, 300)}` : ""}`;
}

/** Network failures before a connection exists mean nothing was sent. Anything else may have reached X. */
function classifyNetworkError(err: unknown): { status: "error" | "unconfirmed"; message: string } {
  const e = err as { name?: string; message?: string; cause?: { code?: string } };
  const code = e?.cause?.code;
  const message = `${e?.name ?? "Error"}: ${e?.message ?? String(err)}${code ? ` (${code})` : ""}`;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return { status: "unconfirmed", message };
  return { status: code === "ENOTFOUND" || code === "ECONNREFUSED" || code === "EAI_AGAIN" ? "error" : "unconfirmed", message };
}

const excerpt = (value: unknown) => String(value).replace(/\s+/g, " ").slice(0, 300);

/** Sends an error saying a post was deliberately not made, so every missing post is explained. */
export function recordSkipped(reason: string, extra: Record<string, unknown> = {}): void {
  const { type, ...rest } = extra;
  const details = Object.entries(rest).map(([key, value]) => `${key}: ${excerpt(value)}`);
  pushError(`x post skipped${type ? ` (${type})` : ""}: ${reason}${details.length ? ` [${details.join(" | ")}]` : ""}`);
}

/**
 * Posts text to X with the banner and the disclaimer (see composePost), after breaking its links (see breakLinks). `type` names the kind of post in the logs and
 * picks the layout, `limit` is the length limit of the text itself, and the finished post must also fit X_MAX_POST_LENGTH. Never throws and never retries: a failure just means nothing was posted.
 */
export async function postToX(text: string, options: { limit: number; type: string }, apiBase = X_API_BASE): Promise<PostResult> {
  const { limit, type } = options;
  const fail = async (status: "rejected" | "error" | "unconfirmed", error: string, httpStatus?: number): Promise<PostResult> => {
    pushError(`x post (${type}) ${status}${httpStatus ? ` HTTP ${httpStatus}` : ""}: ${error} [text: ${excerpt(text)}]`);
    return { ok: false, status, error };
  };

  try {
    const cleaned = typeof text === "string" ? breakLinks(text.trim()).trim() : "";
    if (!cleaned) return await fail("rejected", "Not posted: the text is empty.");
    const cleanedLength = weightedLength(cleaned);
    if (cleanedLength > limit) {
      return await fail("rejected", `Not posted: the text is ${cleanedLength} characters and the limit is ${limit}. Shorten it by at least ${cleanedLength - limit}.`);
    }
    const post = composePost(cleaned, type);
    if (LINK.test(post)) return await fail("rejected", "Not posted: the text contains a link or domain name, which is not allowed. Remove it and try again.");
    const length = weightedLength(post);
    if (length > X_MAX_POST_LENGTH) {
      return await fail("rejected", `Not posted: the post with its banner is ${length} characters and the limit is ${X_MAX_POST_LENGTH}. Shorten the text by at least ${length - X_MAX_POST_LENGTH}.`);
    }

    let creds: Credentials;
    try {
      creds = loadCredentials();
    } catch (err) {
      return await fail("error", `Not posted: ${err instanceof Error ? err.message : String(err)}.`);
    }

    let response: Response;
    let raw: string;
    try {
      response = await request("POST", `${apiBase}/2/tweets`, creds, { text: post });
      raw = await response.text();
    } catch (err) {
      const { status, message } = classifyNetworkError(err);
      return await fail(
        status,
        status === "error"
          ? `Not posted: could not reach X (${message}).`
          : `UNCONFIRMED: no clear answer from X (${message}). It may or may not have posted. Do not retry.`,
      );
    }

    const body = parseBody(raw);
    if (response.status === 201 && typeof body?.data?.id === "string") {
      const id = body.data.id;
      const url = `https://x.com/i/status/${id}`;
      pushLog(`x post (${type}) posted: ${url}\n${post}`);
      return { ok: true, id, url };
    }
    if (response.status >= 400 && response.status < 500) {
      return await fail("error", `Not posted: ${describeFailure(response.status, raw, body)}.`, response.status);
    }
    return await fail("unconfirmed", `UNCONFIRMED: ${describeFailure(response.status, raw, body)}. It may or may not have posted. Do not retry.`, response.status);
  } catch (err) {
    return await fail("unconfirmed", `UNCONFIRMED: unexpected error (${err instanceof Error ? err.message : String(err)}). Do not retry.`);
  }
}

/** Read-only credentials check: asks X who the keys belong to. Posts nothing. */
export async function checkX(apiBase = X_API_BASE): Promise<{ ok: true; id: string; username: string } | { ok: false; error: string }> {
  try {
    const creds = loadCredentials();
    const response = await request("GET", `${apiBase}/2/users/me`, creds);
    const raw = await response.text();
    const body = parseBody(raw);
    if (response.status === 200 && body?.data?.id && body.data.username) {
      return { ok: true, id: body.data.id, username: body.data.username };
    }
    return { ok: false, error: describeFailure(response.status, raw, body) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
