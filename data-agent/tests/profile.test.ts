// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { DB_SCHEMA_FILE } from "../src/config.ts";
import { openDatabase } from "../src/db/database.ts";
import { applySentimentReport } from "../src/db/sentiment.ts";
import { buildIndex } from "../src/listings/index.ts";
import type { ListingEntry } from "../src/listings/index.ts";
import { createProfileJob } from "../src/profile/job.ts";
import { pendingProfiles, syncProfiles } from "../src/profile/store.ts";
import { startSink } from "./helpers/slackSink.ts";
import type { Sink } from "./helpers/slackSink.ts";

type Loose = any;

let sink: Sink;
before(async () => {
  sink = await startSink();
});
after(() => sink.close());

const fixture = (name: string) => readFileSync(new URL(`./fixtures/listings/${name}`, import.meta.url), "utf8");
const INDEX = buildIndex({ nasdaqlisted: fixture("nasdaqlisted.txt"), otherlisted: fixture("otherlisted.txt"), screener: fixture("screener.json") });
const lookup = (symbol: string): ListingEntry | undefined => INDEX.get(symbol.toUpperCase());

const memory = () => openDatabase(":memory:", DB_SCHEMA_FILE);
const all = (db: DatabaseSync, sql: string, ...args: any[]): Loose[] => (db.prepare(sql).all(...args) as Loose[]).map((row) => ({ ...row }));
const one = (db: DatabaseSync, sql: string, ...args: any[]): Loose => ({ ...(db.prepare(sql).get(...args) as Loose) });
const NOW = new Date("2026-11-07T15:00:00Z");
const LATER = new Date("2026-11-07T16:00:00Z");
const addStock = (db: DatabaseSync, symbol: string, createdAt = "2026-11-06T10:00:00Z") => db.prepare("INSERT INTO stocks (symbol, created_at, updated_at) VALUES (?, ?, ?)").run(symbol, createdAt, createdAt);
const profile = (db: DatabaseSync, symbol: string) => one(db, "SELECT company, exchange, sector, industry, country, listing_tier, listing_status, etf, updated_at FROM stocks WHERE symbol = ?", symbol);

// ---- the store

test("pendingProfiles lists the stocks with no company yet, oldest first", () => {
  const db = memory();
  addStock(db, "BBB", "2026-11-06T12:00:00Z");
  addStock(db, "AAA", "2026-11-06T12:00:00Z");
  addStock(db, "CCC", "2026-11-06T09:00:00Z");
  addStock(db, "DONE", "2026-11-06T08:00:00Z");
  db.exec("UPDATE stocks SET company = 'Done Inc.' WHERE symbol = 'DONE'");
  assert.deepEqual(pendingProfiles(db), ["CCC", "AAA", "BBB"]);
});

test("syncProfiles fills all eight columns from the lists and stamps updated_at", () => {
  const db = memory();
  addStock(db, "NVDA");
  addStock(db, "JPM");
  addStock(db, "AAAP");
  const result = syncProfiles(db, lookup, NOW);
  assert.deepEqual({ ...result }, { filled: 3, changed: 0, unchanged: 0, notFound: [], gone: 0 });
  assert.deepEqual(profile(db, "NVDA"), {
    company: "NVIDIA Corporation", exchange: "Nasdaq", sector: "Technology", industry: "Semiconductors", country: "United States",
    listing_tier: "Global Select", listing_status: "normal", etf: 0, updated_at: "2026-11-07T15:00:00Z",
  });
  assert.deepEqual(profile(db, "JPM"), {
    company: "JP Morgan Chase & Co.", exchange: "NYSE", sector: "Finance", industry: "Major Banks", country: "United States",
    listing_tier: null, listing_status: null, etf: 0, updated_at: "2026-11-07T15:00:00Z",
  });
  const etf = profile(db, "AAAP");
  assert.deepEqual([etf.etf, etf.sector, etf.industry, etf.country, etf.company], [1, null, null, null, "Pacer Barings CLO Market Flex ETF"]);
  assert.deepEqual(pendingProfiles(db), []);
});

test("a second sync with the same lists changes nothing, not even updated_at", () => {
  const db = memory();
  addStock(db, "NVDA");
  syncProfiles(db, lookup, NOW);
  const before = profile(db, "NVDA");
  const result = syncProfiles(db, lookup, LATER);
  assert.deepEqual({ ...result }, { filled: 0, changed: 0, unchanged: 1, notFound: [], gone: 0 });
  assert.deepEqual(profile(db, "NVDA"), before);
});

