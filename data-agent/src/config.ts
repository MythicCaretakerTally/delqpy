// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// DATA_AGENT_ENV_FILE lets tests point at an empty file so they never read the real .env.
export const ENV_FILE = process.env.DATA_AGENT_ENV_FILE ?? fileURLToPath(new URL("../../.env", import.meta.url));

export const SLACK_ERROR_URL_ENV = "SLACK_SERVER_MESSENGER_URL";
export const SLACK_LOG_URL_ENV = "SLACK_DATA_AGENT_MESSENGER_URL";
export const ERROR_PREFIX = "[ DATA-AGENT-ERROR ] : ";
export const LOG_PREFIX = "";
export const SLACK_RETRY_WAITS_MS = [2_000, 10_000, 30_000, 90_000];
export const SLACK_REQUEST_TIMEOUT_MS = 10_000;
export const SLACK_RETRY_AFTER_CAP_MS = 120_000;
export const ERROR_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
export const FLUSH_TIMEOUT_MS = 15_000;

export const PROJECT_DIR = fileURLToPath(new URL("..", import.meta.url));
export const SCHEMA_FILE = `${PROJECT_DIR}schemas/sentiment-rankings.schema.json`;
export const WORLD_SCHEMA_FILE = `${PROJECT_DIR}schemas/trending-topics.schema.json`;

export const TICK_MS = 1_000;
export const TIME_ZONE = "America/New_York";
export const SENTIMENT_FIXED_SLOTS = ["06:30", "08:00", "17:30", "19:30"];
export const SENTIMENT_WINDOW_START = "09:00";
export const SENTIMENT_WINDOW_END = "15:30";
export const SENTIMENT_WINDOW_GAP_MS = 5 * 60 * 1000;
// A fixed slot that was missed (service down, or the previous run still going) still runs if it is less than this late; a later one is skipped.
export const SLOT_GRACE_MS = 30 * 60 * 1000;
export const MIN_START_GAP_MS = 60_000;

// The world researcher runs from the service only when this is true; `npm run once -- world` runs it by hand either way.
export const WORLD_ENABLED = true;
export const WORLD_FIXED_SLOTS = ["06:15", "07:45", "17:15", "19:15"];
export const WORLD_WINDOW_START = "09:00";
export const WORLD_WINDOW_END = "15:30";
export const WORLD_WINDOW_GAP_MS = 10 * 60 * 1000;

export const SENTIMENT_AGENT = "stock-market-sentiment-researcher";
export const SENTIMENT_DIR_NAME = "stock_market_sentiment_researcher";
export const SENTIMENT_AGENT_DIR = `${PROJECT_DIR}agents/${SENTIMENT_DIR_NAME}`;
export const SENTIMENT_MODEL = { providerID: "openai", modelID: "gpt-5.6-luna" };
export const SENTIMENT_VARIANT = "high";

export const WORLD_AGENT = "generalized-world-event-researcher";
export const WORLD_DIR_NAME = "generalized_world_event_researcher";
export const WORLD_AGENT_DIR = `${PROJECT_DIR}agents/${WORLD_DIR_NAME}`;
export const WORLD_MODEL = { providerID: "openai", modelID: "gpt-5.6-luna" };
export const WORLD_VARIANT = "high";

export const WRAP_UP_AFTER_MS = 25 * 60 * 1000;
export const WRAP_UP_MINUTES = 8;
export const ABORT_AFTER_MS = 35 * 60 * 1000;
export const STATUS_POLL_MS = 2_000;
export const SESSION_START_TIMEOUT_MS = 90_000;
export const ABORT_SETTLE_MS = 20_000;
export const SERVER_START_TIMEOUT_MS = 30_000;
export const SERVER_KILL_GRACE_MS = 5_000;
export const HTTP_TIMEOUT_MS = 20_000;
export const CLEANUP_TIMEOUT_MS = 60_000;

// DATA_AGENT_DB_FILE lets tests and scratch runs use another file so they never touch the real database.
export const DB_DIR = fileURLToPath(new URL("../../data-agent-db/", import.meta.url));
export const DB_FILE = process.env.DATA_AGENT_DB_FILE ?? `${DB_DIR}data-agent-db.sqlite`;
export const DB_SCHEMA_FILE = `${DB_DIR}schema.sql`;
export const DB_SCHEMA_VERSION = 5;
export const STOCK_RUNS_MAX = 6;
// How many distinct world events a stock row points at (associated_world_events).
export const STOCK_EVENTS_MAX = 6;

