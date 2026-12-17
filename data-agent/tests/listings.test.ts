// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { LISTINGS_URLS } from "../src/config.ts";
import { checkFile, LISTING_FILES, oldestFetchMs, readCache, saveFile } from "../src/listings/cache.ts";
import type { ListingFile, Meta } from "../src/listings/cache.ts";
import { download } from "../src/listings/fetch.ts";
import type { FetchFn } from "../src/listings/fetch.ts";
import { buildIndex, createListingsJob, loadListings, refreshListings } from "../src/listings/index.ts";
import { cleanName, normalizeSymbol, parseDirectory, parseScreener } from "../src/listings/parse.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

let sink: Sink;
before(async () => {
  sink = await startSink();
});
after(() => sink.close());

const fixture = (name: string) => readFileSync(new URL(`./fixtures/listings/${name}`, import.meta.url), "utf8");
const NASDAQ = fixture("nasdaqlisted.txt");
const OTHER = fixture("otherlisted.txt");
const SCREENER = fixture("screener.json");
const TEXTS: Record<ListingFile, string> = { nasdaqlisted: NASDAQ, otherlisted: OTHER, screener: SCREENER };
const MIN = 5;
const withoutTrailer = (text: string) => text.replace(/File Creation Time[^\r\n]*\r?\n/, "");

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "listings-test-"));
  dirs.push(dir);
  return join(dir, "listings");
};
after(() => {
  for (const dir of dirs) rmSync(dir.replace(/[/\\]listings$/, ""), { recursive: true, force: true });
});

// ---- parsing

test("the Nasdaq directory is read by header names: test symbols dropped, the trailer's time kept, every row on Nasdaq", () => {
  const directory = parseDirectory(NASDAQ, "nasdaq")!;
  assert.ok(directory);
  assert.equal(directory.fileTime, "2026-11-06 21:31");
  assert.equal(directory.testIssues, 1);
  const symbols = directory.rows.map((row) => row.symbol);
  assert.ok(symbols.includes("NVDA") && !symbols.includes("ZAZZT"));
  assert.ok(directory.rows.every((row) => row.exchange === "Nasdaq"));
  assert.deepEqual(directory.rows.find((row) => row.symbol === "NVDA"), { symbol: "NVDA", rawName: "NVIDIA Corporation - Common Stock", company: "NVIDIA Corporation", exchange: "Nasdaq", etf: false, tier: "Global Select", status: "normal" });
  assert.equal(directory.rows.find((row) => row.symbol === "AAAP")?.etf, true);
});

test("the Nasdaq directory gives the listing tier and the financial status as words, and an unknown letter is kept as it is", () => {
  const rows = parseDirectory(NASDAQ, "nasdaq")!.rows;
  const by = (symbol: string) => rows.find((row) => row.symbol === symbol)!;
  assert.deepEqual([by("NVDA").tier, by("AMTX").tier, by("LABT").tier], ["Global Select", "Global Market", "Capital Market"]);
  assert.deepEqual([by("AACG").status, by("AAME").status, by("AGRZ").status, by("NVDA").status], ["deficient", "delinquent", "deficient and delinquent", "normal"]);
  const header = "Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares";
  const synthetic = [header, "AAA|A Co - Common Stock|Q|N|Q|100|N|N", "BBB|B Co - Common Stock|S|N|K|100|N|N", "CCC|C Co - Common Stock|X|N|Z|100|N|N", "DDD|D Co - Common Stock||N||100|N|N", "File Creation Time: 1106202621:31|||||||", ""].join("\n");
  const got = parseDirectory(synthetic, "nasdaq")!.rows.map((row) => [row.tier, row.status]);
  assert.deepEqual(got, [["Global Select", "bankrupt"], ["Capital Market", "deficient, delinquent and bankrupt"], ["X", "Z"], [null, null]]);
});

