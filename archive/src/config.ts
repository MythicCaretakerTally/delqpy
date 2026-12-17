// free signals: https://194-242-56-10.sslip.io/m/gh
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");

/**
 * Flip to true for a live test of the whole flow. Every task then runs in fast succession (the TEST_ gaps below), the report writers ignore report hours,
 * and the schedule is kept in STATE/schedule-test.json, so the production times in STATE/schedule.json are never touched. Must be false in production.
 */
export const TIMING_TEST_MODE = false;

export const TICK_MS = 1000;
/** Gaps between two runs in TIMING_TEST_MODE, counted from the end of the previous run. */
export const TEST_RESEARCH_GAP_MS = 5 * 60 * 1000;
export const TEST_REPORT_15_MINUTE_GAP_MS = 7 * 60 * 1000;
export const TEST_REPORT_1_HOUR_GAP_MS = 20 * 60 * 1000;
/** The world researcher's gap from the last pre-open run until the close (the sentiment researcher's is in scheduling/marketSchedule.ts), counted from the end of the previous run. The run gap plus the run itself must stay well inside the 45 minute breaking window in the researcher prompt. */
export const RESEARCHER_INTERVAL_MS = 13 * 60 * 1000;

export const RUN_TIMEOUT_MS = 30 * 60 * 1000;
export const CLEANUP_TIMEOUT_MS = 60 * 1000;
export const KILL_GRACE_MS = 10 * 1000;

/** The models that can be chosen, by the name used in the flags below. `model` is `provider/model` as opencode names it. */
const MODELS = {
  "openai/gpt-5.6-luna": { model: "openai/gpt-5.6-luna" },
  "xai/grok-4.7": { model: "xai/grok-4.7" },
  "opencode-go/claude-haiku-5-5": { model: "opencode-go/claude-haiku-5-5" },
} satisfies Record<string, { model: string }>;
export type ModelKey = keyof typeof MODELS;

/**
 * Which model each agent runs on, and at which thinking level (opencode's variant, like low, medium or high). Switched by hand: change a flag and restart the service.
 * Nothing switches by itself. Every model flag must be a key of MODELS. To add a model, add an entry to MODELS, connect its provider in opencode, and try the agent
 * on it first: the prompts were tuned on the first model. At startup the service checks each model, and stops with one error in Slack if one cannot be used.
 */
export const ACTIVE_MODEL_GENERALIZED_WORLD_EVENT_RESEARCHER: ModelKey = "openai/gpt-5.6-luna";
export const THINKING_LEVEL_GENERALIZED_WORLD_EVENT_RESEARCHER = "medium";
export const ACTIVE_MODEL_STOCK_MARKET_SENTIMENT_RESEARCHER: ModelKey = "openai/gpt-5.6-luna";
export const THINKING_LEVEL_STOCK_MARKET_SENTIMENT_RESEARCHER = "medium";
export const ACTIVE_MODEL_REPORT_WRITER_15_MINUTE: ModelKey = "opencode-go/claude-haiku-5-5";
export const THINKING_LEVEL_REPORT_WRITER_15_MINUTE = "high";
export const ACTIVE_MODEL_REPORT_WRITER_1_HOUR: ModelKey = "opencode-go/claude-haiku-5-5";
export const THINKING_LEVEL_REPORT_WRITER_1_HOUR = "high";
export const ACTIVE_MODEL_X_BREAKING_POST_WRITER: ModelKey = "opencode-go/claude-haiku-5-5";
export const THINKING_LEVEL_X_BREAKING_POST_WRITER = "high";

