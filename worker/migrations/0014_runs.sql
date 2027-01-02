-- The Claude Code session of every run the Worker starts: one row per
-- successful fire (routines-client.ts reads the session from the fire's
-- response), so a person or a local agent can go from an issue or PR to the
-- transcript of each run on it. Append-only: an item has several runs, and
-- several of the same routine (a retry, a rework round), and all are kept.
-- owner and repo are stored lowercased, as log_entries' are. `item` is the
-- issue or PR number, 0 for a run with no issue number (a specialist agent's
-- raise run), as its log rows are. `session_id` and `session_url` are '' when
-- the routines API answered without them, so a missing session shows.
-- Reads are by item (idx_runs_item), never the whole table: D1's free plan
-- allows 5M rows read a day.

CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  item INTEGER NOT NULL,
  routine TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_url TEXT NOT NULL,
  fired_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_runs_item ON runs (owner, repo, item);
