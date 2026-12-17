// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { SCHEDULE_FILE } from "../config.ts";
import { pushError } from "../logging/errors.ts";

export interface ScheduleEntry {
  runAt: string;
  lastCompletedAt?: string;
}

export type Schedule = Record<string, ScheduleEntry>;

/** Missing file is an empty schedule. Throws if the file exists but is invalid. */
export async function readSchedule(): Promise<Schedule> {
  let raw: string;
  try {
    raw = await readFile(SCHEDULE_FILE, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }

  const data: unknown = JSON.parse(raw);
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("schedule.json must be an object keyed by task name");
  }
  for (const [name, entry] of Object.entries(data)) {
    const runAt = (entry as { runAt?: unknown } | null)?.runAt;
    if (typeof runAt !== "string" || Number.isNaN(Date.parse(runAt))) {
      throw new Error(`schedule.json: invalid runAt for "${name}"`);
    }
  }
  return data as Schedule;
}

async function writeSchedule(schedule: Schedule): Promise<void> {
  await mkdir(path.dirname(SCHEDULE_FILE), { recursive: true });
  const tmp = `${SCHEDULE_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(schedule, null, 2) + "\n");
  await rename(tmp, SCHEDULE_FILE);
}

/** Updates run one at a time: two tasks finishing together would otherwise read the same file, write the same temp file and lose an entry. */
let queue: Promise<unknown> = Promise.resolve();

export function updateEntry(name: string, patch: ScheduleEntry): Promise<void> {
  const done = queue.then(() => applyUpdate(name, patch));
  queue = done.catch(() => undefined);
  return done;
}

async function applyUpdate(name: string, patch: ScheduleEntry): Promise<void> {
  let schedule: Schedule;
  try {
    schedule = await readSchedule();
  } catch (err) {
    pushError(`schedule (${name}): schedule.json unreadable at write time, rewriting it: ${err instanceof Error ? err.message : String(err)}`);
    schedule = {};
  }
  schedule[name] = { ...schedule[name], ...patch };
  await writeSchedule(schedule);
}
