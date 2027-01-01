-- Per-repo settings of the specialist agents, changed from the dashboard (GET
-- /status/agents). One row per repo, agent and setting; no row means the value
-- in agents.json. Today: `schedule`, the Copenhagen hour (0-23) a daily run
-- starts from (scheduler.ts). A later setting is another `setting`, not
-- another table. owner and repo are stored lowercased, as repo_controls' are.
-- Each change is also logged to `transitions` as an `agent_setting_changed` row.

CREATE TABLE agent_settings (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  agent TEXT NOT NULL,          -- the agent's id in agents.json
  setting TEXT NOT NULL,
  value TEXT NOT NULL,          -- as text, whatever the setting
  updated_by TEXT NOT NULL,     -- the signed-in GitHub login, or "script"
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (owner, repo, agent, setting)
);