test("the other directory has no tier or status, and a Nasdaq file without those two columns still parses", () => {
  assert.ok(parseDirectory(OTHER, "other")!.rows.every((row) => row.tier === null && row.status === null));
  const bare = "Symbol|Security Name|Test Issue|ETF\nNVDA|NVIDIA Corporation - Common Stock|N|N\nFile Creation Time: 1106202621:31|||||||\n";
  assert.deepEqual(parseDirectory(bare, "nasdaq")!.rows.map((row) => [row.symbol, row.tier, row.status]), [["NVDA", null, null]]);
});

test("the other directory maps every exchange letter, keeps an unknown letter as it is, and drops test symbols", () => {
  const directory = parseDirectory(OTHER, "other")!;
  assert.equal(directory.fileTime, "2026-11-06 21:31");
  const exchange = (symbol: string) => directory.rows.find((row) => row.symbol === symbol)?.exchange;
  assert.equal(exchange("JPM"), "NYSE");
  assert.equal(exchange("ACCS"), "NYSE American");
  assert.equal(exchange("AAA"), "NYSE Arca");
  assert.equal(exchange("AAAA"), "Cboe BZX");
  assert.equal(exchange("CECO"), "FINRA");
  assert.ok(!directory.rows.some((row) => /TEST|ZEXIT/.test(row.symbol)), "test symbols are dropped");
  assert.ok(directory.testIssues >= 1);

  const header = "ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol";
  const synthetic = `${header}\nIEXX|Some IEX Company Common Stock|V|IEXX|N|100|N|IEXX\nCHIC|Some Chicago Company Common Stock|M|CHIC|N|100|N|CHIC\nWEIRD|Odd Company|Q|WEIRD|N|100|N|WEIRD\nFile Creation Time: 1106202621:31||\n`;
  const rows = parseDirectory(synthetic, "other")!.rows;
  assert.deepEqual(rows.map((row) => row.exchange), ["IEX", "Chicago Stock Exchange", "Q"]);
});

test("class shares and preferreds are normalized to the directory's own form", () => {
  const symbols = parseDirectory(OTHER, "other")!.rows.map((row) => row.symbol);
  assert.ok(symbols.includes("BRK.B") && symbols.includes("BF.B") && symbols.includes("ABR$D"));
  assert.equal(normalizeSymbol("BRK/B"), "BRK.B");
  assert.equal(normalizeSymbol("ABR^D"), "ABR$D");
  assert.equal(normalizeSymbol("  brk.b "), "BRK.B");
  assert.equal(normalizeSymbol("nvda"), "NVDA");
});

test("a file that is not a directory file, or has Windows line endings, is handled", () => {
  assert.equal(parseDirectory("not a directory file", "nasdaq"), undefined);
  assert.equal(parseDirectory("", "other"), undefined);
  assert.equal(parseDirectory(NASDAQ, "other"), undefined, "the wrong kind has the wrong columns");
  assert.ok(NASDAQ.includes("\r\n"), "the real files use Windows line endings");
  const unix = parseDirectory(NASDAQ.replaceAll("\r\n", "\n"), "nasdaq")!;
  assert.equal(unix.rows.length, parseDirectory(NASDAQ, "nasdaq")!.rows.length);
  assert.equal(unix.fileTime, "2026-11-06 21:31");
  assert.equal(parseDirectory(withoutTrailer(NASDAQ), "nasdaq")!.fileTime, undefined);
});

test("the share type is cut from the security name, whatever the file's style", () => {
  const cases: [string, string][] = [
    ["NVIDIA Corporation - Common Stock", "NVIDIA Corporation"],
    ["Applovin Corporation - Class A Common Stock", "Applovin Corporation"],
    ["Sandisk Corporation - Common Stock When-Issued", "Sandisk Corporation"],
    ["IREN Limited - Ordinary Shares", "IREN Limited"],
    ["JP Morgan Chase & Co. Common Stock", "JP Morgan Chase & Co."],
    ["Oklo Inc. Class A common stock", "Oklo Inc."],
    ["Berkshire Hathaway Inc. New Common Stock", "Berkshire Hathaway Inc."],
    ["Brown Forman Inc Class B Common Stock", "Brown Forman Inc"],
    ["Alcoa Corporation Common Stock ", "Alcoa Corporation"],
    ["Wendy's Company (The) - Common Stock", "Wendy's Company (The)"],
    ["Taiwan Fund American Depositary Shares, each representing two", "Taiwan Fund"],
    ["Pacer Barings CLO Market Flex ETF", "Pacer Barings CLO Market Flex ETF"],
    ["Coca-Cola Company", "Coca-Cola Company"],
    ["Common Stock", "Common Stock"],
  ];
  for (const [raw, expected] of cases) assert.equal(cleanName(raw), expected, raw);
});