test("a value that changed in the lists is updated and updated_at moves; an unrelated stock is untouched", () => {
  const db = memory();
  addStock(db, "NVDA");
  addStock(db, "JPM");
  syncProfiles(db, lookup, NOW);
  const renamed = (symbol: string) => {
    const entry = lookup(symbol);
    return entry && symbol === "NVDA" ? { ...entry, company: "NVIDIA Corp.", status: "deficient" } : entry;
  };
  const result = syncProfiles(db, renamed, LATER);
  assert.deepEqual({ ...result }, { filled: 0, changed: 1, unchanged: 1, notFound: [], gone: 0 });
  assert.deepEqual([profile(db, "NVDA").company, profile(db, "NVDA").listing_status, profile(db, "NVDA").updated_at], ["NVIDIA Corp.", "deficient", "2026-11-07T16:00:00Z"]);
  assert.equal(profile(db, "JPM").updated_at, "2026-11-07T15:00:00Z");
});

test("a value the lists do not have never replaces one already stored", () => {
  const db = memory();
  addStock(db, "NVDA");
  syncProfiles(db, lookup, NOW);
  const withoutScreener = (symbol: string) => {
    const entry = lookup(symbol);
    return entry ? { ...entry, sector: null, industry: null, country: null } : undefined;
  };
  const result = syncProfiles(db, withoutScreener, LATER);
  assert.equal(result.unchanged, 1);
  assert.deepEqual([profile(db, "NVDA").sector, profile(db, "NVDA").industry, profile(db, "NVDA").country], ["Technology", "Semiconductors", "United States"]);
});

test("a symbol that is not in the lists stays empty and is reported; one that left the lists keeps its profile", () => {
  const db = memory();
  addStock(db, "NVDA");
  addStock(db, "NOSUCH");
  syncProfiles(db, lookup, NOW, ["NVDA"]);
  const result = syncProfiles(db, (symbol) => (symbol === "NVDA" ? undefined : lookup(symbol)), LATER);
  assert.deepEqual({ ...result }, { filled: 0, changed: 0, unchanged: 0, notFound: ["NOSUCH"], gone: 1 });
  assert.equal(profile(db, "NVDA").company, "NVIDIA Corporation");
  assert.deepEqual(profile(db, "NOSUCH").company, null);
  assert.deepEqual(pendingProfiles(db), ["NOSUCH"]);
});

test("a sync of given symbols touches only those, and ignores a symbol that has no row", () => {
  const db = memory();
  addStock(db, "NVDA");
  addStock(db, "JPM");
  const result = syncProfiles(db, lookup, NOW, ["JPM", "GONE"]);
  assert.equal(result.filled, 1);
  assert.equal(profile(db, "NVDA").company, null);
  assert.equal(profile(db, "JPM").company, "JP Morgan Chase & Co.");
});

