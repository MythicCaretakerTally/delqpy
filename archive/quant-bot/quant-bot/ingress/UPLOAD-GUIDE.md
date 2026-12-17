# Uploading reports to ingress: guide for the agent writing the client

You are writing code that sends a plain-text report (a `.txt` file's contents) to **ingress**, a Cloudflare Worker.
This guide is self-contained. Everything you need to build a correct client is here.

- Source of truth is the worker code (`ingress/src/index.ts` in the `quant-bot` repo). If this guide and a real response ever disagree, **trust the response, stop, and tell the human**.
- This guide was checked against the implementation (automated tests plus a live run of the example client below).

## 1. What ingress is (and is not)

- A **mailbox**: you drop a report in, ingress stores it and gives it a sequence number (`seq`). A downstream system ("nexus") later pulls reports by `seq`.
- It is **write-only for you**. A separate read route exists for the downstream system, but it needs different secrets that you do not have, and your secret cannot read. There is no way for you to read, list, update or delete a report. The `seq` in the success response is your only receipt.
- It is a **buffer, not the archive**. Reports are deleted automatically after **7 days**. Keep your own permanent copy (you already write to R2). Never treat ingress as the only copy.
- It does not look at what the report says. It validates the request envelope, stores the text, numbers it.
- Ingress being down or rejecting you must **never block or fail your research/report pipeline**. See section 7.

## 2. The request

```
POST https://ingress.mdataagent.com/v1/upload
```

- **Confirm the exact hostname with the human** and keep it in config (e.g. env var `INGRESS_URL`). Do not hard-code it. HTTPS only.
- Only `POST` to exactly `/v1/upload`. Any other path or method fails.

### Headers (all required)

| Header | Value | Notes |
|---|---|---|
| `Authorization` | `Bearer <secret>` | One shared secret. See section 6. |
| `Content-Type` | `text/plain; charset=utf-8` | `text/plain` alone is fine. Anything else is rejected (`415`). |
| `Idempotency-Key` | `<source>/<run start in UTC>` | See below. This is the most important header. |
| `X-Report-Time` | `YYYY-MM-DDTHH:MM:SSZ` | See below. |

### `Idempotency-Key`

Format: `<source>/<run start in UTC>`, for example:

```
world/2026-11-03T11-40-00
sentiment/2026-11-03T11-40-00
grok-sentiment/2026-11-03T11-40-00
```

- `<source>` must be exactly one of: `world`, `sentiment`, `grok-sentiment`. Lowercase, exact. Anything else (`grok`, `World`) is rejected.
- The time is the run start in **UTC**, formatted `YYYY-MM-DDTHH-MM-SS` with **hyphens, not colons**, **no `Z`**, **no milliseconds**. It must be a real date and time.
- Build it from the **same `startedAt` value** that names the report file and the R2 object. Never from "the time I am uploading now".
- It must be **deterministic**: the same report always produces the same key. That is what makes retries safe (section 4).
- One report per source per second. Two different reports with the same source and the same second collide.
- Either secret may be used with any source. The secret does not restrict which source you can upload as.

### `X-Report-Time`

- The report's own timestamp as strict UTC: `2026-11-03T11:40:00Z`. Colons, trailing `Z`, no milliseconds, no offset like `+00:00`.
- Use the report's `startedAt` (the same instant as the key). **Do not use "now" on a retry.**
- The server rejects (`400`) a time more than **5 minutes in the future** or more than **24 hours old**. So:
  - Your machine clock must be accurate (NTP). A clock that runs fast by over 5 minutes makes every upload fail.
  - A report older than 24 hours can no longer be uploaded. That is deliberate. It is still safe in R2.

### Body

- The raw report text, as **UTF-8 bytes**. Not JSON, not form-data, not base64, not gzip.
- Non-empty.
- **At most 65,536 bytes (64 KB)**. This counts **bytes**, not characters (an emoji is 4 bytes, `é` is 2). Larger bodies get `413`.
- If a report can exceed 64 KB, do not truncate and do not split it silently. Skip the upload, log it, and tell the human. (Large session exports belong in R2 only.)
- Must be valid UTF-8. A leading BOM is preserved if you send one, so don't.
- The server hashes the exact bytes. **Encode the text to bytes once and send those same bytes on every attempt.**

### Example with curl

```bash
curl -sS -X POST "$INGRESS_URL" \
  -H "Authorization: Bearer $INGRESS_SECRET" \
  -H "Content-Type: text/plain; charset=utf-8" \
  -H "Idempotency-Key: world/2026-11-03T11-40-00" \
  -H "X-Report-Time: 2026-11-03T11:40:00Z" \
  --data-binary @report.txt \
  -w '\nHTTP %{http_code}\n'
```

Use `--data-binary` (not `-d`, which strips newlines).

## 3. The response, and what to do about each

Success responses carry JSON `{"seq": 2035}`. **All error responses have an empty body**, so rely on the status code only.

| Status | Meaning | What to do |
|---|---|---|
| `201` | New report stored. `seq` is its sequence number. | Done. Log the `seq`. |
| `200` | You already uploaded this exact report (same key, same bytes). `seq` is the original. | Done. Treat exactly like `201`. |
| `409` | This `Idempotency-Key` was already used for **different** content. Nothing stored. | **Do not retry.** This is a bug in your client (see section 4). Log it and alert. |
| `400` | Bad `Idempotency-Key` (unknown source, wrong time format, impossible date), bad `X-Report-Time` (wrong format, in the future, or older than 24 h), empty body, or invalid UTF-8. | **Do not retry the same request.** Fix the cause. Check your clock. Log it and alert. |
| `401` | Secret missing, wrong, or not configured on the server. | **Do not retry.** Alert the human. |
| `404` | Wrong URL/path. | Do not retry. Fix the URL. |
| `405` | Not a `POST`. | Do not retry. Fix the method. |
| `413` | Body over 64 KB. | Do not retry. Report is too large. |
| `415` | `Content-Type` is not `text/plain`. | Do not retry. Fix the header. |
| `408`, `429`, `5xx`, network error, timeout | Transient. Cloudflare's edge may also return its own error pages. | **Retry** with the same key and same bytes (section 4). |

Notes:
- A `401` also happens if the human has not set the server secrets yet. It is not something to retry through.
- A rate-limit response from Cloudflare may arrive as `429`. Treat it as transient.

## 4. Retries: the one rule that matters

Retries are **safe by design**, as long as you obey this:

> **Every attempt for the same report sends the same `Idempotency-Key` and byte-identical body.**

- If the first attempt actually succeeded but you never saw the answer (timeout, dropped connection), the retry returns `200` with the original `seq`. No duplicate is created. This is the intended behaviour.
- If you change the body between attempts, you get `409`. Typical causes: re-rendering the text on each attempt (timestamps, ordering, whitespace), re-running the research and producing different text under the same `startedAt`, or normalising line endings differently.
- A different report is a **different run**, so it has a **different `startedAt`** and therefore a different key. Never reuse a key for new content.
- If your process restarts mid-upload, rebuild the key from the saved `startedAt` and resend the saved bytes. Do not generate a new `startedAt`.

Recommended retry policy for transient failures:
- Per-attempt timeout: about 15 seconds.
- Exponential backoff with jitter: 1 s, 2 s, 4 s, ... capped around 30 s.
- A bounded number of attempts (the example uses 6). After that, give up, log, alert, and move on. The original is in R2.
- Do not retry anything the table marks "do not retry".
- Never keep retrying past 24 hours from `startedAt`. The server will reject it with `400`.

## 5. Ordering and timing facts

- `seq` numbers are assigned in the order requests **arrive**, starting at 1, gapless, never reused. They say nothing about which run started first. Do not infer time from `seq`.
- Concurrent uploads are fine.
- Retention is 7 days from arrival, then automatic deletion. Sequence numbers keep counting up after deletion.

## 6. Secrets and safety

- Ingress has two valid secrets (`INGRESS_SECRET_ONE`, `INGRESS_SECRET_TWO`). **Either works for any source.** Ask the human which value your producer should use. Never guess or invent one.
- Load the secret from an environment variable or your secrets manager (e.g. `INGRESS_SECRET`).
- **Never** commit it, hard-code it, print it, put it in a URL, include it in error messages, or send it to Slack. When you log a failed request, log the status and reason only, **never the headers**.
- Do not put anything sensitive in the report text beyond what the report already contains.
- A leaked secret lets anyone upload as any source into a system that feeds a real trading process, so treat it like a password.
- Use HTTPS only.

## 7. Failure handling in your pipeline

- The upload is an **extra target** next to R2 and KV. Failure of ingress must **never** block, delay, or fail research or report generation.
- Run the upload non-blocking (or with a hard overall time limit), catch everything, never throw into the pipeline.
- On final failure, log an error to your existing error channel (Slack) with the source, key, status and reason. Not the secret, not the body.
- Make failures visible: a silent failure means the downstream system never sees that report.

## 8. Reference implementation (TypeScript, Node 18+ / any `fetch` runtime)

This is tested against the real worker. Copy it, adapt names, keep the behaviour.
It never throws: it returns a result you can check.

```ts
export type Source = "world" | "sentiment" | "grok-sentiment";

export interface UploadParams {
  url: string;
  secret: string;
  source: Source;
  startedAt: Date; // the SAME run start that names the file and the R2 object
  text: string;
}

export interface UploadOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
}

export type UploadResult =
  | { ok: true; seq: number; duplicate: boolean; attempts: number }
  | { ok: false; retryable: boolean; status: number | null; reason: string; attempts: number };

const MAX_BODY_BYTES = 64 * 1024;

// UTC, hyphens instead of colons, no Z, no milliseconds: world/2026-11-03T11-40-00
export function idempotencyKey(source: Source, startedAt: Date): string {
  return `${source}/${startedAt.toISOString().slice(0, 19).replace(/:/g, "-")}`;
}

// Colons and a trailing Z, no milliseconds: 2026-11-03T11:40:00Z
export function reportTime(at: Date): string {
  return `${at.toISOString().slice(0, 19)}Z`;
}

const REASONS: Record<number, string> = {
  400: "rejected: bad Idempotency-Key, bad X-Report-Time (format/future/older than 24h), empty or non-UTF-8 body",
  401: "secret missing, wrong, or not configured on the server",
  404: "wrong URL or path",
  405: "method must be POST",
  409: "Idempotency-Key already used for DIFFERENT content (client bug)",
  413: "body is over 64 KB",
  415: "Content-Type must be text/plain",
  429: "rate limited",
};

const isRetryable = (status: number): boolean => status === 408 || status === 429 || status >= 500;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function uploadReport(params: UploadParams, options: UploadOptions = {}): Promise<UploadResult> {
  const { maxAttempts = 6, baseDelayMs = 1000, maxDelayMs = 30_000, timeoutMs = 15_000 } = options;
  const refuse = (reason: string): UploadResult => ({ ok: false, retryable: false, status: null, reason, attempts: 0 });

  if (Number.isNaN(params.startedAt.getTime())) return refuse("startedAt is not a valid date");

  // Encode ONCE. Every attempt must send these exact bytes, or ingress answers 409.
  const body = new TextEncoder().encode(params.text);
  if (body.byteLength === 0) return refuse("report is empty");
  if (body.byteLength > MAX_BODY_BYTES) return refuse(`report is ${body.byteLength} bytes; the limit is ${MAX_BODY_BYTES}`);

  const headers = {
    Authorization: `Bearer ${params.secret}`,
    "Content-Type": "text/plain; charset=utf-8",
    "Idempotency-Key": idempotencyKey(params.source, params.startedAt),
    "X-Report-Time": reportTime(params.startedAt),
  };

  let last: UploadResult = refuse("no attempt made");
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(params.url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 201 || response.status === 200) {
        const { seq } = (await response.json()) as { seq: number };
        return { ok: true, seq, duplicate: response.status === 200, attempts: attempt };
      }
      last = {
        ok: false,
        retryable: isRetryable(response.status),
        status: response.status,
        reason: REASONS[response.status] ?? `HTTP ${response.status}`,
        attempts: attempt,
      };
    } catch (error) {
      // Never put `error.message` or the request headers in a log: they could contain the secret.
      const kind = error instanceof Error ? error.name : "unknown";
      last = { ok: false, retryable: true, status: null, reason: `network error or timeout (${kind})`, attempts: attempt };
    }

    if (!last.ok && !last.retryable) return last;
    if (attempt < maxAttempts) {
      await sleep(Math.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)));
    }
  }
  return last;
}
```

Using it:

```ts
const startedAt = new Date(); // decided once per run
const text = await buildReport();

// Do not let this block or break the pipeline.
uploadReport({ url: process.env.INGRESS_URL!, secret: process.env.INGRESS_SECRET!, source: "world", startedAt, text })
  .then((result) => {
    if (!result.ok) {
      logToSlack(`ingress upload failed: source=world status=${result.status} retryable=${result.retryable} attempts=${result.attempts} reason=${result.reason}`);
    }
  });
```

## 9. Checklist before you ship

- [ ] `startedAt` is decided once per run, and the file name, R2 object, `Idempotency-Key` and `X-Report-Time` all come from it.
- [ ] Key is `<source>/YYYY-MM-DDTHH-MM-SS` (UTC, hyphens), source is one of the three allowed values.
- [ ] `X-Report-Time` is `YYYY-MM-DDTHH:MM:SSZ` (colons, `Z`), from `startedAt`, never from "now".
- [ ] Body is the raw UTF-8 text, encoded once, 1 byte to 65,536 bytes, sent as-is on every attempt.
- [ ] Retries only for `408`/`429`/`5xx`/network errors, with backoff, bounded.
- [ ] `409`, `400`, `401`, `404`, `405`, `413`, `415` are never retried and always alert.
- [ ] The secret is read from the environment and never logged.
- [ ] An ingress failure cannot block or fail the rest of the pipeline.
- [ ] You asked the human for the real URL and which secret to use.