test("the screener's rows give sector and industry, with empty ones as null, on normalized symbols", () => {
  const rows = parseScreener(SCREENER)!;
  const by = (symbol: string) => rows.find((row) => row.symbol === symbol);
  assert.deepEqual(by("NVDA"), { symbol: "NVDA", sector: "Technology", industry: "Semiconductors", country: "United States" });
  assert.deepEqual(by("BRK.B"), { symbol: "BRK.B", sector: null, industry: null, country: "United States" });
  assert.equal(by("IREN")?.country, "Australia");
  assert.equal(by("AAC")?.country, null, "a blank country is null");
  assert.ok(by("ABR$D"));
  assert.equal(parseScreener("nope"), undefined);
  assert.equal(parseScreener(JSON.stringify({ data: {}, status: { rCode: 200 } })), undefined);
  assert.equal(parseScreener(JSON.stringify({ data: { rows: [] }, status: { rCode: 503 } })), undefined);
  assert.deepEqual(parseScreener(JSON.stringify({ data: { rows: [{ symbol: "x", sector: " ", industry: "" }, { nosymbol: 1 }] }, status: { rCode: 200 } })), [{ symbol: "X", sector: null, industry: null, country: null }]);
});

test("the directory and the screener are joined on the normalized symbol", () => {
  const index = buildIndex(TEXTS);
  const nvda = index.get("NVDA")!;
  assert.deepEqual({ ...nvda }, { symbol: "NVDA", rawName: "NVIDIA Corporation - Common Stock", company: "NVIDIA Corporation", exchange: "Nasdaq", etf: false, tier: "Global Select", status: "normal", sector: "Technology", industry: "Semiconductors", country: "United States" });
  assert.deepEqual([index.get("JPM")?.tier, index.get("JPM")?.status], [null, null], "an NYSE-listed stock has neither");
  assert.equal(index.get("IREN")?.country, "Australia");
  assert.equal(index.get("AACG")?.status, "deficient");
  assert.equal(index.get("AACG")?.country, null, "no screener row means no country");
  assert.equal(index.get("JPM")?.exchange, "NYSE");
  assert.equal(index.get("JPM")?.sector, "Finance");
  assert.equal(index.get("BRK.B")?.sector, null, "the screener has no sector for it");
  assert.equal(index.get("AAAP")?.sector, null, "an ETF is not in the screener");
  assert.equal(index.get("AAAP")?.etf, true);
  assert.equal(index.has("AMPX.WS"), false, "a screener row without a directory row is not an entry");
  assert.equal(index.has("ZAZZT"), false);
  const alone = buildIndex({ nasdaqlisted: NASDAQ });
  assert.equal(alone.get("NVDA")?.sector, null);
  assert.equal(alone.get("NVDA")?.company, "NVIDIA Corporation");
  assert.equal(buildIndex({}).size, 0);
});

// ---- the files and the cache