/** What each agent is set to, by agent name, with the names of its two flags for error messages. A new agent must be added here before it compiles. */
export const AGENT_MODELS = {
  "generalized-world-event-researcher": {
    model: ACTIVE_MODEL_GENERALIZED_WORLD_EVENT_RESEARCHER, thinking: THINKING_LEVEL_GENERALIZED_WORLD_EVENT_RESEARCHER,
    flags: { model: "ACTIVE_MODEL_GENERALIZED_WORLD_EVENT_RESEARCHER", thinking: "THINKING_LEVEL_GENERALIZED_WORLD_EVENT_RESEARCHER" },
  },
  "stock-market-sentiment-researcher": {
    model: ACTIVE_MODEL_STOCK_MARKET_SENTIMENT_RESEARCHER, thinking: THINKING_LEVEL_STOCK_MARKET_SENTIMENT_RESEARCHER,
    flags: { model: "ACTIVE_MODEL_STOCK_MARKET_SENTIMENT_RESEARCHER", thinking: "THINKING_LEVEL_STOCK_MARKET_SENTIMENT_RESEARCHER" },
  },
  "report-writer-15-minute": {
    model: ACTIVE_MODEL_REPORT_WRITER_15_MINUTE, thinking: THINKING_LEVEL_REPORT_WRITER_15_MINUTE,
    flags: { model: "ACTIVE_MODEL_REPORT_WRITER_15_MINUTE", thinking: "THINKING_LEVEL_REPORT_WRITER_15_MINUTE" },
  },
  "report-writer-1-hour": {
    model: ACTIVE_MODEL_REPORT_WRITER_1_HOUR, thinking: THINKING_LEVEL_REPORT_WRITER_1_HOUR,
    flags: { model: "ACTIVE_MODEL_REPORT_WRITER_1_HOUR", thinking: "THINKING_LEVEL_REPORT_WRITER_1_HOUR" },
  },
  "x-breaking-post-writer": {
    model: ACTIVE_MODEL_X_BREAKING_POST_WRITER, thinking: THINKING_LEVEL_X_BREAKING_POST_WRITER,
    flags: { model: "ACTIVE_MODEL_X_BREAKING_POST_WRITER", thinking: "THINKING_LEVEL_X_BREAKING_POST_WRITER" },
  },
} as const satisfies Record<string, { model: ModelKey; thinking: string; flags: { model: string; thinking: string } }>;
export type AgentName = keyof typeof AGENT_MODELS;

/**
 * The runtime state that is kept in git, because it exists nowhere else: the agents' memory files, the writers' bookmarks and indexes, and STATE (the breaking
 * ledger and the schedule). It is committed and pushed automatically at the end of a researcher flow, at most once an hour (see src/storage/gitSync.ts).
 * Workspace and staging folders are ignored by git and so never included. A path is skipped for a round while any agent in `idle` is running, because
 * its files could be half written. Off in TIMING_TEST_MODE.
 */
export const GIT_SYNC_ENABLED = !TIMING_TEST_MODE;
export const GIT_SYNC_INTERVAL_MS = 60 * 60 * 1000;
/** How soon to try again when a round could not finish: an agent was busy, git was busy, or the push did not go through. */
export const GIT_SYNC_RETRY_MS = 10 * 60 * 1000;
export const GIT_COMMAND_TIMEOUT_MS = 30 * 1000;
/** Only this branch is committed to and pushed. If another one is checked out the sync waits. */
export const GIT_SYNC_BRANCH = "main";
export const GIT_BOT = { name: "data-bot", email: "data-bot@data.invalid" };
export const GIT_SYNC_PATHS: { path: string; idle: AgentName[] }[] = [
  { path: "AGENTS/generalized_world_event_researcher", idle: ["generalized-world-event-researcher"] },
  { path: "AGENTS/stock_market_sentiment_researcher", idle: ["stock-market-sentiment-researcher"] },
  { path: "AGENTS/report_writer_15_minute", idle: ["report-writer-15-minute"] },
  { path: "AGENTS/report_writer_1_hour", idle: ["report-writer-1-hour"] },
  { path: "STATE", idle: ["generalized-world-event-researcher", "x-breaking-post-writer"] },
];

/** What one agent's runs are started with: opencode's `--model` and `--variant`. The table and the assignments can be replaced, which tests do. */
export function modelFor(
  task: { name: string },
  assignments: Record<string, { model: string; thinking: string }> = AGENT_MODELS,
  models: Record<string, { model: string }> = MODELS,
): { model: string; variant: string } {
  const assigned = assignments[task.name];
  if (!assigned) throw new Error(`${task.name} has no model assigned`);
  const entry = models[assigned.model];
  if (!entry) throw new Error(`${task.name} is set to "${assigned.model}", which is not in MODELS`);
  return { model: entry.model, variant: assigned.thinking };
}
/** Waits before the 2nd and 3rd try of the startup check of the model, when opencode itself could not be asked. */
export const MODEL_CHECK_RETRY_WAITS_MS = [5_000, 15_000];

