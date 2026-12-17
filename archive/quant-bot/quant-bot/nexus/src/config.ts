// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

export const ROOT = path.resolve(import.meta.dirname, "..");
// The three overrides exist so tests never touch the real .env, state folder or database.
export const ENV_FILE = process.env.NEXUS_ENV_FILE ?? path.join(ROOT, ".env");
export const STATE_IS_DEFAULT = process.env.NEXUS_STATE_DIR === undefined;
export const STATE_DIR = process.env.NEXUS_STATE_DIR ?? path.join(ROOT, "state");
export const CURSOR_FILE = path.join(STATE_DIR, "ingress-cursor.json");
export const DATA_IS_DEFAULT = process.env.NEXUS_DATA_DIR === undefined;
export const DATA_DIR = process.env.NEXUS_DATA_DIR ?? path.join(ROOT, "data");
export const DB_FILE = path.join(DATA_DIR, "nexus.db");
export const REPORT_SOURCES = ["world", "sentiment", "grok-sentiment"] as const;

export const SLACK_ERROR_URL_ENV = "SLACK_SERVER_MESSENGER_URL";
export const ERROR_PREFIX = "[ QUANT-BOT NEXUS-ERROR ] : ";
export const SLACK_RETRY_WAITS_MS = [2_000, 10_000, 30_000, 90_000];
export const SLACK_REQUEST_TIMEOUT_MS = 10_000;
export const ERROR_DEDUPE_WINDOW_MS = 5 * 60 * 1000;

export const R2_ENV = {
  endpoint: "CLOUDFLARE_R2_ENDPOINT",
  bucket: "CLOUDFLARE_R2_NAME",
  accessKey: "CLOUDFLARE_R2_ACCESS_KEY",
  secretKey: "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
} as const;
export const R2_RETRY_WAITS_MS = [2_000, 10_000, 30_000, 90_000];
export const R2_REQUEST_TIMEOUT_MS = 90_000;
export const DB_BACKUP_PREFIX = "nexus-db";
export const DB_BACKUP_EVERY_MS = 60 * 60 * 1000;
export const DB_BACKUP_MAX_RUN_MS = 10 * 60 * 1000;

export const GIT_SYNC_SCOPE = "nexus/state";
export const GIT_SYNC_BRANCH = "main";
export const GIT_BOT = { name: "nexus-bot", email: "nexus-bot@nexus.invalid" };
export const GIT_COMMAND_TIMEOUT_MS = 30_000;
export const GIT_SYNC_EVERY_MS = 10 * 60 * 1000;
export const GIT_SYNC_MAX_RUN_MS = 120_000;
export const GIT_SYNC_RUN_DEADLINE_MS = 90_000;
export const GIT_SYNC_FLUSH_MS = 20_000;
export const GIT_SYNC_STALE_MS = 2 * 60 * 60 * 1000;

// Reads the process environment first, then the .env file, every time it is called, so an edit applies without a restart.
export function loadEnv(envFile: string = ENV_FILE): (name: string) => string | undefined {
  let fromFile: Record<string, string | undefined> = {};
  try {
    fromFile = parseEnv(readFileSync(envFile, "utf8"));
  } catch {
    // A missing .env only matters if the process environment lacks the value too.
  }
  return (name) => process.env[name]?.trim() || fromFile[name]?.trim() || undefined;
}

export interface Settings {
  url: string;
  secret: string;
}

export type SettingsResult = { ok: true; settings: Settings } | { ok: false; reason: string };

export const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// The reason is safe to print and send: it never contains the secret.
export function loadSettings(read: (name: string) => string | undefined): SettingsResult {
  const url = read("INGRESS_DATA_URL")?.trim() ?? "";
  const secret = read("INGRESS_READ_SECRET")?.trim() ?? "";

  const missing: string[] = [];
  if (url === "") missing.push("INGRESS_DATA_URL");
  if (secret === "") missing.push("INGRESS_READ_SECRET");
  if (missing.length > 0) return { ok: false, reason: `missing required environment variable(s): ${missing.join(", ")}` };

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: "INGRESS_DATA_URL is not a valid URL" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "INGRESS_DATA_URL must not contain credentials" };
  }
  const secure = parsed.protocol === "https:";
  const localHttp = parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname);
  if (!secure && !localHttp) {
    return { ok: false, reason: "INGRESS_DATA_URL must use https (http is only allowed for localhost)" };
  }

  return { ok: true, settings: { url, secret } };
}
