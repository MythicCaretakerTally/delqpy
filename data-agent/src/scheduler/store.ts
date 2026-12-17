// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { copyFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pushError } from "../logging/errors.ts";
import { isObject } from "../sentiment/rankings.ts";

export type StoredEntry = Record<string, unknown>;
export type StoredData = Record<string, StoredEntry>;

const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

// The schedule file: one object keyed by job name. The whole file is held in memory and every change is applied there at once and written to disk
// in the background (atomically: temp file, then rename). The loop calls refreshIfChanged() every second, which costs one stat and parses the file
// only when it changed, so a hand edit is picked up within a second. A write first adopts any hand edit made to the entries it is not itself changing.
export function createScheduleStore(file: string) {
  let data: StoredData = {};
  let known: string | undefined;
  let queue: Promise<void> = Promise.resolve();
  let pending = 0;
  const dirty = new Set<string>();

  const signature = (): string | undefined => {
    try {
      const stat = statSync(file);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return undefined;
    }
  };

  // The file as an object of objects, undefined when it is missing, and an Error when it is not what it should be.
  function parseFile(): StoredData | undefined | Error {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isObject(parsed)) return new Error("the schedule file is not a JSON object");
      const result: StoredData = {};
      for (const [name, entry] of Object.entries(parsed)) {
        if (!isObject(entry)) return new Error(`the schedule entry "${name}" is not a JSON object`);
        result[name] = { ...entry };
      }
      return result;
    } catch (err) {
      return new Error(`the schedule file is not valid JSON: ${errorText(err)}`);
    }
  }

  async function write(): Promise<void> {
    try {
      if (signature() !== known) {
        const disk = parseFile();
        if (disk && !(disk instanceof Error)) for (const [name, entry] of Object.entries(disk)) if (!dirty.has(name)) data[name] = entry;
      }
      dirty.clear();
      mkdirSync(dirname(file), { recursive: true });
      const temp = `${file}.tmp`;
      await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`);
      await rename(temp, file);
      known = signature();
    } catch (err) {
      pushError(`the schedule file could not be written: ${errorText(err)}`);
    }
  }

  function enqueueWrite(): void {
    pending++;
    queue = queue.then(write).finally(() => {
      pending--;
    });
  }

  return {
    // Reads the file at start. A file that cannot be read as a schedule is kept as <file>.bad and the schedule starts empty (every job gets its first entry).
    load(): void {
      known = signature();
      const parsed = parseFile();
      if (parsed instanceof Error) {
        try {
          copyFileSync(file, `${file}.bad`);
        } catch {
          // keeping a copy is a courtesy
        }
        pushError(`${parsed.message}; it was kept as ${file}.bad and every run time is rebuilt from the rules`);
        data = {};
        return;
      }
      data = parsed ?? {};
    },
    // Called every second. Takes in a hand edit; while writes are pending the memory is ahead of the file, so nothing is read then.
    // A file edited into something unreadable is reported once and replaced from memory.
    refreshIfChanged(): void {
      if (pending > 0) return;
      const now = signature();
      if (now === known) return;
      known = now;
      const parsed = parseFile();
      if (parsed instanceof Error) {
        pushError(`${parsed.message}; the schedule in memory is written over it`);
        enqueueWrite();
        return;
      }
      if (parsed) data = parsed;
    },
    get: (name: string): StoredEntry | undefined => data[name],
    names: (): string[] => Object.keys(data),
    // Merges the patch into the entry now and writes the file in the background.
    update(name: string, patch: StoredEntry): void {
      data[name] = { ...data[name], ...patch };
      dirty.add(name);
      enqueueWrite();
    },
    flush: (): Promise<void> => queue,
  };
}

export type ScheduleStore = ReturnType<typeof createScheduleStore>;
