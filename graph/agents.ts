// The specialist agents (23-specialist-agents.md), as the Worker and graph
// know them: one generic thing, "an agent", never a named one. Which agents
// exist is data: plugins/specialist-agents/agents.json, read by the Worker at
// run time (worker/src/agents-config.ts) and checked here. An agent works one
// speciality on a repo that switches it on, fired on a schedule against its
// own home issue (LABELS.AI_AGENT).

export type AgentHook = "raise" | "discuss" | "review";
/** The caps the Worker keeps an agent to. */
export type AgentCaps = { raisesPerDay: number; openIssues: number };
const CAPS: readonly (keyof AgentCaps)[] = ["raisesPerDay", "openIssues"];
const HOOKS: readonly AgentHook[] = ["raise", "discuss", "review"];

export type Agent = {
  id: string; // kebab-case; its skill is `agent-<id>`
  schedule: number | null; // the Copenhagen hour a daily run starts from; null: none
  hooks: AgentHook[];
  paths: string[]; // globs, for the review hook: it reviews a PR that changes a matching file
  base?: string; // a glob, for the review hook: only PRs whose base branch matches; left out: any base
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
  const { id, schedule, hooks, paths, base, budget, repos } = raw;
  if (schedule !== undefined && (!Number.isInteger(schedule) || (schedule as number) < 0 || (schedule as number) > 23)) {
    return { error: "schedule must be an hour, 0 to 23" };
  }
  if (hooks !== undefined && !(isStrings(hooks) && hooks.every((h) => (HOOKS as readonly string[]).includes(h)))) {
    return { error: `hooks must be a list of ${HOOKS.join(", ")}` };
  }
  if (paths !== undefined && !isStrings(paths)) return { error: "paths must be a list of globs" };
  if (base !== undefined && (typeof base !== "string" || base === "")) return { error: "base must be a glob" };
  if (budget !== undefined && !(isObject(budget) && Object.values(budget).every((n) => typeof n === "number"))) {
    return { error: "budget must map names to numbers" };
  }
  const caps = (budget ?? {}) as Partial<AgentCaps>;
  if (CAPS.some((c) => !(Number.isInteger(caps[c] ?? 0) && (caps[c] ?? 0) >= 0))) {
    return { error: `budget's ${CAPS.join(" and ")} must be whole numbers, 0 or more` };
  }
  if (repos !== undefined && !(isObject(repos) && Object.values(repos).every(isObject))) return { error: "repos must map owner/repo to an object" };
  return {
    agent: {
      id,
      schedule: (schedule as number | undefined) ?? null,
      hooks: (hooks as AgentHook[] | undefined) ?? [],
      paths: (paths as string[] | undefined) ?? [],
      ...(base ? { base: base as string } : {}),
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

/** Whether `path` (a file, or a branch name) matches `glob`: `**` is any number of
 * whole segments, `*` and `?` stay inside one; anything else is literal. */
export function globMatches(glob: string, path: string): boolean {
  const source = glob.replace(/\*\*\/|\*+|\?|[^*?]+/g, (part) => {
    if (part === "**/") return "(?:[^/]+/)*";
    if (part === "?") return "[^/]";
    if (part.startsWith("*")) return part.length > 1 ? ".*" : "[^/]*";
    return part.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  });
  return new RegExp(`^${source}$`).test(path);
}

/** Whether an agent reviews a PR into `baseRef` that changes `files`. */
export const reviewsPull = (agent: Agent, files: readonly string[], baseRef: string): boolean =>
  agent.hooks.includes("review") &&
  (agent.base === undefined || globMatches(agent.base, baseRef)) &&
  agent.paths.some((glob) => files.some((file) => globMatches(glob, file)));

/** A repo's switch for an agent, as stored in repo_controls. */
export const agentControl = (id: string): `agent:${string}` => `agent:${id}`;
export const agentOfControl = (control: string): string | null => (control.startsWith("agent:") && isAgentId(control.slice(6)) ? control.slice(6) : null);

/** An agent's caps: how many issues it may raise in a day, and have open. A cap its budget leaves out is 1. */
export const capsOf = (agent: Pick<Agent, "budget">): AgentCaps => ({
  raisesPerDay: agent.budget.raisesPerDay ?? 1,
  openIssues: agent.budget.openIssues ?? 1,
});

/** Whose an issue is: carried by an agent's home issue (with LABELS.AI_AGENT) and by every issue it raised. */
export const homeMarker = (id: string): string => `<!-- specialist-agent:${id} -->`;
/** Any agent's marker, however it is spaced: a proposal may not carry one, since the Worker adds the only valid one. */
export const ANY_AGENT_MARKER = /<!--\s*specialist-agent/i;

/** The agent whose issue this is, from the marker in its body; null if no agent raised it. */
export const raisedBy = (body: string): string | null => {
  const id = /<!-- specialist-agent:([a-z0-9-]+) -->/.exec(body)?.[1];
  return isAgentId(id) ? id : null;
};

/** How many times an agent may answer in the discussion on one issue. This, not
 * issue-discuss-loop's own cap of 10 rounds, is what ends an exchange between the two:
 * don't raise it past that cap, or lower that cap below it. */
export const MAX_AGENT_REPLIES = 3;

/** The home issue the Worker makes for an agent that has none. */
export const homeIssue = (id: string): { title: string; body: string } => ({
  title: `Specialist agent: ${id}`,
  body: `The \`${id}\` specialist agent runs against this issue, and what it raises is recorded here. Keep it open. (Automatic, from the orchestrator.)\n\n${homeMarker(id)}`,
});

/** The body of an issue the Worker raises for an agent: the proposed one, and whose it is. */
export const raisedBody = (id: string, body: string): string =>
  `${body}\n\n${homeMarker(id)}\nRaised by the \`${id}\` specialist agent (Automatic, from the orchestrator.)`;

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