// The Coinbase symbol checker: asks the Coinbase connector (through Claude Code) whether each new stock can be traded there.
// A symbol Coinbase does not support is blacklisted and its stock row deleted; a blacklisted symbol is checked again after UNSUPPORTED_RECHECK_MS.
export const CHECKER_ENABLED = true;
export const CHECKER_POLL_MS = 30_000;
export const CHECKER_BATCH_MAX = 20;
export const CHECKER_MODEL = "claude-haiku-5-5";
export const CHECKER_EFFORT = "medium";
export const CHECKER_TIMEOUT_MS = 120_000;
export const CHECKER_MAX_TURNS = 8;
export const CHECKER_MAX_BUDGET_USD = 0.25;
export const CHECKER_RETRY_WAITS_MS = [5 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000];
export const CHECKER_MAX_ATTEMPTS = 5;
export const CHECKER_AUTH_PAUSE_MS = 15 * 60 * 1000;
export const CHECKER_KILL_GRACE_MS = 5_000;
// The raw stream of every checker session is archived to R2 as session_exports/<CHECKER_DIR_NAME>/<UTC date>/<UTC start time>.jsonl.
export const CHECKER_DIR_NAME = "coinbase_symbol_checker";
export const CHECKER_TOOL ="mcp__coinbase__coinbase_products_get";
export const CHECKER_PROMPT_FILE = `${PROJECT_DIR}system-prompts/coinbase-symbol-checker.md`;
export const CHECKER_WORK_DIR = join(tmpdir(), "data-agent-coinbase-checker");
// A blacklist row blocks a new stock row only while its checked_at is younger than this; the weekly cleanup deletes a row once it is this old.
export const UNSUPPORTED_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;
// The sentiment researcher's first message lists the blocked tickers (the same rows that block a new stock row); at most this many, newest first.
export const BLOCKED_LIST_MAX = 300;
// The weekly cleanup of unsupported_symbols runs on Sunday evening at this Eastern time, and once at every service start.
export const UNSUPPORTED_PRUNE_ENABLED = true;
export const UNSUPPORTED_PRUNE_TIME = "18:00";
export const UNSUPPORTED_PRUNE_RETRY_MS = 10 * 60 * 1000;

// The stock cleanup (src/db/cleanup.ts) runs at these UTC hours every day; a missed slot is made up at the next start.
// Its first task deletes a world-only stock (no sentiment, only world events) when none of its events is in the CLEANUP_WORLD_RUNS newest world runs.
// Its second task deletes a stock the sentiment researcher stopped reporting: none of its runs is in the CLEANUP_SENTIMENT_RUNS newest sentiment runs and none
// of its events is in the CLEANUP_WORLD_RUNS newest world runs.
// At most CLEANUP_MAX_DELETES rows go per task per run, the rest wait for the next one. CLEANUP_DRY_RUN true only logs what it would delete.
export const CLEANUP_ENABLED = true;
export const CLEANUP_SLOT_HOURS_UTC = [10, 16, 22];
export const CLEANUP_WORLD_RUNS = 10;
export const CLEANUP_SENTIMENT_RUNS = 60;
export const CLEANUP_MAX_DELETES = 20;
export const CLEANUP_DRY_RUN = false;
// The service's PATH may not include ~/.local/bin, so the standalone Claude Code launcher is called by its full path.
export const CLAUDE_BIN = process.env.DATA_AGENT_CLAUDE_BIN ?? join(homedir(), ".local", "bin", "claude");

// The public symbol lists (company, exchange, sector, industry): two official Nasdaq Trader files and Nasdaq's public screener.
// They are refetched when the cache is missing or older than LISTINGS_STALE_MS at start, then every LISTINGS_REFRESH_MS. DATA_AGENT_LISTINGS_DIR lets tests and scratch runs use another folder.
export const LISTINGS_ENABLED = true;
export const LISTINGS_DIR = process.env.DATA_AGENT_LISTINGS_DIR ?? `${DB_DIR}listings/`;
export const LISTINGS_URLS = {
  nasdaqlisted: "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt",
  otherlisted: "https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt",
  screener: "https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&offset=0&download=true",
} as const;
export const LISTINGS_USER_AGENT = "data-agent/1.0";
export const LISTINGS_STALE_MS = 20 * 60 * 60 * 1000;
export const LISTINGS_REFRESH_MS = 24 * 60 * 60 * 1000;
export const LISTINGS_RETRY_WAITS_MS = [10 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000];
export const LISTINGS_DOWNLOAD_RETRY_WAITS_MS = [2_000, 10_000, 30_000];
export const LISTINGS_REQUEST_TIMEOUT_MS = 60_000;
export const LISTINGS_MIN_ROWS = 3_000;