export const SCHEDULE_FILE = path.join(ROOT, "STATE", TIMING_TEST_MODE ? "schedule-test.json" : "schedule.json");
export const BREAKING_LEDGER_FILE = path.join(ROOT, "STATE", "breaking-ledger.jsonl");
/** How far back the researcher compares a candidate event with breaking ledger entries. */
export const LEDGER_WINDOW_MS = 24 * 60 * 60 * 1000;

export const ENV_FILE = path.join(ROOT, ".env");
/** Errors and logs go to Slack through pushError and pushLog, never to a file. Each webhook URL comes from its name in .env. */
export const SLACK_ERROR_URL_ENV = "SLACK_SERVER_MESSENGER_URL";
export const SLACK_LOG_URL_ENV = "SLACK_DATA_AGENT_MESSENGER_URL";
/** The error channel is shared with other apps, so every error says where it came from. The log channel is this app's own. */
export const ERROR_PREFIX = "[ DATA-AGENT-ERROR ] : ";
export const LOG_PREFIX = "";
/** Waits before the 2nd to 5th attempt to send a message to Slack. */
export const SLACK_RETRY_WAITS_MS = [2_000, 10_000, 30_000, 90_000];
export const SLACK_REQUEST_TIMEOUT_MS = 10 * 1000;
/** The same error again within this long is counted instead of sent again. Logs are never merged. */
export const ERROR_DEDUPE_WINDOW_MS = 5 * 60 * 1000;

/** The R2 bucket is reached with these names in .env. Research goes to raw_data/<agent folder>/<date>/<time>.txt, reports to reports/<type folder>/<date>/<time>.txt. */
export const R2_ENV = {
  endpoint: "CLOUDFLARE_R2_ENDPOINT",
  bucket: "CLOUDFLARE_R2_NAME",
  accessKey: "CLOUDFLARE_R2_ACCESS_KEY",
  secretKey: "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
} as const;
/**
 * Finished reports go to Workers KV through the worker, which keeps them for a week. The base address and the shared secret come from these names in .env.
 * The worker holds the same secret as UPLOAD_TOKEN.
 */
export const KV_ENV = {
  url: "CLOUDFLARE_WORKER_URL",
  token: "CLOUDFLARE_WORKER_UPLOAD_TOKEN",
} as const;
/** Waits before the 2nd to 5th attempt to upload to the worker. */
export const KV_RETRY_WAITS_MS = [2_000, 10_000, 30_000, 90_000];
export const KV_REQUEST_TIMEOUT_MS = 15 * 1000;
/**
 * Each researcher's raw research also goes to ingress (a mailbox worker the quant bot polls). The full upload address and one of the worker's secrets
 * come from these names in .env. The source of a report is the flow's `ingressSource`.
 */