test("a file is kept only when it is the right kind of file and big enough", () => {
  assert.deepEqual(checkFile("nasdaqlisted", NASDAQ, MIN), { ok: true, rows: parseDirectory(NASDAQ, "nasdaq")!.rows.length, fileTime: "2026-11-06 21:31" });
  assert.equal(checkFile("screener", SCREENER, MIN).ok, true);
  const small = checkFile("otherlisted", OTHER, 1000);
  assert.equal(small.ok, false);
  assert.match(small.ok ? "" : small.error, /only \d+ rows, expected at least 1000/);
  const cut = checkFile("nasdaqlisted", withoutTrailer(NASDAQ), MIN);
  assert.match(cut.ok ? "" : cut.error, /no "File Creation Time" line/);
  assert.match(checkFile("nasdaqlisted", "<html>blocked</html>", MIN).ok ? "" : "bad", /bad|expected columns/);
  assert.equal(checkFile("screener", "<html>blocked</html>", MIN).ok, false);
  assert.equal(checkFile("screener", JSON.stringify({ data: { rows: [] }, status: { rCode: 200 } }), MIN).ok, false);
  assert.equal(checkFile("screener", JSON.stringify({ data: { rows: [{ symbol: "A" }] }, status: { rCode: 429 } }), 0).ok, false);
});

test("saving writes the file and the meta atomically, and a crash on the way leaves the old file", async () => {
  const dir = tempDir();
  const meta: Meta = { files: {} };
  await saveFile(dir, "nasdaqlisted", NASDAQ, { rows: 9, fileTime: "2026-11-06 21:31" }, new Date("2026-11-07T10:00:00Z"), meta);
  assert.equal(readFileSync(join(dir, "nasdaqlisted.txt"), "utf8"), NASDAQ);
  assert.deepEqual(readCache(dir).meta.files.nasdaqlisted, { fetchedAt: "2026-11-07T10:00:00.000Z", rows: 9, fileTime: "2026-11-06 21:31" });
  assert.deepEqual(readdirSync(dir).sort(), ["fetched.json", "nasdaqlisted.txt"], "no temp files are left");

  mkdirSync(join(dir, "nasdaqlisted.txt.tmp"));
  await assert.rejects(saveFile(dir, "nasdaqlisted", "NEW CONTENT", { rows: 1 }, new Date("2026-11-08T10:00:00Z"), meta));
  assert.equal(readFileSync(join(dir, "nasdaqlisted.txt"), "utf8"), NASDAQ, "the old file is untouched");
  assert.equal(readCache(dir).meta.files.nasdaqlisted?.fetchedAt, "2026-11-07T10:00:00.000Z");
});

test("a missing folder, a missing file and a broken meta file read as an empty or undated cache", () => {
  const dir = tempDir();
  assert.deepEqual(readCache(dir), { texts: {}, meta: { files: {} } });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "screener.json"), SCREENER);
  writeFileSync(join(dir, "fetched.json"), "{not json");
  const cache = readCache(dir);
  assert.equal(cache.texts.screener, SCREENER);
  assert.deepEqual(cache.meta, { files: {} });
  assert.equal(oldestFetchMs(cache), undefined);
  assert.equal(loadListings(dir).lookup("NVDA"), undefined);
});

test("the oldest fetch time is only known when all three files are cached and dated", async () => {
  const dir = tempDir();
  const meta: Meta = { files: {} };
  await saveFile(dir, "nasdaqlisted", NASDAQ, { rows: 9 }, new Date("2026-11-07T10:00:00Z"), meta);
  await saveFile(dir, "otherlisted", OTHER, { rows: 9 }, new Date("2026-11-07T09:00:00Z"), meta);
  assert.equal(oldestFetchMs(readCache(dir)), undefined);
  await saveFile(dir, "screener", SCREENER, { rows: 9 }, new Date("2026-11-07T11:00:00Z"), meta);
  assert.equal(oldestFetchMs(readCache(dir)), Date.parse("2026-11-07T09:00:00Z"));
});

// ---- downloading

interface Fake {
  fn: FetchFn;
  calls: { file: ListingFile; headers: Record<string, string> }[];
  behave: Record<ListingFile, () => Response | Promise<Response>>;
}
function fakeFetch(): Fake {
  const fake: Fake = {
    calls: [],
    behave: {
      nasdaqlisted: () => new Response(NASDAQ),
      otherlisted: () => new Response(OTHER),
      screener: () => new Response(SCREENER),
    },
    fn: async (url, init) => {
      const file = LISTING_FILES.find((name) => LISTINGS_URLS[name] === url);
      assert.ok(file, `an unexpected URL was fetched: ${url}`);
      fake.calls.push({ file, headers: { ...(init?.headers as Record<string, string>) } });
      return fake.behave[file]();
    },
  };
  return fake;
}
const callsFor = (fake: Fake, file: ListingFile) => fake.calls.filter((call) => call.file === file).length;

