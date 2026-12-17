-- data-agent database, schema version 5: stocks, sentiment, unsupported_symbols and world. Applied to an empty SQLite database by src/db/database.ts.
-- An older database is upgraded to this by the migrations in src/db/database.ts: keep the two in step.
-- Times are UTC text ending in Z ("2026-11-05T16:12:50Z"). JSON values are TEXT checked with json_valid.
-- The database is derived from the sentiment-rankings.json and trending-topics.json files archived in R2 and can be rebuilt from them.
-- unsupported_symbols is derived too: a rebuilt database checks every symbol with Coinbase again.

PRAGMA user_version = 5;

-- One row per stock. sentiment_runs lists the run ids of the last 6 runs with a fresh signal for it, newest first.
-- A run id is followed into the sentiment table; the database cannot check the ids inside the list, the writer keeps them right.
-- A stock created from a world event has an empty sentiment_runs until a sentiment run mentions it.
-- Such a world-only stock is deleted by the stock cleanup (src/db/cleanup.ts) when none of its events is in the 10 newest world runs.
-- A stock sentiment has reported is deleted by it only when none of the runs in its sentiment_runs is among the 60 newest sentiment runs and none of
-- its events is in the 10 newest world runs. A deleted ticker gets a new row if sentiment or a world event names it again.
-- coinbase_supported: NULL = not checked with Coinbase yet, 1 = Coinbase can trade it. A symbol Coinbase cannot trade has no row here (see unsupported_symbols).
-- associated_world_events points at up to 6 DISTINCT world events, newest first: [{"id": "<event id>", "run": "<world run_id>"}].
-- The world researcher's writer adds the events that name this ticker. The stock-world-event-associator (src/association/) adds the events that
-- relate to the stock without naming it, and its pointers also carry a reason: {"id": "...", "run": "...", "why": "<one sentence>"}.
-- "run" is the world run where the event last changed (an unchanged event is identical in every later run, so that run shows its current state);
-- for a pointer the associator made it is the world run the associator saw.
-- An event is read from the world table, or through the world_entries view, by that run and id.
-- world_checked_run / world_checked_at: the world run id the associator last saw for this stock, and when. NULL = the associator never asked about it.
-- They are set for every stock whose answer was valid, including "nothing related", so a stock is not asked again and again; the associator
-- asks again at its scheduled passes once the check is old enough and a newer world run exists.
-- The profile columns (company ... etf) are public reference data copied from the symbol lists (src/listings/) by the profile job: NULL means
-- "not profiled yet" or "not in the lists", never a guess. company is NULL exactly until the stock is profiled, so it marks the unprofiled rows.
--   company         the security name without its share type ("NVIDIA Corporation - Common Stock" becomes "NVIDIA Corporation")
--   exchange        Nasdaq, NYSE, NYSE American, NYSE Arca, Cboe BZX, IEX, FINRA or Chicago Stock Exchange (an unknown exchange letter is kept as it is)
--   sector          Nasdaq's sector label ("Technology"); NULL for ETFs and for stocks the screener gives none
--   industry        Nasdaq's industry label ("Semiconductors"); NULL like sector
--   country         the company's country as Nasdaq gives it ("United States", "Australia")
--   listing_tier    Nasdaq-listed only: Global Select, Global Market or Capital Market (an unknown letter is kept as it is); NULL for NYSE-listed stocks
--   listing_status  Nasdaq-listed only: normal, deficient (below listing requirements), delinquent (late filings), bankrupt, or a combination such as
--                   "deficient and delinquent"; NULL for NYSE-listed stocks. A cheap distress and delisting-risk flag.
--   etf             1 = the lists mark it as an ETF, 0 = it is not
CREATE TABLE stocks (
  symbol                  TEXT PRIMARY KEY,
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  sentiment_runs          TEXT NOT NULL DEFAULT '[]'
                          CHECK (json_valid(sentiment_runs) AND json_type(sentiment_runs) = 'array' AND json_array_length(sentiment_runs) <= 6),
  coinbase_supported      INTEGER CHECK (coinbase_supported = 1),
  associated_world_events TEXT NOT NULL DEFAULT '[]'
                          CHECK (json_valid(associated_world_events) AND json_type(associated_world_events) = 'array' AND json_array_length(associated_world_events) <= 6),
  company                 TEXT,
  exchange                TEXT,
  sector                  TEXT,
  industry                TEXT,
  country                 TEXT,
  listing_tier            TEXT,
  listing_status          TEXT,
  etf                     INTEGER CHECK (etf IN (0, 1)),
  world_checked_run       TEXT,
  world_checked_at        TEXT
) STRICT;