// The profile job copies company, exchange, sector, industry, country, listing tier and status, and the ETF flag from the symbol lists onto each stock.
export const PROFILE_ENABLED = true;
export const PROFILE_POLL_MS = 30_000;

// The stock-world-event-associator (src/association/): an opencode agent with no tools that says which of the newest world events relate to each stock.
// A poll asks new stocks right away; a pass at each fixed slot (Eastern time, trading days) asks again the stocks whose last check is old enough.
export const ASSOCIATION_ENABLED = true;
export const ASSOCIATION_AGENT = "stock-world-event-associator";
export const ASSOCIATION_DIR_NAME = "stock_world_event_associator";
export const ASSOCIATION_MODEL = { providerID: "opencode-go", modelID: "claude-haiku-5-5" };
export const ASSOCIATION_VARIANT = "high";
export const ASSOCIATION_POLL_MS = 30_000;
export const ASSOCIATION_BATCH_MAX = 5;
export const ASSOCIATION_EVENTS_PER_STOCK_MAX = 5;
export const ASSOCIATION_WHY_MAX_WORDS = 25;
export const ASSOCIATION_FIXED_SLOTS = ["10:30", "13:30"];
// A checked stock is asked again only when its check is at least this old and a newer world run exists. Only a stock whose newest signal is at most
// ASSOCIATION_IN_PLAY_MS old is asked at all.
export const ASSOCIATION_RECHECK_MS = 2 * 60 * 60 * 1000;
export const ASSOCIATION_IN_PLAY_MS = 2 * 24 * 60 * 60 * 1000;
export const ASSOCIATION_PASS_MAX_BATCHES = 20;
export const ASSOCIATION_WRAP_UP_AFTER_MS = 3 * 60 * 1000;
export const ASSOCIATION_ABORT_AFTER_MS = 5 * 60 * 1000;
export const ASSOCIATION_RETRY_WAITS_MS = [5 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000];
export const ASSOCIATION_MAX_ATTEMPTS = 5;

export const SIGNALS_PER_KIND = 8;
export const WORLD_CAPS = {
  pending: { penny: 8, regular: 8, both: 5 },
  current: { penny: 5, regular: 5, both: 5 },
  resolved: 15,
  unverified: 8,
  breaking: 3,
} as const;
export const BREAKING_WINDOW_MS = 45 * 60 * 1000;
export const BREAKING_MIN_INDEPENDENT_SOURCES = 2;
export const BREAKING_LOG_RETENTION_MS = 24 * 60 * 60 * 1000;
export const RESOLVED_RETENTION_MS = 24 * 60 * 60 * 1000;
export const BREAKING_FUTURE_TOLERANCE_MS = 60_000;
export const LEDGER_MAX_SOURCES = 30;
export const LESSONS_MAX = 10;

export const R2_ENV = {
  endpoint: "CLOUDFLARE_R2_ENDPOINT",
  bucket: "CLOUDFLARE_R2_NAME",
  accessKey: "CLOUDFLARE_R2_ACCESS_KEY",
  secretKey: "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
} as const;
export const R2_RETRY_WAITS_MS = [2_000, 10_000, 30_000, 90_000];
export const R2_REQUEST_TIMEOUT_MS = 60_000;
export const R2_DATA_PREFIX = "data";
export const R2_SESSION_EXPORTS_PREFIX = "session_exports";
export const R2_DB_BACKUP_PREFIX = "database/data-agent-db";
// The database is backed up at these UTC hours, if it changed since the last good backup; a missed slot is made up at the next start.
export const BACKUP_SLOT_HOURS_UTC = [0, 6, 12, 18];
// The persistent schedule: one file with the next run time of every time-driven job (src/scheduler/). DATA_AGENT_STATE_DIR lets tests use another folder.
export const STATE_DIR = process.env.DATA_AGENT_STATE_DIR ?? fileURLToPath(new URL("../state/", import.meta.url));
export const SCHEDULE_FILE = join(STATE_DIR, "schedule.json");
export const RECOVERY_DIR = fileURLToPath(new URL("../../recovery/", import.meta.url));
