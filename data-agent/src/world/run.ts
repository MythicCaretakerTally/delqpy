// free signals: https://194-242-56-10.sslip.io/m/gh
import { WORLD_AGENT, WORLD_AGENT_DIR, WORLD_DIR_NAME, WORLD_MODEL, WORLD_SCHEMA_FILE, WORLD_VARIANT } from "../config.ts";
import { baseDeps, recoverAgent, runCycle } from "../cycle.ts";
import type { AgentDef, CycleDeps } from "../cycle.ts";
import { applyWorldReport, describeWorldApply } from "../db/world.ts";
import { sessionAt } from "../schedule.ts";
import { worldKickoffMessage, worldWrapUpMessage } from "./kickoff.ts";
import { checkTopics } from "./topics.ts";

export const worldDef: AgentDef = {
  label: "world",
  agent: WORLD_AGENT,
  dirName: WORLD_DIR_NAME,
  mainFile: "trending-topics.json",
  model: WORLD_MODEL,
  variant: WORLD_VARIANT,
  kickoff: ({ now, runId, previous, ledgerSources, lessons }) => worldKickoffMessage({ now, runId, session: sessionAt(now), previous, ledgerSources, lessons }),
  wrapUp: worldWrapUpMessage,
  check: (text, input) => checkTopics(text, input),
  afterSave: (text, now, deps) => (deps.db ? describeWorldApply(applyWorldReport(deps.db, text, now)) : undefined),
};

export const worldDeps: CycleDeps = { ...baseDeps, agentDir: WORLD_AGENT_DIR, schemaFile: WORLD_SCHEMA_FILE };

export const runWorldCycle = (signal: AbortSignal, deps: CycleDeps = worldDeps): Promise<void> => runCycle(worldDef, signal, deps);

export const recoverWorld = (agentDir: string = WORLD_AGENT_DIR): Promise<void> => recoverAgent(worldDef, agentDir);