test("a download sends a plain client name, asks for JSON only from the screener, and returns the text", async () => {
  const fake = fakeFetch();
  const directory = await download(LISTINGS_URLS.nasdaqlisted, { fetchFn: fake.fn, retryWaitsMs: [] });
  const screener = await download(LISTINGS_URLS.screener, { fetchFn: fake.fn, retryWaitsMs: [], json: true });
  assert.deepEqual(directory, { ok: true, text: NASDAQ });
  assert.equal(screener.ok, true);
  assert.deepEqual(fake.calls[0]?.headers, { "user-agent": "data-agent/1.0" });
  assert.deepEqual(fake.calls[1]?.headers, { "user-agent": "data-agent/1.0", accept: "application/json" });
  assert.doesNotMatch(JSON.stringify(fake.calls), /@|mozilla/i, "no email address and no browser impersonation");
});

test("a failed attempt is retried, an exhausted one reports the last failure, an empty body is a failure", async () => {
  const fake = fakeFetch();
  let n = 0;
  fake.behave.nasdaqlisted = () => {
    n++;
    if (n === 1) throw new TypeError("fetch failed");
    if (n === 2) return new Response("busy", { status: 503 });
    return new Response(NASDAQ);
  };
  assert.deepEqual(await download(LISTINGS_URLS.nasdaqlisted, { fetchFn: fake.fn, retryWaitsMs: [0, 0] }), { ok: true, text: NASDAQ });
  assert.equal(n, 3);

  fake.behave.otherlisted = () => new Response("down", { status: 503 });
  const failed = await download(LISTINGS_URLS.otherlisted, { fetchFn: fake.fn, retryWaitsMs: [0, 0] });
  assert.deepEqual(failed, { ok: false, error: "3 attempts failed, last failure: HTTP 503", aborted: false });
  assert.equal(callsFor(fake, "otherlisted"), 3);

  fake.behave.screener = () => new Response("   \n");
  const empty = await download(LISTINGS_URLS.screener, { fetchFn: fake.fn, retryWaitsMs: [0] });
  assert.deepEqual(empty, { ok: false, error: "2 attempts failed, last failure: empty body", aborted: false });
});

test("an abort ends a download at once and is flagged as an abort", async () => {
  const controller = new AbortController();
  const fake = fakeFetch();
  fake.behave.nasdaqlisted = () => new Promise<Response>(() => undefined);
  setTimeout(() => controller.abort(), 20);
  const stopped = await download(LISTINGS_URLS.nasdaqlisted, { fetchFn: (url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })), signal: controller.signal, retryWaitsMs: [0, 0] });
  assert.deepEqual(stopped, { ok: false, error: "stopped by shutdown", aborted: true });
  const already = await download(LISTINGS_URLS.nasdaqlisted, { fetchFn: fake.fn, signal: controller.signal });
  assert.equal(already.ok === false && already.aborted, true);
  assert.equal(fake.calls.length, 0);
});

test("a request that never answers is stopped by its timeout", async () => {
  const hang: FetchFn = (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timed out")), { once: true }));
  const result = await download(LISTINGS_URLS.nasdaqlisted, { fetchFn: hang, timeoutMs: 20, retryWaitsMs: [0] });
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.error, /2 attempts failed/);
});

// ---- refreshing

