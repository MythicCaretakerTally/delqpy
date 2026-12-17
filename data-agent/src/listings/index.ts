// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { LISTINGS_DIR, LISTINGS_MIN_ROWS, LISTINGS_URLS } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { pushLog } from "../logging/logs.ts";
import { checkFile, LISTING_FILES, oldestFetchMs, readCache, saveFile } from "./cache.ts";
import type { Cache, ListingFile } from "./cache.ts";
import { download } from "./fetch.ts";
import type { FetchFn } from "./fetch.ts";
import { normalizeSymbol, parseDirectory, parseScreener } from "./parse.ts";

export interface ListingEntry {
  symbol: string;
  company: string;
  // The security name as the directory writes it, kept so nothing is lost by cleaning.
  rawName: string;
  exchange: string;
  etf: boolean;
  // Nasdaq-listed stocks only, from nasdaqlisted.txt: "Global Select", "Global Market" or "Capital Market", and the financial status ("normal", "deficient", ...).
  tier: string | null;
  status: string | null;
  // From the screener; null when it has none (ETFs, warrants and some stocks have no sector).
  sector: string | null;
  industry: string | null;
  country: string | null;
}

export interface RefreshDeps {
  dir: string;
  fetchFn?: FetchFn;
  now?: () => Date;
  signal?: AbortSignal;
  minRows?: number;
  retryWaitsMs?: readonly number[];
}

export interface RefreshResult {
  updated: ListingFile[];
  failed: { file: ListingFile; error: string }[];
  aborted: boolean;
}

const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const hours = (ms: number) => `${Math.max(0, Math.round(ms / 3_600_000))} h`;

// One entry per directory symbol (a symbol in both directory files keeps the Nasdaq entry), with the screener's sector and industry joined on the normalized symbol.
export function buildIndex(texts: Cache["texts"]): Map<string, ListingEntry> {
  const index = new Map<string, ListingEntry>();
  const sectors = new Map((texts.screener ? (parseScreener(texts.screener) ?? []) : []).map((row) => [row.symbol, row]));
  for (const [file, kind] of [["nasdaqlisted", "nasdaq"], ["otherlisted", "other"]] as const) {
    const text = texts[file];
    for (const row of (text ? parseDirectory(text, kind)?.rows : undefined) ?? []) {
      if (index.has(row.symbol)) continue;
      const extra = sectors.get(row.symbol);
      index.set(row.symbol, { ...row, sector: extra?.sector ?? null, industry: extra?.industry ?? null, country: extra?.country ?? null });
    }
  }
  return index;
}

// Downloads the three files, keeps each one that checks out (atomically) and leaves the cached copy of any that does not. It reports; it never throws and sends nothing to Slack.
export async function refreshListings(deps: RefreshDeps): Promise<RefreshResult> {
  const { dir, fetchFn, signal, minRows = LISTINGS_MIN_ROWS, retryWaitsMs } = deps;
  const now = deps.now ?? (() => new Date());
  const result: RefreshResult = { updated: [], failed: [], aborted: false };
  const cache = readCache(dir);
  const downloads = await Promise.all(
    LISTING_FILES.map(async (file) => ({ file, got: await download(LISTINGS_URLS[file], { fetchFn, signal, retryWaitsMs, json: file === "screener" }) })),
  );
  for (const { file, got } of downloads) {
    if (!got.ok) {
      if (got.aborted) result.aborted = true;
      else result.failed.push({ file, error: got.error });
      continue;
    }
    const checked = checkFile(file, got.text, minRows);
    if (!checked.ok) {
      result.failed.push({ file, error: checked.error });
      continue;
    }
    try {
      await saveFile(dir, file, got.text, checked, now(), cache.meta);
      result.updated.push(file);
    } catch (err) {
      result.failed.push({ file, error: `could not save the file: ${errorText(err)}` });
    }
  }
  return result;
}

// What the lists say about symbols, loaded from the cache folder. Used by the CLI and by the job below.
export function loadListings(dir: string = LISTINGS_DIR) {
  const cache = readCache(dir);
  const index = buildIndex(cache.texts);
  return { cache, size: index.size, lookup: (symbol: string): ListingEntry | undefined => index.get(normalizeSymbol(symbol)) };
}

export interface ListingsDeps {
  dir?: string;
  fetchFn?: FetchFn;
  now?: () => Date;
  minRows?: number;
  downloadRetryWaitsMs?: readonly number[];
}

// The symbol lists in memory, loaded from the cache folder when the job is created, so lookup() works at once. The scheduler calls refresh() when it is
// due (see listingsRules in src/scheduler/rules.ts for when): it downloads the files, keeps each one that checks out and rebuilds the lookup. A failed
// file keeps its cached copy, and lookup() always serves whatever the cache holds, however old. refresh() reports "failed" when any file did not update.
export function createListingsJob(deps: ListingsDeps = {}) {
  const dir = deps.dir ?? LISTINGS_DIR;
  const now = deps.now ?? (() => new Date());
  let index = new Map<string, ListingEntry>();
  let cache: Cache = { texts: {}, meta: { files: {} } };
  let version = 0;

  const reload = () => {
    cache = readCache(dir);
    index = buildIndex(cache.texts);
    version++;
  };
  reload();

  return {
    async refresh(signal?: AbortSignal): Promise<"done" | "failed"> {
      const startedMs = now().getTime();
      let result: RefreshResult;
      try {
        result = await refreshListings({ dir, fetchFn: deps.fetchFn, now, signal, minRows: deps.minRows, retryWaitsMs: deps.downloadRetryWaitsMs });
      } catch (err) {
        pushError(`listings refresh crashed: ${errorText(err)}`);
        return "failed";
      }
      if (result.aborted) return "failed";
      if (result.updated.length) reload();
      const endMs = now().getTime();
      if (result.failed.length === 0) {
        const files = LISTING_FILES.map((file) => cache.meta.files[file]);
        const directoryRows = (files[0]?.rows ?? 0) + (files[1]?.rows ?? 0);
        const dated = [files[0]?.fileTime, files[1]?.fileTime].filter(Boolean).join(" and ");
        pushLog(`listings refreshed: directory ${directoryRows.toLocaleString("en-US")} rows${dated ? ` (files dated ${dated})` : ""}, screener ${(files[2]?.rows ?? 0).toLocaleString("en-US")} rows | ${Math.round((endMs - startedMs) / 1000)} s`);
        return "done";
      }
      const age = (file: ListingFile) => {
        const at = Date.parse(cache.meta.files[file]?.fetchedAt ?? "");
        return cache.texts[file] && !Number.isNaN(at) ? `cached copy kept, ${hours(endMs - at)} old` : "no cached copy";
      };
      pushError(`listings refresh problem (${result.updated.length} of ${LISTING_FILES.length} files updated, it will be tried again): ${result.failed.map((item) => `${item.file}: ${item.error} (${age(item.file)})`).join("; ")}`);
      return "failed";
    },
    // The oldest fetch time of the three cached files, or undefined when a file is missing or undated. The schedule uses it for the first entry.
    oldestFetchMs: (): number | undefined => oldestFetchMs(cache),
    lookup: (symbol: string): ListingEntry | undefined => index.get(normalizeSymbol(symbol)),
    size: (): number => index.size,
    // Goes up every time the index is rebuilt from the cache files (at creation and after a refresh that updated a file), so a reader can tell the lists changed.
    version: (): number => version,
    // True once the index holds symbols.
    ready: (): boolean => index.size > 0,
  };
}