-- One row per sentiment researcher run: the report converted one for one.
-- signals is an object keyed by ticker, each signal exactly as the researcher wrote it (its rank keeps the order).
-- observations, unranked and dropped may be null because the report schema allows it.
CREATE TABLE sentiment (
  run_id         TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  as_of          TEXT NOT NULL,
  session        TEXT NOT NULL CHECK (session IN ('pre_market', 'regular', 'after_hours', 'closed')),
  coverage       TEXT NOT NULL CHECK (json_valid(coverage)),
  signals        TEXT NOT NULL CHECK (json_valid(signals) AND json_type(signals) = 'object'),
  observations   TEXT NOT NULL CHECK (json_valid(observations) AND json_type(observations) IN ('array', 'null')),
  unranked       TEXT NOT NULL CHECK (json_valid(unranked) AND json_type(unranked) IN ('array', 'null')),
  dropped        TEXT NOT NULL CHECK (json_valid(dropped) AND json_type(dropped) IN ('array', 'null'))
) STRICT;

-- One row per run and ticker, for questions about a single stock.
CREATE VIEW sentiment_signals AS
SELECT s.run_id, s.as_of, j.key AS ticker, j.value AS signal
FROM sentiment s, json_each(s.signals) j;

-- Symbols Coinbase cannot trade. A new stock is not created for a symbol listed here until checked_at is 7 days old, when it gets a stock row
-- again and is checked again (a check that still finds it unsupported refreshes this row). A cleanup (src/db/prune.ts) deletes the rows that are
-- 7 days old or older every Sunday evening and at every service start. reason is the error text the Coinbase tool returned.
CREATE TABLE unsupported_symbols (
  symbol     TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  reason     TEXT NOT NULL
) STRICT;

-- One row per world researcher run: the report converted one for one, in the report's own key order.
-- breaking, pending, current, resolved and unverified are objects keyed by event id, each entry exactly as written (its rank keeps the order).
-- A report whose breaking is null is stored with breaking = '{}'. breaking_check, observations and dropped may be null as the report schema allows.
-- An event is read by its id: pending -> '$.tops-reverse-split-2026-11' (hyphens are fine in a JSON path; only a dot in an id would need quotes). The world_entries view searches every section at once.
CREATE TABLE world (
  run_id         TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  as_of          TEXT NOT NULL,
  coverage       TEXT NOT NULL CHECK (json_valid(coverage)),
  breaking       TEXT NOT NULL CHECK (json_valid(breaking) AND json_type(breaking) = 'object'),
  breaking_check TEXT NOT NULL CHECK (json_valid(breaking_check) AND json_type(breaking_check) IN ('array', 'null')),
  breaking_log   TEXT NOT NULL CHECK (json_valid(breaking_log) AND json_type(breaking_log) = 'array'),
  pending        TEXT NOT NULL CHECK (json_valid(pending) AND json_type(pending) = 'object'),
  current        TEXT NOT NULL CHECK (json_valid(current) AND json_type(current) = 'object'),
  resolved       TEXT NOT NULL CHECK (json_valid(resolved) AND json_type(resolved) = 'object'),
  unverified     TEXT NOT NULL CHECK (json_valid(unverified) AND json_type(unverified) = 'object'),
  observations   TEXT NOT NULL CHECK (json_valid(observations) AND json_type(observations) IN ('array', 'null')),
  dropped        TEXT NOT NULL CHECK (json_valid(dropped) AND json_type(dropped) IN ('array', 'null'))
) STRICT;

-- One row per run, section and event, for questions about a single event.
CREATE VIEW world_entries AS
SELECT w.run_id, w.as_of, 'breaking' AS section, j.key AS id, j.value AS entry FROM world w, json_each(w.breaking) j
UNION ALL
SELECT w.run_id, w.as_of, 'pending', j.key, j.value FROM world w, json_each(w.pending) j
UNION ALL
SELECT w.run_id, w.as_of, 'current', j.key, j.value FROM world w, json_each(w.current) j
UNION ALL
SELECT w.run_id, w.as_of, 'resolved', j.key, j.value FROM world w, json_each(w.resolved) j
UNION ALL
SELECT w.run_id, w.as_of, 'unverified', j.key, j.value FROM world w, json_each(w.unverified) j;
