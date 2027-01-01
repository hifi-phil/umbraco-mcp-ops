// Per-repo settings of the specialist agents (migrations/0013_agent_settings.sql),
// changed from the dashboard's Agents page. Every read and write of
// `agent_settings` is here. owner and repo are stored lowercased; no row means
// the value in agents.json.

import { insertStatement } from "./transitions";

/** The settings there are. `schedule`: the Copenhagen hour a daily run starts from. */
export type AgentSetting = "schedule";
export type AgentSettingRow = { owner: string; repo: string; agent: string; setting: string; value: string; updated_by: string; updated_at: string };

const lower = (s: string) => s.toLowerCase();

/** An hour, 0 to 23, from its text (a form's or a row's); null if it isn't one. */
export const parseHour = (value: string): number | null => (/^(\d|1\d|2[0-3])$/.test(value) ? Number(value) : null);

/** The key of an agent on a repo in {@link scheduleHours}. */
export const settingKey = (full: string, agent: string) => `${lower(full)}:${agent}`;

/** Every hour a repo set for an agent, by {@link settingKey}: one read for a whole Scheduler pass. */
export async function scheduleHours(db: D1Database): Promise<Map<string, number>> {
  const { results } = await db
    .prepare("SELECT owner, repo, agent, value FROM agent_settings WHERE setting = ?")
    .bind("schedule" satisfies AgentSetting)
    .all<Pick<AgentSettingRow, "owner" | "repo" | "agent" | "value">>();
  const hours = new Map<string, number>();
  for (const r of results) {
    const hour = parseHour(r.value);
    if (hour !== null) hours.set(settingKey(`${r.owner}/${r.repo}`, r.agent), hour);
  }
  return hours;
}

/** One repo's rows (only the settings ever set, and not reset since). */
export async function forRepo(db: D1Database, owner: string, repo: string): Promise<AgentSettingRow[]> {
  const { results } = await db
    .prepare("SELECT owner, repo, agent, setting, value, updated_by, updated_at FROM agent_settings WHERE owner = ? AND repo = ?")
    .bind(lower(owner), lower(repo))
    .all<AgentSettingRow>();
  return results;
}

/** Sets an agent's setting on a repo, or resets it to agents.json's (`value`
 * null: the row goes), and logs the change to the transition log (issue 0: it's
 * the repo's, not an issue's), together. `fallback` is the agents.json value,
 * logged so a null old or new value can be read. */
export async function set(
  db: D1Database,
  { owner, repo, agent, setting, value, fallback, by }: { owner: string; repo: string; agent: string; setting: AgentSetting; value: string | null; fallback: string; by: string },
): Promise<void> {
  const key = [lower(owner), lower(repo), agent, setting];
  const from = await db.prepare("SELECT value FROM agent_settings WHERE owner = ? AND repo = ? AND agent = ? AND setting = ?").bind(...key).first<string>("value");
  await db.batch([
    value === null
      ? db.prepare("DELETE FROM agent_settings WHERE owner = ? AND repo = ? AND agent = ? AND setting = ?").bind(...key)
      : db
          .prepare(
            `INSERT INTO agent_settings (owner, repo, agent, setting, value, updated_by) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (owner, repo, agent, setting) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = datetime('now')`,
          )
          .bind(...key, value, by),
    insertStatement(db, {
      deliveryId: null,
      owner,
      repo,
      issueNumber: 0,
      fromState: "-",
      event: "agent_setting_changed",
      toEffect: JSON.stringify({ agent, setting, from, to: value, default: fallback, by }),
      run: null,
      droppedReason: null,
      mode: "enforce",
      actor: by,
    }),
  ]);
}
