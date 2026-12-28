// The specialist agents (23-specialist-agents.md): each works one speciality on
// a repo that switches it on, fired on a schedule against its own home issue
// (LABELS.AI_AGENT). This list is the one place an agent is registered: its
// switch (worker/src/controls.ts), its rule (graph.ts) and its daily fire
// (worker/src/scheduler.ts) all come from it.

import { ROUTINES, type Routine } from "./constants/routines";

export type Agent = {
  id: string; // kebab-case
  skill: Routine; // the route it's fired with, and the skill that runs
  schedule: { hourCopenhagen: number } | null; // daily, from this hour (Europe/Copenhagen)
  // The repo switch's text on the dashboard.
  name: string;
  about: string;
};

export const AGENTS = [
  {
    id: "test-improver",
    skill: ROUTINES.AGENT_TEST_IMPROVER,
    schedule: { hourCopenhagen: 6 },
    name: "Agent: test improver",
    about: "Once a day, from 06:00 Copenhagen time, fires the test-improver agent on its home issue. Needs an open home issue on the repo.",
  },
] as const satisfies readonly Agent[];

export type AgentId = (typeof AGENTS)[number]["id"];

export const isAgentId = (v: unknown): v is AgentId => AGENTS.some((a) => a.id === v);

/** Whether a route is an agent's: its fires are never deferred (worker's coordinate/apply.ts). */
export const isAgentRoutine = (run: string): boolean => AGENTS.some((a) => a.skill === run);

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
export function isDue(schedule: Agent["schedule"], now: number, lastRan: string | undefined): boolean {
  if (!schedule) return false;
  const { date, hour } = copenhagen(now);
  return hour >= schedule.hourCopenhagen && lastRan !== date;
}
