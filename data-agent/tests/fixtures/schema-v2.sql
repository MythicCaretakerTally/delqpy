-- data-agent database, schema version 2: stocks, sentiment and unsupported_symbols. Applied to an empty SQLite database by src/db/database.ts.
-- A version 1 database is upgraded to this by the migration in src/db/database.ts: keep the two in step.
-- Times are UTC text ending in Z ("2026-11-05T16:12:50Z"). JSON values are TEXT checked with json_valid.
-- The database is derived from the sentiment-rankings.json files archived in R2 and can be rebuilt from them.
-- unsupported_symbols is derived too: a rebuilt database checks every symbol with Coinbase again.

PRAGMA user_version = 2;

-- One row per stock. sentiment_runs lists the run ids of the last 6 runs with a fresh signal for it, newest first.
-- A run id is followed into the sentiment table; the database cannot check the ids inside the list, the writer keeps them right.
-- coinbase_supported: NULL = not checked with Coinbase yet, 1 = Coinbase can trade it. A symbol Coinbase cannot trade has no row here (see unsupported_symbols).
CREATE TABLE stocks (
  symbol            TEXT PRIMARY KEY,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  sentiment_runs    TEXT NOT NULL DEFAULT '[]'
                    CHECK (json_valid(sentiment_runs) AND json_type(sentiment_runs) = 'array' AND json_array_length(sentiment_runs) <= 6),
  coinbase_supported INTEGER CHECK (coinbase_supported = 1)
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

-- Symbols Coinbase cannot trade. A new stock is not created for a symbol listed here until checked_at is older than 30 days,
-- when it gets a stock row again and is checked again. reason is the error text the Coinbase tool returned.
CREATE TABLE unsupported_symbols (
  symbol     TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  reason     TEXT NOT NULL
) STRICT;