export const INGRESS_ENV = {
  url: "QUANT_BOT_INGRESS_URL",
  secret: "QUANT_BOT_INGRESS_SECRET",
} as const;
export const INGRESS_MAX_ATTEMPTS = 6;
/** Waits before the next attempt are random, up to this long doubled after each attempt, never above the cap. */
export const INGRESS_RETRY_BASE_MS = 1_000;
export const INGRESS_RETRY_CAP_MS = 30_000;
export const INGRESS_REQUEST_TIMEOUT_MS = 15 * 1000;
/** Ingress refuses a larger body (413). */
export const INGRESS_MAX_BODY_BYTES = 64 * 1024;
export const R2_RAW_DATA_PREFIX = "raw_data";
export const R2_REPORTS_PREFIX = "reports";
/** Every opencode session is exported here: session_exports/<agent folder>/<date>/<time>.json. */
export const R2_SESSION_EXPORTS_PREFIX = "session_exports";
/** Waits before the 2nd to 5th attempt to upload to R2. */
export const R2_RETRY_WAITS_MS = [2_000, 10_000, 30_000, 90_000];
export const R2_REQUEST_TIMEOUT_MS = 15 * 1000;
export const X_API_BASE = "https://api.x.com";
/** Breaking posts are kept short on purpose. */
export const X_BREAKING_POST_LIMIT = 500;
/** X allows 25,000 characters for Premium. This keeps a margin. */
export const X_MAX_POST_LENGTH = 24_000;
export const X_TIMEOUT_MS = 15 * 1000;
/** Safety cap: breaking blocks beyond this many in one run are not posted. */
export const X_BREAKING_MAX_POSTS_PER_RUN = 5;
/** Added to every X post by the code (see composePost in x/x.ts). The details are in the pinned post, so there is no link. */
export const X_BANNER = "mDataAgent: free market intelligence API for trading agents. Details in profile.";
export const X_DISCLAIMER = "AI can make mistakes. Not financial advice.";
/** Of the 15-minute reports only those at this many minutes from the open (09:30, 10:00, ...) are posted to X. The pre-market and post-market posts stand in for the ones before the open and after the close. */
export const X_15_MINUTE_POST_EVERY_MINUTES = 30;

export interface AgentTask {
  /** Schedule key and opencode agent name. */
  name: AgentName;
  /** The agent's folder name in R2, under raw_data and session_exports. */
  exportsDir: string;
  /** The run is killed and counted as failed after this long. */
  timeoutMs: number;
}

export const RESEARCHER: AgentTask = {
  name: "generalized-world-event-researcher",
  exportsDir: "generalized_world_event_researcher",
  timeoutMs: RUN_TIMEOUT_MS,
};

export const SENTIMENT_RESEARCHER: AgentTask = {
  name: "stock-market-sentiment-researcher",
  exportsDir: "stock_market_sentiment_researcher",
  timeoutMs: RUN_TIMEOUT_MS,
};

export const X_BREAKING_WRITER: AgentTask = {
  name: "x-breaking-post-writer",
  exportsDir: "x_breaking_post_writer",
  timeoutMs: 3 * 60 * 1000,
};

/** The folders around one agent's run, whichever kind of agent it is. */
export interface FlowFolders {
  task: AgentTask;
  /** Name in the "flow finished" log message. */
  title: string;
  /** Starts the flow's error messages: "research (<agent>): ..." or "report (<agent>): ...". */
  scope: "research" | "report";
  /** The agent's own folder. It writes its report here, and everything in it is deleted before each run and after a confirmed upload. */
  workspace: string;
  /** Where the report is archived in R2, as <r2Prefix>/<date>/<HH-MM-SS>.txt. */
  r2Prefix: string;
}

/** Where reports wait for the report writer that reads them. */
export interface StagingArea {
  dir: string;
  /** One JSON line for each waiting report, oldest first. */
  indexFile: string;
  /** How far the reports have been used. */
  bookmarkFile: string;
}

const stagingArea = (agentDir: string): StagingArea => ({
  dir: path.join(ROOT, "AGENTS", agentDir, "staging"),
  indexFile: path.join(ROOT, "AGENTS", agentDir, "staging-index.jsonl"),
  bookmarkFile: path.join(ROOT, "AGENTS", agentDir, "bookmark.json"),
});

/** The researchers' reports wait in the first one for the 15-minute report writer. Its reports wait in the second one for the 1-hour report writer. */
export const STAGING_15_MINUTE = stagingArea("report_writer_15_minute");
export const STAGING_1_HOUR = stagingArea("report_writer_1_hour");

/** One researcher's flow around its agent run. */
export interface ResearchFlow extends FlowFolders {
  /** Where the 15-minute report writer picks the report up. Both researchers copy into it. */
  staging: StagingArea;
  /** Ends the name of the report's copy in staging. */
  stagingLabel: string;
  /** The source name ingress files the report under: the first part of its Idempotency-Key. */
  ingressSource: "world" | "sentiment";
}