test("a refresh keeps every file that checks out and leaves the cached copy of one that does not", async () => {
  const dir = tempDir();
  const fake = fakeFetch();
  const first = await refreshListings({ dir, fetchFn: fake.fn, now: () => new Date("2026-11-07T10:00:00Z"), minRows: MIN, retryWaitsMs: [] });
  assert.deepEqual(first, { updated: ["nasdaqlisted", "otherlisted", "screener"], failed: [], aborted: false });
  assert.equal(readFileSync(join(dir, "screener.json"), "utf8"), SCREENER);

  fake.behave.screener = () => new Response("<html>rate limited</html>");
  fake.behave.otherlisted = () => new Response("down", { status: 500 });
  const second = await refreshListings({ dir, fetchFn: fake.fn, now: () => new Date("2026-11-08T10:00:00Z"), minRows: MIN, retryWaitsMs: [] });
  assert.deepEqual(second.updated, ["nasdaqlisted"]);
  assert.deepEqual(second.failed.map((item) => item.file).sort(), ["otherlisted", "screener"]);
  assert.equal(readFileSync(join(dir, "screener.json"), "utf8"), SCREENER);
  const meta = readCache(dir).meta.files;
  assert.equal(meta.nasdaqlisted?.fetchedAt, "2026-11-08T10:00:00.000Z");
  assert.equal(meta.screener?.fetchedAt, "2026-11-07T10:00:00.000Z");
  assert.equal(meta.otherlisted?.fetchedAt, "2026-11-07T10:00:00.000Z");
});

test("a download below the row minimum is refused", async () => {
  const dir = tempDir();
  const result = await refreshListings({ dir, fetchFn: fakeFetch().fn, minRows: 3000, retryWaitsMs: [] });
  assert.deepEqual(result.updated, []);
  assert.equal(result.failed.length, 3);
  assert.match(result.failed[0]!.error, /expected at least 3000/);
  assert.equal(existsSync(join(dir, "nasdaqlisted.txt")), false);
});

// ---- the job: loads the cache when created, refresh() is what the scheduler calls (when it is due is tested with the other schedule rules)

const HOUR = 60 * 60_000;
const T0 = Date.parse("2026-11-07T10:00:00Z");

function jobSetup(options: { dir?: string; fake?: Fake; start?: number } = {}) {
  const dir = options.dir ?? tempDir();
  const fake = options.fake ?? fakeFetch();
  const state = { clock: options.start ?? T0 };
  const job = createListingsJob({ dir, fetchFn: fake.fn, now: () => new Date(state.clock), minRows: MIN, downloadRetryWaitsMs: [] });
  const refresh = async (advanceMs = 0, signal?: AbortSignal) => {
    state.clock += advanceMs;
    const result = await job.refresh(signal);
    await sink.settle();
    return result;
  };
  return { dir, fake, state, job, refresh };
}
const errorsWith = (word: string) => sink.errors().filter((line) => line.includes(word));
const fetches = (fake: Fake) => fake.calls.length;

test("with no cache nothing is loaded; refresh downloads the three files, logs one line, and the symbols can be looked up", async () => {
  const { dir, fake, job, refresh } = jobSetup();
  assert.deepEqual([job.ready(), job.size(), job.lookup("NVDA")], [false, 0, undefined]);
  assert.equal(job.oldestFetchMs(), undefined);
  const before = sink.logs().length;
  assert.equal(await refresh(), "done");
  assert.equal(fetches(fake), 3);
  assert.deepEqual(readdirSync(dir).sort(), ["fetched.json", "nasdaqlisted.txt", "otherlisted.txt", "screener.json"]);
  assert.equal(job.lookup("NVDA")?.sector, "Technology");
  assert.equal(job.lookup("nvda")?.company, "NVIDIA Corporation");
  assert.equal(job.lookup("BRK/B")?.symbol, "BRK.B");
  assert.equal(job.lookup("NOSUCH"), undefined);
  assert.ok(job.size() > 10);
  assert.equal(job.oldestFetchMs(), T0);
  const rows = parseDirectory(NASDAQ, "nasdaq")!.rows.length + parseDirectory(OTHER, "other")!.rows.length;
  assert.ok(sink.logs().slice(before).some((line) => line === `listings refreshed: directory ${rows} rows (files dated 2026-11-06 21:31 and 2026-11-06 21:31), screener ${parseScreener(SCREENER)!.length} rows | 0 s`));
  assert.equal(errorsWith("listings").length, 0);
});