test("if a write fails part way, nothing from that sync is kept", () => {
  const db = memory();
  addStock(db, "AAAP", "2026-11-06T09:00:00Z");
  addStock(db, "JPM", "2026-11-06T10:00:00Z");
  addStock(db, "NVDA", "2026-11-06T11:00:00Z");
  db.exec("CREATE TRIGGER stop_nvda BEFORE UPDATE ON stocks WHEN NEW.symbol = 'NVDA' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => syncProfiles(db, lookup, NOW), /boom/);
  assert.deepEqual(pendingProfiles(db).sort(), ["AAAP", "JPM", "NVDA"]);
});

test("the database refuses an etf value other than 0 or 1", () => {
  const db = memory();
  addStock(db, "NVDA");
  assert.throws(() => db.exec("UPDATE stocks SET etf = 2"), /CHECK/);
});

// ---- the job

interface Source {
  lookup: (symbol: string) => ListingEntry | undefined;
  version: () => number;
  ready: () => boolean;
}
function setup(symbols: string[] = []) {
  const db = memory();
  symbols.forEach((symbol, i) => addStock(db, symbol, `2026-11-06T10:0${i}:00Z`));
  const state = { clock: NOW.getTime(), version: 1, ready: true, entries: lookup as Source["lookup"], lookups: [] as string[] };
  const source: Source = {
    lookup: (symbol) => {
      state.lookups.push(symbol);
      return state.entries(symbol);
    },
    version: () => state.version,
    ready: () => state.ready,
  };
  const job = createProfileJob({ db, listings: source, now: () => new Date(state.clock), pollMs: 30_000 });
  const tick = async (advanceMs = 0) => {
    state.clock += advanceMs;
    job.tick(new Date(state.clock));
    await job.wait();
    await sink.settle();
  };
  return { db, state, job, tick };
}
const logsSince = (before: number) => sink.logs().slice(before);
const errorsSince = (before: number) => sink.errors().slice(before);

test("nothing happens until the lists are loaded", async () => {
  const { db, state, tick } = setup(["NVDA"]);
  state.ready = false;
  const before = sink.logs().length;
  await tick();
  await tick(60_000);
  assert.deepEqual(state.lookups, []);
  assert.equal(profile(db, "NVDA").company, null);
  assert.deepEqual(logsSince(before), []);
  state.ready = true;
  await tick(30_000);
  assert.equal(profile(db, "NVDA").company, "NVIDIA Corporation");
});

test("the first poll after a start profiles every stock and logs one line", async () => {
  const { db, tick } = setup(["NVDA", "JPM", "NOSUCH"]);
  const before = sink.logs().length;
  await tick();
  assert.equal(profile(db, "NVDA").company, "NVIDIA Corporation");
  assert.equal(profile(db, "JPM").exchange, "NYSE");
  assert.deepEqual(logsSince(before), ["stock profiles: 2 filled, 1 not in the lists (NOSUCH)"]);
});

test("it polls every 30 seconds, not sooner", async () => {
  const { db, state, tick } = setup(["NVDA"]);
  await tick();
  addStock(db, "JPM");
  await tick(29_000);
  assert.equal(profile(db, "JPM").company, null);
  await tick(1_000);
  assert.equal(profile(db, "JPM").company, "JP Morgan Chase & Co.");
  assert.equal(state.version, 1);
});

test("a new stock is filled at the next poll, while the stocks already profiled are not looked up again", async () => {
  const { db, state, tick } = setup(["NVDA"]);
  await tick();
  state.lookups.length = 0;
  addStock(db, "AAAP");
  const before = sink.logs().length;
  await tick(30_000);
  assert.deepEqual(state.lookups, ["AAAP"]);
  assert.deepEqual(logsSince(before), ["stock profiles: 1 filled"]);
});

test("a symbol that is not in the lists is not looked up again until the lists change, and then is", async () => {
  const { db, state, tick } = setup(["NOSUCH"]);
  await tick();
  state.lookups.length = 0;
  const before = sink.logs().length;
  await tick(30_000);
  await tick(30_000);
  assert.deepEqual(state.lookups, []);
  assert.deepEqual(logsSince(before), []);
  state.entries = (symbol) => (symbol === "NOSUCH" ? ({ ...lookup("NVDA")!, symbol: "NOSUCH", company: "No Such Company, Inc." } as ListingEntry) : lookup(symbol));
  state.version = 2;
  await tick(30_000);
  assert.equal(profile(db, "NOSUCH").company, "No Such Company, Inc.");
  assert.deepEqual(logsSince(before), ["stock profiles: 1 filled"]);
});

test("when the lists change, every stock is updated, and a name that changed is picked up", async () => {
  const { db, state, tick } = setup(["NVDA", "JPM"]);
  await tick();
  state.entries = (symbol) => {
    const entry = lookup(symbol);
    return entry && symbol === "JPM" ? { ...entry, company: "JPMorgan Chase & Co." } : entry;
  };
  state.version = 2;
  const before = sink.logs().length;
  await tick(30_000);
  assert.equal(profile(db, "JPM").company, "JPMorgan Chase & Co.");
  assert.equal(profile(db, "NVDA").company, "NVIDIA Corporation");
  assert.deepEqual(logsSince(before), ["stock profiles: 1 changed"]);
});

test("a pass that changes nothing logs nothing", async () => {
  const { state, tick } = setup(["NVDA"]);
  await tick();
  state.version = 2;
  const before = sink.logs().length;
  await tick(30_000);
  await tick(30_000);
  assert.deepEqual(logsSince(before), []);
});

test("a store error is one pushError, and the next poll tries again and succeeds", async () => {
  const { db, state, tick } = setup(["NVDA"]);
  db.exec("CREATE TRIGGER stop_all BEFORE UPDATE ON stocks BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  const before = sink.errors().length;
  await tick();
  assert.equal(errorsSince(before).length, 1);
  assert.match(errorsSince(before)[0] ?? "", /stock profiles could not be saved, trying again at the next poll: .*disk is full/);
  assert.equal(profile(db, "NVDA").company, null);
  db.exec("DROP TRIGGER stop_all");
  const logsBefore = sink.logs().length;
  await tick(30_000);
  assert.equal(profile(db, "NVDA").company, "NVIDIA Corporation");
  assert.deepEqual(logsSince(logsBefore), ["stock profiles: 1 filled"]);
  assert.equal(state.version, 1);
});

test("a stock made by a sentiment run is profiled by the job", async () => {
  const { db, tick } = setup();
  applySentimentReport(db, JSON.stringify({
    schema_version: 1, as_of: "2026-11-07T14:00:00Z", run_id: "s-1", session: "regular", coverage: { passes: [], gaps: [] },
    signals: [{ rank: 1, ticker: "NVDA", kind: "regular", direction: "bullish", strength: 3, stage: "peaking", status: "reconfirmed" }], observations: [], unranked: [], dropped: [],
  }), new Date("2026-11-07T14:00:00Z"));
  assert.equal(profile(db, "NVDA").company, null);
  await tick();
  assert.equal(profile(db, "NVDA").company, "NVIDIA Corporation");
  assert.equal(one(db, "SELECT sentiment_runs AS s FROM stocks").s, '["s-1"]');
});

test("wait() resolves at once", async () => {
  const { job } = setup();
  await job.wait();
});
