-- The data-agent database schema as it was at version 1 (before the Coinbase check), kept so the upgrade to version 2 can be tested.

PRAGMA user_version = 1;

CREATE TABLE stocks (
  symbol         TEXT PRIMARY KEY,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  sentiment_runs TEXT NOT NULL DEFAULT '[]'
                 CHECK (json_valid(sentiment_runs) AND json_type(sentiment_runs) = 'array' AND json_array_length(sentiment_runs) <= 6)
) STRICT;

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

CREATE VIEW sentiment_signals AS
SELECT s.run_id, s.as_of, j.key AS ticker, j.value AS signal
FROM sentiment s, json_each(s.signals) j;