export const RESEARCHER_FLOW: ResearchFlow = {
  task: RESEARCHER,
  title: "Generalized World Event Researcher",
  scope: "research",
  workspace: path.join(ROOT, "AGENTS", "generalized_world_event_researcher", "workspace"),
  r2Prefix: `${R2_RAW_DATA_PREFIX}/${RESEARCHER.exportsDir}`,
  staging: STAGING_15_MINUTE,
  stagingLabel: "world",
  ingressSource: "world",
};

export const SENTIMENT_FLOW: ResearchFlow = {
  task: SENTIMENT_RESEARCHER,
  title: "Stock Market Sentiment Researcher",
  scope: "research",
  workspace: path.join(ROOT, "AGENTS", "stock_market_sentiment_researcher", "workspace"),
  r2Prefix: `${R2_RAW_DATA_PREFIX}/${SENTIMENT_RESEARCHER.exportsDir}`,
  staging: STAGING_15_MINUTE,
  stagingLabel: "sentiment",
  ingressSource: "sentiment",
};

export const REPORT_MAX_BODY_BYTES = 30 * 1024;
export const REPORT_MAX_INPUT_BYTES = 60 * 1024;

export const REPORT_WRITER_15_MINUTE: AgentTask = {
  name: "report-writer-15-minute",
  exportsDir: "report_writer_15_minute",
  timeoutMs: 5 * 60 * 1000,
};

export const REPORT_WRITER_1_HOUR: AgentTask = {
  name: "report-writer-1-hour",
  exportsDir: "report_writer_1_hour",
  timeoutMs: 5 * 60 * 1000,
};

export interface ReportSpec extends FlowFolders {
  /** Report type, also the heading of the report. */
  type: string;
  /** Where the research this report is written from waits. */
  staging: StagingArea;
  /** Where a copy of the finished report goes for the next report writer. Left out when no report is written from this one. */
  next?: { staging: StagingArea; stagingLabel: string };
  /** Input older than this is not used, and is deleted. */
  lookbackMs: number;
  /** Heading above the input in the message. */
  inputTitle: string;
  /** Heading above the list of input reports at the end of the report. */
  usedTitle: string;
  /** The worker's upload route for this report. */
  kvRoute: string;
}

export const REPORT_15_MINUTE: ReportSpec = {
  type: "15-minute",
  task: REPORT_WRITER_15_MINUTE,
  title: "Report Writer 15 Minute",
  scope: "report",
  workspace: path.join(ROOT, "AGENTS", "report_writer_15_minute", "workspace"),
  r2Prefix: `${R2_REPORTS_PREFIX}/fifteen_minute`,
  staging: STAGING_15_MINUTE,
  next: { staging: STAGING_1_HOUR, stagingLabel: "fifteen_minute" },
  lookbackMs: 2 * 60 * 60 * 1000,
  inputTitle: "RESEARCH NOT YET REPORTED (oldest first, as written):",
  usedTitle: "Research used:",
  kvRoute: "/v1/upload/15-minute-report",
};

export const REPORT_1_HOUR: ReportSpec = {
  type: "1-hour",
  task: REPORT_WRITER_1_HOUR,
  title: "Report Writer 1 Hour",
  scope: "report",
  workspace: path.join(ROOT, "AGENTS", "report_writer_1_hour", "workspace"),
  r2Prefix: `${R2_REPORTS_PREFIX}/one_hour`,
  staging: STAGING_1_HOUR,
  lookbackMs: 3 * 60 * 60 * 1000,
  inputTitle: "15-MINUTE REPORTS NOT YET SUMMARIZED (oldest first, as written):",
  usedTitle: "15-minute reports used:",
  kvRoute: "/v1/upload/1-hour-report",
};

/** The 07:50 and 18:50 runs of the 1-hour writer: the same writer, workspace, staging and bookmark, published as their own report types, to their own KV routes and R2 folders. */
export const REPORT_PRE_MARKET: ReportSpec = {
  ...REPORT_1_HOUR,
  type: "pre-market",
  title: "Report Writer Pre-Market",
  r2Prefix: `${R2_REPORTS_PREFIX}/pre_market`,
  kvRoute: "/v1/upload/pre-market-report",
};

