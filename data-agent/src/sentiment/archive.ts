// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { R2_DATA_PREFIX, R2_SESSION_EXPORTS_PREFIX, SENTIMENT_DIR_NAME } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import type { UploadResult } from "../storage/common.ts";

export interface ArchiveFile {
  name: string;
  text: string;
}

export interface ArchiveDeps {
  upload: (key: string, text: string, signal?: AbortSignal) => Promise<UploadResult>;
  saveRecovery: (key: string, text: string) => Promise<string>;
  deleteSession: (sessionId: string) => Promise<void>;
}

export interface ArchiveJob {
  runId: string;
  startedAt: Date;
  sessionId: string;
  files: ArchiveFile[];
  sessionFiles: ArchiveFile[];
  exportFailed: boolean;
  dirName?: string;
}

type Placed =
  | { key: string; where: "r2" }
  | { key: string; where: "recovery"; path: string; error: string; shutdown: boolean }
  | { key: string; where: "lost"; error: string; recoveryError: string };

const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

export function runFolder(startedAt: Date): string {
  const iso = startedAt.toISOString();
  return `${iso.slice(0, 10)}/${iso.slice(11, 19).replaceAll(":", "-")}`;
}

export const dataKey = (startedAt: Date, name: string, dirName: string = SENTIMENT_DIR_NAME) => `${R2_DATA_PREFIX}/${dirName}/${runFolder(startedAt)}/${name}`;
export const sessionKey = (startedAt: Date, name: string, dirName: string = SENTIMENT_DIR_NAME) => `${R2_SESSION_EXPORTS_PREFIX}/${dirName}/${runFolder(startedAt)}/${name}`;

// Sub-agent sessions are separate sessions: the export of the main one only names them, in the task tool parts.
export function childSessionIds(exportText: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(exportText);
  } catch {
    return [];
  }
  const messages = (parsed as { messages?: { parts?: { type?: string; tool?: string; state?: { metadata?: { sessionId?: unknown } } }[] }[] } | null)?.messages;
  const ids = new Set<string>();
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const part of message.parts ?? []) {
      const id = part.type === "tool" && part.tool === "task" ? part.state?.metadata?.sessionId : undefined;
      if (typeof id === "string" && id) ids.add(id);
    }
  }
  return [...ids];
}

async function place(deps: ArchiveDeps, key: string, text: string, signal: AbortSignal | undefined): Promise<Placed> {
  let error = "stopped by shutdown before the upload started";
  if (!signal?.aborted) {
    try {
      const uploaded = await deps.upload(key, text, signal);
      if (uploaded.ok) return { key, where: "r2" };
      error = uploaded.error;
    } catch (err) {
      error = errorText(err);
    }
  }
  const shutdown = signal?.aborted === true;
  try {
    return { key, where: "recovery", path: await deps.saveRecovery(key, text), error, shutdown };
  } catch (err) {
    return { key, where: "lost", error, recoveryError: errorText(err) };
  }
}

// Uploads the run's files and session files at once. A file R2 does not take goes to recovery. The opencode session is deleted
// once everything in it is exported and every file is in R2 or in recovery; otherwise it is kept, because it may be the only copy.
export async function archiveRun(deps: ArchiveDeps, job: ArchiveJob, signal?: AbortSignal): Promise<void> {
  const items = [
    ...job.files.map((file) => ({ key: dataKey(job.startedAt, file.name, job.dirName), text: file.text })),
    ...job.sessionFiles.map((file) => ({ key: sessionKey(job.startedAt, file.name, job.dirName), text: file.text })),
  ];
  const placed = await Promise.all(items.map((item) => place(deps, item.key, item.text, signal)));
  const recovered = placed.filter((item) => item.where === "recovery");
  const lost = placed.filter((item) => item.where === "lost");
  const failures = [...recovered, ...lost].filter((item) => !(item.where === "recovery" && item.shutdown));
  const inR2 = placed.length - recovered.length - lost.length;

  if (failures.length) {
    const first = failures[0];
    const reason = first && "error" in first ? first.error : "unknown";
    const saved = recovered.map((item) => (item.where === "recovery" ? item.path : "")).filter(Boolean);
    pushError(
      `R2 upload failed for ${failures.length} of ${placed.length} files of run ${job.runId}: ${reason}${saved.length ? ` | Saved to recovery: ${saved.join(", ")}` : ""}${
        lost.length ? ` | NOT saved anywhere (recovery write failed: ${lost[0] && "recoveryError" in lost[0] ? lost[0].recoveryError : "unknown"}): ${lost.map((item) => item.key).join(", ")}` : ""
      }`,
    );
  }

  if (job.exportFailed || lost.length) {
    pushError(`opencode session ${job.sessionId} of run ${job.runId} was kept: ${job.exportFailed ? "an export failed" : "some files could not be saved anywhere"}`);
  } else {
    try {
      await deps.deleteSession(job.sessionId);
    } catch (err) {
      pushError(`opencode session ${job.sessionId} could not be deleted: ${errorText(err)}`);
    }
  }
  pushLog(`archived run ${job.runId}: ${inR2} of ${placed.length} files in R2${recovered.length ? `, ${recovered.length} in recovery` : ""}${lost.length ? `, ${lost.length} not saved` : ""}`);
}
