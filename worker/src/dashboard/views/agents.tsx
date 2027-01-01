// /status/agents: a repo's specialist agents (agents.json), each with its
// switch state, what fires it, and its settings on this repo. The hour of a
// daily run is the first setting; a later one is another form here.

import type { Agent } from "@orchestrator/graph/agents";
import { ago } from "../model";
import { Layout } from "./layout";

export type AgentSettingsRow = {
  id: string;
  on: boolean;
  trigger: Agent["trigger"] | null;
  /** The hour of its daily run; null for an agent with no schedule in agents.json, which can't have one. */
  schedule: { hour: number; fallback: number; changed: { by: string; at: string } | null } | null;
};

export const hourText = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

export function AgentsPage({ repo: full, agents, now, user, saved }: { repo: string; agents: AgentSettingsRow[]; now: number; user?: string; saved: string | null }) {
  const settings = `/status/repo?repo=${encodeURIComponent(full)}`;
  return (
    <Layout title={`Agents · ${full} · Orchestrator`} user={user}>
      <div class="crumbs">
        <a href="/status">Issues and pull requests</a> / <a href={`/status?repo=${encodeURIComponent(full)}`}>{full}</a> / <a href={settings}>Settings</a> / Agents
      </div>
      <div class="section-title">
        <div>
          <div class="eyebrow">Specialist agents</div>
          <h1>{full}</h1>
        </div>
        <a class="button secondary" href={settings}>
          Switches and activity
        </a>
      </div>
      {saved && (
        <div class="banner" role="status">
          {saved} The change is logged under repository activity.
        </div>
      )}
      <div class="box">
        {agents.length === 0 && <div class="empty">No agents: agents.json lists none, or it can't be read right now.</div>}
        {agents.map(({ id, on, trigger, schedule }) => (
          <div class="control">
            <div class="control-text">
              <div class="control-name">
                {id} <span class={`tag ${on ? "positive" : "quiet"}`}>{on ? "On" : "Off"}</span>
              </div>
              <div class="sub">
                Fired by: {[schedule && "a daily schedule", trigger && `a pull request merged into ${trigger.base}`].filter(Boolean).join(", and ") || "nothing"}
              </div>
              {schedule && (
                <>
                  <p>Runs daily from {hourText(schedule.hour)} (Copenhagen time).</p>
                  <div class="sub">
                    {schedule.changed
                      ? `Set for this repository by ${schedule.changed.by}, ${ago(schedule.changed.at, now)}. The default in agents.json is ${hourText(schedule.fallback)}.`
                      : "Default: from agents.json"}
                  </div>
                </>
              )}
            </div>
            {schedule && (
              <div class="lookup">
                <form class="lookup" method="post" action="/status/agent-settings">
                  <input type="hidden" name="repo" value={full} />
                  <input type="hidden" name="agent" value={id} />
                  <input type="hidden" name="setting" value="schedule" />
                  <select name="value" aria-label={`Hour ${id} runs from`}>
                    {Array.from({ length: 24 }, (_, hour) => (
                      <option value={String(hour)} selected={hour === schedule.hour}>
                        {hourText(hour)}
                      </option>
                    ))}
                  </select>
                  <button type="submit">Save</button>
                </form>
                {schedule.changed && (
                  <form method="post" action="/status/agent-settings">
                    <input type="hidden" name="repo" value={full} />
                    <input type="hidden" name="agent" value={id} />
                    <input type="hidden" name="setting" value="schedule" />
                    <input type="hidden" name="value" value="reset" />
                    <button type="submit" class="secondary">
                      Reset to default
                    </button>
                  </form>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
      <p class="sub below-small">A changed hour applies from the Scheduler's next pass. An agent that already ran today runs again tomorrow.</p>
    </Layout>
  );
}