export const REPORT_POST_MARKET: ReportSpec = {
  ...REPORT_1_HOUR,
  type: "post-market",
  title: "Report Writer Post-Market",
  r2Prefix: `${R2_REPORTS_PREFIX}/post_market`,
  kvRoute: "/v1/upload/post-market-report",
};

export const LESSONS_FILE_NAME = "lessons-learned.json";
export const LEDGER_FILE_NAME = "source-ledger.json";
export const TOPICS_FILE_NAME = "pending-trending-topics.json";
export const RANKINGS_FILE_NAME = "sentiment-rankings.json";

/**
 * The kinds of stock the agents serve. Penny is a stock listed on NYSE, Nasdaq or NYSE American and priced under $5.
 * Regular is every other listed stock (large, mid and small caps) and ETFs. Both is for items that matter to either.
 */
export const STOCK_TYPES = ["penny", "regular", "both"] as const;
export type StockType = (typeof STOCK_TYPES)[number];

/** The sections of the sentiment snapshot. Each has its own limits, so neither kind of stock can crowd out the other. */
export const RANKING_SECTIONS = ["penny", "regular"];
export const RANKING_DIRECTIONS = ["bullish", "bearish", "contested"];
/** Where a ticker is in its run of attention. An unknown stage is treated as late. */
export const RANKING_STAGES = ["emerging", "heating_up", "peaking", "cooling"];
/** Penny-stock warning flags an entry can carry. Anything else is dropped. */
export const RANKING_FLAGS = ["no_filing", "dilution", "going_concern", "reverse_split", "listing_notice", "halted", "low_float", "sub_dollar", "micro_cap"];

export interface RankingsBudget {
  /** Entries kept per section. */
  maxPerSection: number;
  /** Size of each section's entries. */
  maxSectionBytes: number;
  /** Source URLs kept per entry. */
  maxUrls: number;
  /** Characters of evidence text kept per entry, not counting the URLs. */
  maxEvidenceChars: number;
  /** Characters of market context (price, volume, as-of time) kept per entry. */
  maxMarketChars: number;
}

export interface MemoryBudget {
  maxEntries: number;
  maxBytes: number;
}

/** The files an agent maintains for itself. A check after each run prunes them to these limits. */
export interface AgentMemory {
  /** Agent name, used in logs. */
  name: string;
  /** Folder holding the memory files. */
  dir: string;
  lessons: MemoryBudget;
  ledger: MemoryBudget & {
    /** Source field holding when the source was last used. Sources with the oldest value are pruned first. */
    timestampKey: string;
    /** Other lists in the ledger, with their entry limits. The first entries are pruned first. */
    trimmedLists?: Record<string, number>;
  };
  /** Pending topics. The topics changed longest ago are pruned first. */
  topics?: MemoryBudget;
  /** The sentiment snapshot. Within each section the weakest entries are pruned first. */
  rankings?: RankingsBudget;
}

export const RESEARCHER_MEMORY: AgentMemory = {
  name: RESEARCHER.name,
  dir: path.join(ROOT, "AGENTS", "generalized_world_event_researcher"),
  lessons: { maxEntries: 10, maxBytes: 3 * 1024 },
  ledger: { maxEntries: 30, maxBytes: 10 * 1024, timestampKey: "checked_at", trimmedLists: { ideas_to_try: 8 } },
  topics: { maxEntries: 30, maxBytes: 10 * 1024 },
};

export const SENTIMENT_MEMORY: AgentMemory = {
  name: SENTIMENT_RESEARCHER.name,
  dir: path.join(ROOT, "AGENTS", "stock_market_sentiment_researcher"),
  lessons: { maxEntries: 10, maxBytes: 3 * 1024 },
  ledger: { maxEntries: 30, maxBytes: 10 * 1024, timestampKey: "last_success", trimmedLists: { ideas_to_try: 8 } },
  rankings: { maxPerSection: 8, maxSectionBytes: 6 * 1024, maxUrls: 2, maxEvidenceChars: 200, maxMarketChars: 120 },
};
