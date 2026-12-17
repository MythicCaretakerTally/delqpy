// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { readFileSync } from "node:fs";
import { readFile, rm, stat, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { BLOCKED_LIST_MAX } from "./config.ts";
import { blockedSymbols } from "./db/stocks.ts";
import type { BlockedList } from "./db/stocks.ts";
import { pushError } from "./logging/errors.ts";
import { pushLog } from "./logging/logs.ts";
import { DEFAULT_TIMERS, deleteSession, exportSessionText, runSession, startServer } from "./opencode.ts";
import type { OpencodeServer, SessionInput, SessionOutcome, SessionTimers } from "./opencode.ts";
import { archiveRun, childSessionIds } from "./sentiment/archive.ts";
import type { ArchiveFile } from "./sentiment/archive.ts";
import { runIdFor } from "./sentiment/kickoff.ts";
import { createValidator, parseRankings } from "./sentiment/rankings.ts";
import type { CheckInput, JsonObject } from "./sentiment/rankings.ts";
import type { UploadResult } from "./storage/common.ts";
import { uploadToR2 } from "./storage/r2.ts";
import { saveToRecovery } from "./storage/recovery.ts";

export interface CycleDeps {
  now: () => Date;
  agentDir: string;
  schemaFile: string;
  timers: SessionTimers;
  startServer: () => Promise<OpencodeServer>;
  runSession: (server: OpencodeServer, input: SessionInput, signal: AbortSignal, timers: SessionTimers) => Promise<SessionOutcome>;
  exportSession: (sessionId: string) => Promise<string>;
  deleteSession: (sessionId: string) => Promise<void>;
  upload: (key: string, text: string, signal?: AbortSignal) => Promise<UploadResult>;
  saveRecovery: (key: string, text: string) => Promise<string>;
  db?: DatabaseSync;
}

export const baseDeps = {
  now: () => new Date(),
  timers: DEFAULT_TIMERS,
  startServer,
  runSession,
  exportSession: exportSessionText,
  deleteSession,
  upload: (key: string, text: string, signal?: AbortSignal) => uploadToR2(key, text, signal),
  saveRecovery: (key: string, text: string) => saveToRecovery(key, text),
};

export interface KickoffContext {
  now: Date;
  runId: string;
  previous: JsonObject | undefined;
  ledgerSources: number | undefined;
  lessons: number | undefined;
  // The tickers the database refuses (see blockedSymbols). Only read for an agent whose def has listBlocked; undefined when it was not read or could not be.
  blocked: BlockedList | undefined;
}

export interface AgentCheckInput extends CheckInput {
  collectedAt: Date;
}

export type CheckVerdict = { ok: true; text: string; summary: string } | { ok: false; reason: string };

// What differs between the researchers; the cycle itself is the same for all of them.
export interface AgentDef {
  label: string;
  agent: string;
  dirName: string;
  mainFile: string;
  model: { providerID: string; modelID: string };
  variant: string;
  kickoff: (context: KickoffContext) => string;
  // true: the cycle reads the blocked tickers and hands them to the kickoff (the sentiment researcher); the others never touch that table.
  listBlocked?: boolean;
  wrapUp: () => string;
  check: (text: string | undefined, input: AgentCheckInput) => CheckVerdict;
  afterSave?: (text: string, now: Date, deps: CycleDeps) => string | undefined;
}

const archives = new Set<Promise<void>>();
export const waitForUploads = () => Promise.allSettled([...archives]);

const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

const filesIn = (def: AgentDef, dir: string) => ({
  main: join(dir, def.mainFile),
  prev: join(dir, `${def.mainFile}.prev`),
  ledger: join(dir, "source-ledger.json"),
  lessons: join(dir, "lessons-learned.json"),
});

// A missing database is already reported at start, so that is silent; a read that fails is one pushError. Neither stops the run.
function readBlocked(def: AgentDef, deps: CycleDeps, now: Date): BlockedList | undefined {
  if (!def.listBlocked || !deps.db) return undefined;
  try {
    return blockedSymbols(deps.db, now, BLOCKED_LIST_MAX);
  } catch (err) {
    pushError(`blocked list could not be read for the ${def.label} run: ${errorText(err)}`);
    return undefined;
  }
}

const checks = new Map<string, ReturnType<typeof loadChecks>>();

function loadChecks(schemaFile: string) {
  const schema = JSON.parse(readFileSync(schemaFile, "utf8")) as { [key: string]: unknown };
  return { schema, validate: createValidator(schema) };
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await writeFile(`${file}.tmp`, text);
  await rename(`${file}.tmp`, file);
}

async function listLength(file: string, pick: (data: unknown) => unknown): Promise<number | undefined> {
  try {
    const text = await readOptional(file);
    const list = text === undefined ? undefined : pick(JSON.parse(text));
    return Array.isArray(list) ? list.length : undefined;
  } catch {
    return undefined;
  }
}

async function restore(files: ReturnType<typeof filesIn>, previousText: string | undefined): Promise<void> {
  if (previousText === undefined) await rm(files.main, { force: true });
  else await writeAtomic(files.main, previousText);
  await rm(files.prev, { force: true });
}

export async function recoverAgent(def: AgentDef, agentDir: string): Promise<void> {
  const files = filesIn(def, agentDir);
  const leftover = await readOptional(files.prev);
  if (leftover === undefined) return;
  await restore(files, leftover);
  pushError(`a previous ${def.label} run did not finish: its last good ${def.mainFile} was restored`);
}

// Main session first, then each sub-agent session it names. A failure is reported and marks the export as incomplete.
export async function exportAll(deps: Pick<CycleDeps, "exportSession">, sessionId: string): Promise<{ files: ArchiveFile[]; failed: boolean }> {
  let failed = false;
  const fail = (what: string, err: unknown) => {
    failed = true;
    pushError(`session export failed (${what}): ${errorText(err)} | Session: ${sessionId}`);
  };
  let main: string;
  try {
    main = await deps.exportSession(sessionId);
  } catch (err) {
    fail("main session", err);
    return { files: [], failed };
  }
  const files: ArchiveFile[] = [{ name: "session.json", text: main }];
  const children = await Promise.all(
    childSessionIds(main).map(async (id, index) => {
      try {
        return { name: `subagent-${index + 1}.json`, text: await deps.exportSession(id) };
      } catch (err) {
        fail(`sub-agent session ${id}`, err);
        return undefined;
      }
    }),
  );
  for (const child of children) if (child) files.push(child);
  return { files, failed };
}

async function modifiedAt(file: string, fallback: Date): Promise<Date> {
  try {
    return (await stat(file)).mtime;
  } catch {
    return fallback;
  }
}

export async function runCycle(def: AgentDef, signal: AbortSignal, deps: CycleDeps): Promise<void> {
  const startedAt = deps.now();
  const runId = runIdFor(startedAt);
  const files = filesIn(def, deps.agentDir);
  if (!checks.has(deps.schemaFile)) checks.set(deps.schemaFile, loadChecks(deps.schemaFile));
  const { schema, validate } = checks.get(deps.schemaFile)!;

  const previousText = await readOptional(files.main);
  if (previousText !== undefined) await writeFile(files.prev, previousText);
  const previous: JsonObject | undefined = previousText === undefined ? undefined : parseRankings(previousText);

  let server: OpencodeServer | undefined;
  let outcome: SessionOutcome | undefined;
  let raw: { main?: string; ledger?: string; lessons?: string } = {};
  let exported: { files: ArchiveFile[]; failed: boolean } = { files: [], failed: false };
  try {
    const kickoff = def.kickoff({
      now: startedAt,
      runId,
      previous,
      ledgerSources: await listLength(files.ledger, (data) => (data as { sources?: unknown }).sources),
      lessons: await listLength(files.lessons, (data) => data),
      blocked: readBlocked(def, deps, startedAt),
    });
    server = await deps.startServer();
    const input: SessionInput = { title: `${def.label} ${runId}`, agent: def.agent, model: def.model, variant: def.variant, kickoff, wrapUp: def.wrapUp() };
    outcome = await deps.runSession(server, input, signal, deps.timers);
    raw = { main: await readOptional(files.main), ledger: await readOptional(files.ledger), lessons: await readOptional(files.lessons) };
    exported = await exportAll(deps, outcome.sessionId);
  } catch (err) {
    pushError(`${def.label} run ${runId} failed: ${errorText(err)}`);
  } finally {
    await server?.stop().catch((err: unknown) => pushError(`opencode server could not be stopped: ${errorText(err)}`));
  }

  let published = raw.main;
  try {
    const interrupted = outcome?.how === "interrupted";
    const cutShort = outcome === undefined || outcome.how !== "finished" || outcome.wrapUpSent;
    const text = await readOptional(files.main);
    const verdict: CheckVerdict = interrupted
      ? { ok: false, reason: "interrupted by shutdown" }
      : def.check(text, { runId, previous, cutShort, schema, validate, collectedAt: await modifiedAt(files.main, deps.now()) });
    const minutes = Math.round((deps.now().getTime() - startedAt.getTime()) / 60_000);
    if (verdict.ok) {
      await writeAtomic(files.main, verdict.text);
      await rm(files.prev, { force: true });
      published = verdict.text;
      let dbNote = "";
      try {
        dbNote = def.afterSave?.(verdict.text, deps.now(), deps) ?? "";
      } catch (err) {
        pushError(`${def.label} run ${runId} saved, but the database write failed: ${errorText(err)}`);
      }
      pushLog(`${def.label} run ${runId} saved: ${verdict.summary}${dbNote ? ` | ${dbNote}` : ""} | ${minutes} min${outcome?.wrapUpSent ? ", wrap-up sent" : ""}${outcome?.how === "aborted" ? ", aborted" : ""}`);
    } else {
      await restore(files, previousText);
      const detail = `${def.label} run ${runId} discarded: ${verdict.reason}${outcome?.error ? ` | Agent error: ${outcome.error}` : ""} (previous snapshot kept) | ${minutes} min`;
      if (interrupted) pushLog(detail);
      else pushError(detail);
    }
  } catch (err) {
    pushError(`${def.label} run ${runId} could not finish its checks: ${errorText(err)}`);
    await restore(files, previousText).catch((restoreErr: unknown) => pushError(`snapshot could not be restored: ${errorText(restoreErr)}`));
  }

  if (!outcome) return;
  const memory: ArchiveFile[] = [
    { name: "lessons-learned.json", text: raw.lessons },
    { name: def.mainFile, text: published },
    { name: "source-ledger.json", text: raw.ledger },
  ].flatMap((file) => (file.text === undefined ? [] : [{ name: file.name, text: file.text }]));
  const job: Promise<void> = archiveRun(deps, { runId, startedAt, sessionId: outcome.sessionId, files: memory, sessionFiles: exported.files, exportFailed: exported.failed, dirName: def.dirName }, signal)
    .catch((err: unknown) => pushError(`archive of run ${runId} crashed: ${errorText(err)}`))
    .finally(() => archives.delete(job));
  archives.add(job);
}
