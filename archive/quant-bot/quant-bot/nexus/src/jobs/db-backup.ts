import { DB_BACKUP_EVERY_MS, DB_BACKUP_MAX_RUN_MS, DB_BACKUP_PREFIX } from "../config.ts";
import { removeTempFiles, type DatabaseBackup } from "../db/backup.ts";
import type { Job } from "../scheduling/scheduler.ts";
import { uploadToR2, type R2SettingsResult } from "../storage/r2.ts";

export interface DbBackupJobOptions {
  backup: DatabaseBackup;
  dir: string;
  getSettings: () => R2SettingsResult;
  alert: (message: string) => void;
  notice: (message: string) => void;
  upload?: typeof uploadToR2;
  now?: () => Date;
  timing?: { retryWaitsMs?: readonly number[]; requestTimeoutMs?: number };
}

// nexus-db/<date>/nexus-<date>T<time>.db.gz, in UTC. The date folder is created by the first upload of the day.
export function backupKey(now: Date): { key: string; stamp: string } {
  const iso = now.toISOString();
  const stamp = iso.slice(0, 19).replaceAll(":", "-");
  return { key: `${DB_BACKUP_PREFIX}/${iso.slice(0, 10)}/nexus-${stamp}.db.gz`, stamp };
}

const size = (bytes: number): string => (bytes < 1_048_576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`);

export function createDbBackupJob(options: DbBackupJobOptions): Job {
  const upload = options.upload ?? uploadToR2;
  const now = options.now ?? (() => new Date());
  let lastBackedUp: number | null = null;

  return {
    name: "db-backup",
    everyMs: DB_BACKUP_EVERY_MS,
    maxRunMs: DB_BACKUP_MAX_RUN_MS,
    async run(signal: AbortSignal): Promise<void> {
      const settings = options.getSettings();
      if (!settings.ok) {
        options.alert(`db-backup: ${settings.reason}`);
        return;
      }
      const marker = options.backup.marker();
      if (marker === lastBackedUp) return;

      const { key, stamp } = backupKey(now());
      try {
        const snapshot = await options.backup.snapshot(options.dir, stamp, signal);
        const result = await upload({ settings: settings.settings, key, file: snapshot, signal, ...options.timing });
        if (!result.ok) {
          if (!signal.aborted) options.alert(`db-backup: upload of ${key} failed: ${result.error}`);
          return;
        }
        lastBackedUp = marker;
        options.notice(`[nexus] db-backup: uploaded ${key} (${size(snapshot.sourceBytes)}, ${size(snapshot.size)} gzipped)`);
      } catch (error) {
        if (signal.aborted) return;
        const code = (error as NodeJS.ErrnoException).code;
        options.alert(`db-backup: could not make the backup: ${code ? `${code}: ` : ""}${error instanceof Error ? error.message : "unknown error"}`);
      } finally {
        await removeTempFiles(options.dir);
      }
    },
  };
}