test("a cache from an earlier run is loaded when the job is created, so lookups work at once", async () => {
  const first = jobSetup();
  await first.refresh();
  const second = jobSetup({ dir: first.dir, start: T0 + 10 * HOUR });
  assert.equal(second.job.ready(), true);
  assert.equal(second.job.lookup("NVDA")?.sector, "Technology");
  assert.equal(second.job.oldestFetchMs(), T0);
  assert.equal(fetches(second.fake), 0, "creating the job fetches nothing");
});

test("version() goes up when the index is rebuilt from new files, and ready() is true once symbols are loaded", async () => {
  const { job, refresh, fake } = jobSetup();
  assert.deepEqual([job.version(), job.ready()], [1, false], "one load at creation, of an empty cache");
  await refresh();
  assert.deepEqual([job.version(), job.ready()], [2, true]);
  fake.behave.screener = () => new Response("down", { status: 500 });
  assert.equal(await refresh(24 * HOUR), "failed");
  assert.equal(job.version(), 3, "the directory files were refreshed, so the index was rebuilt");
  fake.behave.nasdaqlisted = () => new Response("down", { status: 500 });
  fake.behave.otherlisted = () => new Response("down", { status: 500 });
  assert.equal(await refresh(HOUR), "failed");
  assert.equal(job.version(), 3, "a refresh that updated no file leaves the version alone");
});

test("when only the screener fails the directory still updates: company and exchange work, sector is unknown, and one error says what happened", async () => {
  const { fake, job, refresh } = jobSetup();
  fake.behave.screener = () => new Response("<html>blocked</html>");
  const before = sink.errors().length;
  assert.equal(await refresh(), "failed");
  assert.equal(job.lookup("NVDA")?.company, "NVIDIA Corporation");
  assert.equal(job.lookup("NVDA")?.exchange, "Nasdaq");
  assert.equal(job.lookup("NVDA")?.sector, null);
  const messages = sink.errors().slice(before).filter((line) => line.includes("listings refresh problem"));
  assert.equal(messages.length, 1);
  assert.match(messages[0] ?? "", /2 of 3 files updated, it will be tried again\): screener: the screener answer is not the expected JSON \(or its status is not 200\) \(no cached copy\)/);
});

test("a failed refresh keeps the cached copy and says how old it is", async () => {
  const { fake, job, refresh } = jobSetup();
  await refresh();
  fake.behave.screener = () => new Response("down", { status: 500 });
  assert.equal(await refresh(26 * HOUR), "failed");
  const last = errorsWith("listings refresh problem").at(-1) ?? "";
  assert.match(last, /screener: 1 attempts failed, last failure: HTTP 500 \(cached copy kept, 26 h old\)/);
  assert.equal(job.lookup("NVDA")?.sector, "Technology", "the old screener copy keeps serving sector");
  fake.behave.screener = () => new Response(SCREENER);
  assert.equal(await refresh(HOUR), "done");
});

test("a shutdown stops a download in flight without an error and leaves the cache as it was", async () => {
  const { dir, state, job } = jobSetup();
  const controller = new AbortController();
  const hanging: FetchFn = (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
  const stoppable = createListingsJob({ dir, fetchFn: hanging, now: () => new Date(state.clock), minRows: MIN, downloadRetryWaitsMs: [0, 0] });
  const before = sink.errors().length;
  setTimeout(() => controller.abort(), 20);
  assert.equal(await stoppable.refresh(controller.signal), "failed");
  await sink.settle();
  assert.equal(sink.errors().length, before);
  assert.deepEqual(existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".tmp")) : [], []);
  assert.equal(job.size(), 0);
});

test("a file that cannot be saved is reported and the refresh fails", async () => {
  const crashing = jobSetup();
  const bad = createListingsJob({ dir: "/dev/null/not-a-folder", fetchFn: crashing.fake.fn, now: () => new Date(crashing.state.clock), minRows: MIN, downloadRetryWaitsMs: [] });
  assert.equal(await bad.refresh(), "failed");
  await sink.settle();
  assert.ok(errorsWith("listings refresh problem").some((line) => line.includes("could not save the file")));
});
