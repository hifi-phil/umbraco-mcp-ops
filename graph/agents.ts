// The specialist agents (23-specialist-agents.md), as the Worker and graph
// know them: one generic thing, "an agent", never a named one. Which agents
// exist is data: plugins/specialist-agents/agents.json, read by the Worker at
// run time (worker/src/agents-config.ts) and checked here. An agent works one
// speciality on a repo that switches it on, fired on a schedule against its
// own home issue (LABELS.AI_AGENT).

export type AgentHook = "raise" | "discuss" | "review";
const HOOKS: readonly AgentHook[] = ["raise", "discuss", "review"];

export type Agent = {
  id: string; // kebab-case; its skill is `agent-<id>`
  schedule: number | null; // the Copenhagen hour a daily run starts from; null: none
  hooks: AgentHook[];
  paths: string[]; // globs, for the review hook
  budget: Record<string, number>; // e.g. { raisesPerDay: 1, openIssues: 1 }
  repos?: Record<string, Record<string, unknown>>; // per-repo config, "owner/repo" keys
};

export const AGENT_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
export const isAgentId = (v: unknown): v is string => typeof v === "string" && AGENT_ID.test(v);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/** One entry of agents.json, or why it isn't valid. */
export function parseAgent(raw: unknown): { agent: Agent } | { error: string } {
  if (!isObject(raw)) return { error: "not an object" };
  if (!isAgentId(raw.id)) return { error: "id must be kebab-case" };
  const { id, schedule, hooks, paths, budget, repos } = raw;
  if (schedule !== undefined && (!Number.isInteger(schedule) || (schedule as number) < 0 || (schedule as number) > 23)) {
    return { error: "schedule must be an hour, 0 to 23" };
  }
  if (hooks !== undefined && !(isStrings(hooks) && hooks.every((h) => (HOOKS as readonly string[]).includes(h)))) {
    return { error: `hooks must be a list of ${HOOKS.join(", ")}` };
  }
  if (paths !== undefined && !isStrings(paths)) return { error: "paths must be a list of globs" };
  if (budget !== undefined && !(isObject(budget) && Object.values(budget).every((n) => typeof n === "number"))) {
    return { error: "budget must map names to numbers" };
  }
  if (repos !== undefined && !(isObject(repos) && Object.values(repos).every(isObject))) return { error: "repos must map owner/repo to an object" };
  return {
    agent: {
      id,
      schedule: (schedule as number | undefined) ?? null,
      hooks: (hooks as AgentHook[] | undefined) ?? [],
      paths: (paths as string[] | undefined) ?? [],
      budget: (budget as Record<string, number> | undefined) ?? {},
      ...(repos ? { repos: repos as Agent["repos"] } : {}),
    },
  };
}

/** The whole file: the valid agents, and a line for each entry skipped. A repeated id keeps the first. `unusable` is set when the file as a whole can't be read (not JSON, or no list), not just an entry. */
export function parseAgents(json: string): { agents: Agent[]; errors: string[]; unusable?: true } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { agents: [], errors: ["agents.json is not valid JSON"], unusable: true };
  }
  const list = isObject(raw) ? raw.agents : raw;
  if (!Array.isArray(list)) return { agents: [], errors: ["agents.json holds no list of agents"], unusable: true };
  const agents: Agent[] = [];
  const errors: string[] = [];
  list.forEach((entry, i) => {
    const parsed = parseAgent(entry);
    const name = isObject(entry) && typeof entry.id === "string" ? entry.id : `#${i + 1}`;
    if ("error" in parsed) errors.push(`agent ${name}: ${parsed.error}`);
    else if (agents.some((a) => a.id === parsed.agent.id)) errors.push(`agent ${name}: repeated id`);
    else agents.push(parsed.agent);
  });
  return { agents, errors };
}

/** A repo's switch for an agent, as stored in repo_controls. */
export const agentControl = (id: string): `agent:${string}` => `agent:${id}`;
export const agentOfControl = (control: string): string | null => (control.startsWith("agent:") && isAgentId(control.slice(6)) ? control.slice(6) : null);

/** What a home issue's body carries, so the Worker can tell whose it is. */
export const homeMarker = (id: string): string => `<!-- specialist-agent:${id} -->`;

const COPENHAGEN = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Copenhagen",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

/** The date (YYYY-MM-DD) and hour in Copenhagen, summer time included. */
export function copenhagen(now: number): { date: string; hour: number } {
  const parts = COPENHAGEN.formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { date: `${part("year")}-${part("month")}-${part("day")}`, hour: Number(part("hour")) };
}

/** Whether a scheduled agent should run now: its hour has passed, and it hasn't run today. */
export function isDue(schedule: number | null, now: number, lastRan: string | undefined): boolean {
  if (schedule === null) return false;
  const { date, hour } = copenhagen(now);
  return hour >= schedule && lastRan !== date;
}
