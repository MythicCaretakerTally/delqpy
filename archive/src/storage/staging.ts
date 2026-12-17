import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config.ts";
import type { FlowFolders, StagingArea } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { errorScope, stamp } from "./workspace.ts";

export interface IndexEntry {
  /** Counts up from 1 and never repeats, even after entries are removed. */
  seq: number;
  /** When the report was staged. */
  time: string;
  /** The task that wrote the report. */
  agent: string;
  /** Name of the report's file in the staging folder. */
  file: string;
  /** Where the report is archived in R2. */
  key: string;
}

export interface Bookmark {
  /** The last entry already used in a report. 0 when none was. */
  seq: number;
  /** When the report that used it was written. */
  at: string | null;
}

export interface StagedReport {
  /** File name in the staging folder. */
  name: string;
  agent: string;
  key: string;
  text: string;
}

export interface Pending {
  /** Entries after the bookmark that are within the lookback, oldest first. */
  entries: IndexEntry[];
  bookmark: Bookmark;
}

const chains = new Map<string, Promise<unknown>>();

/** Everything that reads or changes a staging area runs one at a time, so a report added while a report writer works is never lost. */
function locked<T>(area: StagingArea, job: () => Promise<T>): Promise<T> {
  const next = (chains.get(area.indexFile) ?? Promise.resolve()).then(job, job);
  chains.set(area.indexFile, next.catch(() => {}));
  return next;
}

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, text);
  await rename(`${file}.tmp`, file);
}

function isEntry(value: unknown): value is IndexEntry {
  const entry = value as Partial<IndexEntry> | null;
  return (
    typeof entry === "object" && entry !== null && Number.isInteger(entry.seq) &&
    typeof entry.time === "string" && typeof entry.agent === "string" && typeof entry.file === "string" && typeof entry.key === "string"
  );
}

/** A missing or empty index has no entries. */
async function readIndex(area: StagingArea): Promise<IndexEntry[]> {
  const entries: IndexEntry[] = [];
  for (const line of ((await readIfExists(area.indexFile)) ?? "").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry: unknown = JSON.parse(line);
      if (isEntry(entry)) entries.push(entry);
    } catch {
      // A damaged line is skipped, it must not hide the others.
    }
  }
  return entries.sort((a, b) => a.seq - b.seq);
}

async function writeIndex(area: StagingArea, entries: IndexEntry[]): Promise<void> {
  await writeAtomic(area.indexFile, entries.map((entry) => JSON.stringify(entry) + "\n").join(""));
}

/** A missing or empty bookmark means nothing was used yet. One that exists but is damaged is an error, so reports are never used twice by accident. */
async function readBookmark(area: StagingArea): Promise<Bookmark> {
  const raw = await readIfExists(area.bookmarkFile);
  if (raw === undefined || !raw.trim()) return { seq: 0, at: null };

  const rel = path.relative(ROOT, area.bookmarkFile);
  let data: Partial<Bookmark> | null;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${rel} is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const seq = data?.seq;
  const at = data?.at ?? null;
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0 || (at !== null && typeof at !== "string")) {
    throw new Error(`${rel} is not a valid bookmark, it must look like {"seq": 0, "at": null}`);
  }
  return { seq, at };
}

/**
 * Puts a report in the staging folder and notes it in the index. The file is renamed into place only when it is complete,
 * and noted only after that, so a report writer never sees half of it.
 */
export function addToStaging(area: StagingArea, report: StagedReport): Promise<void> {
  return locked(area, async () => {
    await mkdir(area.dir, { recursive: true });
    const file = path.join(area.dir, report.name);
    await writeFile(`${file}.tmp`, report.text);
    await rename(`${file}.tmp`, file);

    const [entries, bookmark] = await Promise.all([readIndex(area), readBookmark(area)]);
    const seq = Math.max(bookmark.seq, ...entries.map((entry) => entry.seq)) + 1;
    const others = entries.filter((entry) => entry.file !== report.name);
    await writeIndex(area, [...others, { seq, time: new Date().toISOString(), agent: report.agent, file: report.name, key: report.key }]);
  });
}

/** Copies a report into a staging area under its own name. A failure is reported and never stops the flow. */
export async function copyToStaging(flow: FlowFolders, area: StagingArea, label: string, startedAt: Date, key: string, text: string): Promise<void> {
  try {
    const { date, time } = stamp(startedAt);
    await addToStaging(area, { name: `${date}_${time}_${label}.txt`, agent: flow.task.name, key, text });
  } catch (err) {
    pushError(`${errorScope(flow)}: could not copy the report to staging: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** What a report can still be written from: entries after the bookmark that are not older than the lookback, oldest first. Changes nothing. */
export function readPending(area: StagingArea, now: Date, lookbackMs: number): Promise<Pending> {
  return locked(area, async () => {
    const [entries, bookmark] = await Promise.all([readIndex(area), readBookmark(area)]);
    const cutoff = now.getTime() - lookbackMs;
    return { bookmark, entries: entries.filter((entry) => entry.seq > bookmark.seq && Date.parse(entry.time) >= cutoff) };
  });
}

/**
 * Deletes what can never be used: entries already used (a crash left them behind), entries older than the lookback, and files that no entry
 * notes (or leftover .tmp files) older than the lookback. Returns how many files it deleted.
 */
export function sweepStaging(area: StagingArea, now: Date, lookbackMs: number): Promise<number> {
  return locked(area, async () => {
    const cutoff = now.getTime() - lookbackMs;
    const [entries, bookmark] = await Promise.all([readIndex(area), readBookmark(area)]);
    const gone = entries.filter((entry) => entry.seq <= bookmark.seq || !(Date.parse(entry.time) >= cutoff));
    for (const entry of gone) await rm(path.join(area.dir, entry.file), { force: true });
    const kept = entries.filter((entry) => !gone.includes(entry));
    if (gone.length) await writeIndex(area, kept);

    let removed = gone.length;
    const known = new Set(kept.map((entry) => entry.file));
    let names: string[] = [];
    try {
      names = await readdir(area.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    for (const name of names) {
      if (known.has(name)) continue;
      const file = path.join(area.dir, name);
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile() || info.mtimeMs >= cutoff) continue;
      await rm(file, { force: true });
      removed++;
    }
    return removed;
  });
}

/**
 * Marks every entry up to `seq` as used. The bookmark moves first, so a crash cannot make the next report use them again,
 * then their files are deleted and they are dropped from the index. Reports staged after `seq` are not touched.
 */
export function consumeStaging(area: StagingArea, seq: number, at: string): Promise<void> {
  return locked(area, async () => {
    const [entries, previous] = await Promise.all([readIndex(area), readBookmark(area)]);
    const bookmark: Bookmark = { seq: Math.max(seq, previous.seq), at };
    await writeAtomic(area.bookmarkFile, JSON.stringify(bookmark, null, 2) + "\n");
    for (const entry of entries) {
      if (entry.seq <= bookmark.seq) await rm(path.join(area.dir, entry.file), { force: true });
    }
    await writeIndex(area, entries.filter((entry) => entry.seq > bookmark.seq));
  });
}
