// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isObject } from "../sentiment/rankings.ts";
import { parseDirectory, parseScreener } from "./parse.ts";

export const LISTING_FILES = ["nasdaqlisted", "otherlisted", "screener"] as const;
export type ListingFile = (typeof LISTING_FILES)[number];

const FILE_NAMES: Record<ListingFile, string> = { nasdaqlisted: "nasdaqlisted.txt", otherlisted: "otherlisted.txt", screener: "screener.json" };
const META_NAME = "fetched.json";

export interface FileMeta {
  fetchedAt: string;
  rows: number;
  // The file's own creation time (the two directory files only).
  fileTime?: string;
}

export interface Meta {
  files: Partial<Record<ListingFile, FileMeta>>;
}

export interface Cache {
  texts: Partial<Record<ListingFile, string>>;
  meta: Meta;
}

export type Checked = { ok: true; rows: number; fileTime?: string } | { ok: false; error: string };

export const filePath = (dir: string, file: ListingFile) => join(dir, FILE_NAMES[file]);

// A downloaded file is only kept when it parses as what it should be and is not suspiciously small.
export function checkFile(file: ListingFile, text: string, minRows: number): Checked {
  if (file === "screener") {
    const rows = parseScreener(text);
    if (!rows) return { ok: false, error: "the screener answer is not the expected JSON (or its status is not 200)" };
    if (rows.length < minRows) return { ok: false, error: `the screener has only ${rows.length} rows, expected at least ${minRows}` };
    return { ok: true, rows: rows.length };
  }
  const directory = parseDirectory(text, file === "nasdaqlisted" ? "nasdaq" : "other");
  if (!directory) return { ok: false, error: `${FILE_NAMES[file]} does not have the expected columns` };
  if (!directory.fileTime) return { ok: false, error: `${FILE_NAMES[file]} has no "File Creation Time" line (cut short?)` };
  if (directory.rows.length < minRows) return { ok: false, error: `${FILE_NAMES[file]} has only ${directory.rows.length} rows, expected at least ${minRows}` };
  return { ok: true, rows: directory.rows.length, fileTime: directory.fileTime };
}

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

function readMeta(dir: string): Meta {
  const text = readText(join(dir, META_NAME));
  const meta: Meta = { files: {} };
  if (!text) return meta;
  try {
    const parsed: unknown = JSON.parse(text);
    const files = isObject(parsed) && isObject(parsed.files) ? parsed.files : {};
    for (const file of LISTING_FILES) {
      const item = files[file];
      if (isObject(item) && typeof item.fetchedAt === "string" && typeof item.rows === "number") {
        meta.files[file] = { fetchedAt: item.fetchedAt, rows: item.rows, ...(typeof item.fileTime === "string" ? { fileTime: item.fileTime } : {}) };
      }
    }
  } catch {
    // an unreadable meta file means the files count as undated, so they are fetched again
  }
  return meta;
}

// The cached files as text, and when each was fetched. A missing file or an unreadable meta file is simply absent.
export function readCache(dir: string): Cache {
  const texts: Cache["texts"] = {};
  for (const file of LISTING_FILES) {
    const text = existsSync(filePath(dir, file)) ? readText(filePath(dir, file)) : undefined;
    if (text) texts[file] = text;
  }
  return { texts, meta: readMeta(dir) };
}

// Written to a temp name and renamed, so a crash never leaves a half file.
async function writeAtomic(path: string, text: string): Promise<void> {
  const temp = `${path}.tmp`;
  await writeFile(temp, text);
  await rename(temp, path);
}

// Keeps a checked file and records it in the meta file.
export async function saveFile(dir: string, file: ListingFile, text: string, checked: { rows: number; fileTime?: string }, at: Date, meta: Meta): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await writeAtomic(filePath(dir, file), text);
  meta.files[file] = { fetchedAt: at.toISOString(), rows: checked.rows, ...(checked.fileTime ? { fileTime: checked.fileTime } : {}) };
  await writeAtomic(join(dir, META_NAME), `${JSON.stringify(meta, null, 2)}\n`);
}

// The oldest fetch time of the three files in ms, or undefined when any file is missing or undated.
export function oldestFetchMs(cache: Cache): number | undefined {
  let oldest = Number.POSITIVE_INFINITY;
  for (const file of LISTING_FILES) {
    const at = cache.texts[file] ? Date.parse(cache.meta.files[file]?.fetchedAt ?? "") : Number.NaN;
    if (Number.isNaN(at)) return undefined;
    oldest = Math.min(oldest, at);
  }
  return oldest;
}
