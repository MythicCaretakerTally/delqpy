// free signals: https://194-242-56-10.sslip.io/m/gh
import { SCHEMA_FILE, SENTIMENT_AGENT, SENTIMENT_AGENT_DIR, SENTIMENT_MODEL, SENTIMENT_VARIANT } from "../config.ts";
import { baseDeps, recoverAgent, runCycle, waitForUploads } from "../cycle.ts";
import type { AgentDef, CycleDeps } from "../cycle.ts";
import { applySentimentReport, describeApply } from "../db/sentiment.ts";
import { sessionAt } from "../schedule.ts";
import { kickoffMessage, wrapUpMessage } from "./kickoff.ts";
import { checkRankings, countKinds } from "./rankings.ts";

export type { CycleDeps };
export { waitForUploads };

export const sentimentDef: AgentDef = {
  label: "sentiment",
  agent: SENTIMENT_AGENT,
  dirName: "stock_market_sentiment_researcher",
  mainFile: "sentiment-rankings.json",
  model: SENTIMENT_MODEL,
  variant: SENTIMENT_VARIANT,
  kickoff: ({ now, runId, previous, ledgerSources, lessons, blocked }) =>
    kickoffMessage({
      now,
      runId,
      session: sessionAt(now),
      lastCompletedAt: typeof previous?.as_of === "string" ? previous.as_of : undefined,
      ...countKinds(previous),
      ledgerSources,
      lessons,
      blocked,
    }),
  listBlocked: true,
  wrapUp: wrapUpMessage,
  check: (text, input) => checkRankings(text, input),
  afterSave: (text, now, deps) => (deps.db ? describeApply(applySentimentReport(deps.db, text, now)) : undefined),
};

export const defaultDeps: CycleDeps = { ...baseDeps, agentDir: SENTIMENT_AGENT_DIR, schemaFile: SCHEMA_FILE };

export const runSentimentCycle = (signal: AbortSignal, deps: CycleDeps = defaultDeps): Promise<void> => runCycle(sentimentDef, signal, deps);

export const recoverSnapshot = (agentDir: string = SENTIMENT_AGENT_DIR): Promise<void> => recoverAgent(sentimentDef, agentDir);
