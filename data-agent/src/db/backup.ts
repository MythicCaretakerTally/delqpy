// free signals: https://194-242-56-10.sslip.io/m/gh
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { R2_DB_BACKUP_PREFIX } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import type { UploadResult } from "../storage/common.ts";

const gzipAsync = promisify(gzip);

export interface BackupDeps {
  db: DatabaseSync;
  workDir: string;
  upload: (key: string, content: Buffer, signal?: AbortSignal) => Promise<UploadResult>;
  saveRecovery: (key: string, content: Buffer) => Promise<string>;
}

export type BackupOutcome =
  | { kind: "uploaded"; key: string; rawBytes: number; gzBytes: number }
  | { kind: "failed"; key: string; error: string; recoveryPath?: string; recoveryError?: string }
  | { kind: "aborted"; key: string };

const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const kb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KB`;

// database/data-agent-db/<UTC date>/<UTC time>.sqlite.gz, the same date and time folders as the run archives.
export function backupKey(at: Date): string {
  const iso = at.toISOString();
  return `${R2_DB_BACKUP_PREFIX}/${iso.slice(0, 10)}/${iso.slice(11, 19).replaceAll(":", "-")}.sqlite.gz`;
}

// A consistent snapshot (not a file copy: the database runs in write-ahead mode), checked, gzipped and uploaded.
// Every step is asynchronous, so the service's loop and the agent runs are never held up. Throws when the snapshot cannot be made.
export async function backupDatabase(deps: BackupDeps, at: Date, signal?: AbortSignal): Promise<BackupOutcome> {
  const key = backupKey(at);
  const snapshot = join(deps.workDir, `backup-${at.getTime()}.sqlite.tmp`);
  let gz: Buffer;
  let rawBytes: number;
  try {
    await backup(deps.db, snapshot);
    const copy = new DatabaseSync(snapshot, { readOnly: true });
    try {
      const check = copy.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
      if (check?.quick_check !== "ok") throw new Error(`the snapshot failed its integrity check: ${String(check?.quick_check)}`);
    } finally {
      copy.close();
    }
    const raw = await readFile(snapshot);
    rawBytes = raw.length;
    gz = await gzipAsync(raw, { level: 9 });
  } finally {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(`${snapshot}${suffix}`, { force: true });
  }

  const result = await deps.upload(key, gz, signal);
  if (result.ok) return { kind: "uploaded", key, rawBytes, gzBytes: gz.length };
  if (signal?.aborted) return { kind: "aborted", key };
  try {
    return { kind: "failed", key, error: result.error, recoveryPath: await deps.saveRecovery(key, gz) };
  } catch (err) {
    return { kind: "failed", key, error: result.error, recoveryError: errorText(err) };
  }
}

// The backup run the scheduler starts at each slot (and at the first start after a missed one). It backs up when the database changed since the last backup
// that worked (a start counts as changed, so the first run after it always backs up). A failure is reported and the next slot tries again.
export function createBackupRunner(deps: BackupDeps) {
  let backedUpChanges = -1;
  const changes = () => Number((deps.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);

  return {
    async run(at: Date, signal?: AbortSignal): Promise<"done"> {
      const seen = changes();
      if (seen === backedUpChanges) return "done";
      try {
        const outcome = await backupDatabase(deps, at, signal);
        if (outcome.kind === "uploaded") {
          backedUpChanges = seen;
          pushLog(`database backup uploaded: ${outcome.key} | ${kb(outcome.gzBytes)} (${kb(outcome.rawBytes)} raw)`);
        } else if (outcome.kind === "failed") {
          const saved = outcome.recoveryPath ? ` | Saved to recovery: ${outcome.recoveryPath}` : ` | NOT saved anywhere (recovery write failed: ${outcome.recoveryError ?? "unknown"})`;
          pushError(`database backup failed: R2 upload of ${outcome.key}: ${outcome.error}${saved}`);
        }
      } catch (err) {
        pushError(`database backup could not be made: ${errorText(err)}`);
      }
      return "done";
    },
  };
}
