import { readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AGENT_MODELS, MODEL_CHECK_RETRY_WAITS_MS, REPORT_WRITER_1_HOUR, REPORT_WRITER_15_MINUTE, RESEARCHER, SENTIMENT_RESEARCHER, X_BREAKING_WRITER, modelFor,
} from "./config.ts";
import { pushError } from "./logging/errors.ts";
import { pushLog } from "./logging/logs.ts";
import { exec } from "./opencode.ts";
import { sleep } from "./storage/common.ts";

/**
 * ok: the model is there, and `offered` lists the thinking levels it has when that could be read. invalid: opencode says the model cannot be used, so
 * runs on it would fail. unchecked: opencode could not be asked.
 */
export type ModelCheck = { status: "ok"; offered?: string[] } | { status: "invalid"; message: string } | { status: "unchecked"; message: string };

type Listing = { ok: true; text: string } | { ok: false; detail: string };

/** What `opencode models <provider>` printed, or why it could not. It must go to a file, like the other opencode commands here. A good answer is remembered in `cache`. */
async function opencodeModels(provider: string, verbose: boolean, cache: Map<string, Listing>): Promise<Listing> {
  const cacheKey = `${provider}|${verbose}`;
  const known = cache.get(cacheKey);
  if (known) return known;
  const file = path.join(os.tmpdir(), `opencode-models-${process.pid}-${Date.now()}-${cache.size}.txt`);
  try {
    const result = await exec(["models", provider, ...(verbose ? ["--verbose"] : [])], file);
    const listing: Listing = result.ok ? { ok: true, text: await readFile(file, "utf8") } : { ok: false, detail: result.detail };
    if (listing.ok) cache.set(cacheKey, listing);
    return listing;
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    await rm(file, { force: true });
  }
}

/** The thinking levels a model offers, read from the verbose listing, which is each model's id on a line followed by its JSON. Undefined when that cannot be read. */
function variantsOf(listing: string, model: string): string[] | undefined {
  const lines = listing.split("\n");
  const start = lines.findIndex((line) => line.trim() === model);
  if (start < 0) return undefined;
  let json = "";
  for (let i = start + 1; i < lines.length; i++) {
    json += `${lines[i]}\n`;
    try {
      const parsed = JSON.parse(json) as { variants?: Record<string, unknown> };
      return Object.keys(parsed.variants ?? {});
    } catch {
      // Not the whole object yet.
    }
  }
  return undefined;
}

/**
 * Asks opencode whether `model` (provider/model) is available. A provider that is not connected or a model it does not list are definite problems.
 * If opencode itself cannot be asked it is tried again, and then reported as unchecked.
 */
export async function checkModel(model: string, cache: Map<string, Listing> = new Map()): Promise<ModelCheck> {
  const provider = model.split("/")[0];
  if (!model.includes("/") || !provider) return { status: "invalid", message: `the model "${model}" is not written as provider/model.` };

  let listed: Listing = { ok: false, detail: "" };
  for (let attempt = 0; attempt <= MODEL_CHECK_RETRY_WAITS_MS.length; attempt++) {
    if (attempt > 0) await sleep(MODEL_CHECK_RETRY_WAITS_MS[attempt - 1]);
    listed = await opencodeModels(provider, false, cache);
    if (listed.ok || /Provider not found/i.test(listed.detail)) break;
  }
  if (!listed.ok) {
    if (/Provider not found/i.test(listed.detail)) {
      return { status: "invalid", message: `the provider "${provider}" of the model ${model} is not connected in opencode. Connect it with "opencode auth login".` };
    }
    return { status: "unchecked", message: `opencode could not be asked about the model ${model}: ${listed.detail}` };
  }
  if (!listed.text.split("\n").some((line) => line.trim() === model)) {
    return { status: "invalid", message: `opencode does not offer the model ${model}. "opencode models ${provider}" lists the names it has.` };
  }

  const verbose = await opencodeModels(provider, true, cache);
  const offered = verbose.ok ? variantsOf(verbose.text, model) : undefined;
  return offered === undefined ? { status: "ok" } : { status: "ok", offered };
}

/** What one agent is set to, with the names of its flags for messages. */
export interface AgentSetup {
  agent: string;
  model: string;
  variant: string;
  flags: { model: string; thinking: string };
}

const AGENT_TASKS = [RESEARCHER, SENTIMENT_RESEARCHER, REPORT_WRITER_15_MINUTE, REPORT_WRITER_1_HOUR, X_BREAKING_WRITER];

/** The five agents as they are set in src/config.ts right now. */
export function currentSetups(): AgentSetup[] {
  return AGENT_TASKS.map((task) => ({ agent: task.name, ...modelFor(task), flags: AGENT_MODELS[task.name].flags }));
}

const listOf = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** One line saying what each agent runs on, grouping the agents that share a model and thinking level. */
export function describeModels(setups: AgentSetup[] = currentSetups()): string {
  const groups = new Map<string, { model: string; variant: string; agents: string[] }>();
  for (const setup of setups) {
    const key = `${setup.model}|${setup.variant}`;
    const group = groups.get(key) ?? { model: setup.model, variant: setup.variant, agents: [] };
    group.agents.push(setup.agent);
    groups.set(key, group);
  }
  return `Models: ${[...groups.values()].map((group) => `${group.model} (${group.variant}) for ${listOf(group.agents)}`).join("; ")}`;
}

/**
 * Checks every agent's model, each model once. Returns false, after sending ONE error that lists every problem and the flag to fix, when any agent's model
 * cannot be used: the service should stop, because those runs would fail. If opencode could not be asked, or a model does not offer a thinking level
 * (opencode does not refuse an unknown level, the run may just not get it), the service starts anyway with that in the same kind of error.
 */
export async function verifyAssignments(setups: AgentSetup[]): Promise<boolean> {
  const cache = new Map<string, Listing>();
  const fatal: string[] = [];
  const soft: string[] = [];
  for (const model of [...new Set(setups.map((setup) => setup.model))]) {
    const users = setups.filter((setup) => setup.model === model);
    const check = await checkModel(model, cache);
    if (check.status === "invalid") {
      fatal.push(`${users.map((setup) => setup.flags.model).join(", ")}: ${check.message}`);
    } else if (check.status === "unchecked") {
      soft.push(`${users.map((setup) => setup.flags.model).join(", ")}: ${check.message}`);
    } else if (check.offered) {
      for (const setup of users.filter((user) => !check.offered!.includes(user.variant))) {
        soft.push(`${setup.flags.thinking} is "${setup.variant}", which ${model} does not offer (it offers: ${check.offered.join(", ") || "none"}), so ${setup.agent} may not get it.`);
      }
    }
  }

  if (fatal.length) {
    pushError(`startup: the service did not start. Fix these in src/config.ts (or the opencode connection) and start it again:\n${[...fatal, ...soft].map((line) => `- ${line}`).join("\n")}`);
    return false;
  }
  if (soft.length) pushError(`startup: the service starts anyway, but check:\n${soft.map((line) => `- ${line}`).join("\n")}`);
  const notice = describeModels(setups);
  console.log(`[${new Date().toISOString()}] ${notice}`);
  pushLog(notice);
  return true;
}

/** Run once at startup, with the agents as they are set in src/config.ts. */
export const verifyModel = () => verifyAssignments(currentSetups());
