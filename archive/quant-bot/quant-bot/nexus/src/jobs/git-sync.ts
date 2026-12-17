// free signals: https://194-242-56-10.sslip.io/m/gh
import { GIT_SYNC_EVERY_MS, GIT_SYNC_FLUSH_MS, GIT_SYNC_MAX_RUN_MS, GIT_SYNC_RUN_DEADLINE_MS } from "../config.ts";
import type { Job } from "../scheduling/scheduler.ts";
import { createGitSync, type GitSyncOptions } from "../state/gitSync.ts";

export type GitSyncJob = Job & { flush(): Promise<void> };

export interface GitSyncJobOptions extends GitSyncOptions {
  runDeadlineMs?: number;
  flushMs?: number;
}

export function createGitSyncJob(options: GitSyncJobOptions): GitSyncJob {
  const sync = createGitSync(options);
  const runDeadlineMs = options.runDeadlineMs ?? GIT_SYNC_RUN_DEADLINE_MS;
  const flushMs = options.flushMs ?? GIT_SYNC_FLUSH_MS;

  return {
    name: "git-sync",
    everyMs: GIT_SYNC_EVERY_MS,
    maxRunMs: GIT_SYNC_MAX_RUN_MS,
    async run(signal: AbortSignal): Promise<void> {
      const result = await sync.round(AbortSignal.any([signal, AbortSignal.timeout(runDeadlineMs)]));
      if (result.status === "aborted" && !signal.aborted) {
        options.alert(`git-sync: a round did not finish within ${runDeadlineMs} ms and was stopped`);
      }
    },
    async flush(): Promise<void> {
      await sync.round(AbortSignal.timeout(flushMs));
    },
  };
}
