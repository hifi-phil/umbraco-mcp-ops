// Per-repo controls (migrations/0005_repo_controls.sql): switches people flip
// from the dashboard, read by the Worker before it acts for a repo. No row
// means the control's default: on for the sweep, off for merge triage and
// each auto-merge tier (21-merge-triage.md), and off for build triage and its
// two auto switches (22-build-triage.md). Each specialist agent has one too
// (`agent:<id>`, off by default), listed from agents.json, not from this table
// (agents-config.ts, 23-specialist-agents.md).

import * as controlsDb from "./db/controls";
import { LABELS } from "@orchestrator/graph/constants/labels";
import type { MergePolicy, Tier } from "@orchestrator/graph/merge-triage";
import type { BuildTriageControls } from "@orchestrator/graph/build-triage";
import { agentControl, agentOfControl, type Agent } from "@orchestrator/graph/agents";
import type { ControlRow } from "./db/controls";

/** Every control, with what the dashboard says about it. */
export const CONTROLS = {
  sweep: {
    name: "Reconciliation sweep",
    about: "Every 15 minutes, finds issues left in a trigger state with nothing watching them, and re-fires their routine (or, in shadow, only logs it).",
    default: true,
  },
  merge_triage: {
    name: "Merge triage",
    about: "A PR the review passed goes to merge-triage, which rates its blast radius (a to d), instead of straight to a person.",
    default: false,
  },
  auto_merge_d: {
    name: "Auto-merge tier d",
    about: "A triaged tier d PR (dev dependencies, docs, repo metadata) merges itself once its merge gate is clear.",
    default: false,
  },
  auto_merge_c: {
    name: "Auto-merge tier c",
    about: "A triaged tier c PR (tests only, none weakened) merges itself once its merge gate is clear.",
    default: false,
  },
  auto_merge_b: {
    name: "Auto-merge tier b",
    about: "A triaged tier b PR (one feature's code) merges itself once its merge gate is clear.",
    default: false,
  },
  build_triage: {
    name: "Build triage",
    about: "A new issue from someone with write access goes to build-triage, which says whether it can go straight to a build, needs discussion or needs a person. On its own, every verdict is a comment.",
    default: false,
  },
  auto_build: {
    name: "Auto-build",
    about: `A build verdict from build triage adds ${LABELS.AI_READY} and starts the build, instead of only recommending it.`,
    default: false,
  },
  auto_discuss: {
    name: "Auto-discuss",
    about: `A discuss verdict from build triage adds ${LABELS.AI_DISCUSSING} and starts the discussion, instead of only recommending it.`,
    default: false,
  },
} as const;

/** A fixed control (CONTROLS), or an agent's switch (`agent:<id>`). */
export type Control = keyof typeof CONTROLS | `agent:${string}`;

export const isControl = (c: string): c is Control => Object.prototype.hasOwnProperty.call(CONTROLS, c) || agentOfControl(c) !== null;

/** What the dashboard says about a control. An agent's text is made from its id. */
export function controlText(control: Control): { name: string; about: string; default: boolean } {
  if (control in CONTROLS) return CONTROLS[control as keyof typeof CONTROLS];
  const id = agentOfControl(control) ?? control;
  return {
    name: `Agent: ${id}`,
    about: `Fires the ${id} specialist agent on its home issue (an open issue labelled ${LABELS.AI_AGENT} that carries its marker, made if there is none) on the schedule in agents.json, and lets it raise issues within its budget there, and answer in their discussions and review matching PRs if its config lists that. Off until switched on.`,
    default: false,
  };
}

export type { ControlRow } from "./db/controls";

/** The repos ("owner/repo", lowercased) where this control is switched off.
 * Only for a control that defaults on: a default-off control has no row
 * where it's off. */
export function reposWithControlOff(db: D1Database, control: Control): Promise<Set<string>> {
  return controlsDb.reposWithOff(db, control);
}

/** The repos ("owner/repo", lowercased) where this control is switched on.
 * Only for a control that defaults off: a default-on control has no row
 * where nobody touched it. */
export function reposWithControlOn(db: D1Database, control: Control): Promise<Set<string>> {
  return controlsDb.reposWithOn(db, control);
}

/** Whether an agent is switched on for a repo. */
export async function agentSwitchedOn(db: D1Database, owner: string, repo: string, id: string): Promise<boolean> {
  return (await reposWithControlOn(db, agentControl(id))).has(`${owner}/${repo}`.toLowerCase());
}

/** The ids of the agents switched on for a repo, in no order. */
export async function agentsOnFor(db: D1Database, owner: string, repo: string): Promise<Set<string>> {
  const on = (await controlsDb.forRepo(db, owner, repo)).filter((r) => r.enabled === 1);
  return new Set(on.map((r) => agentOfControl(r.control)).filter((id) => id !== null));
}

/** One repo's controls, each with its row if it was ever set (no row: its default):
 * the fixed ones, then one switch per agent in `agents` (the agents.json the
 * caller read; none is fine). */
export async function controlsFor(
  db: D1Database,
  owner: string,
  repo: string,
  agents: readonly Pick<Agent, "id">[] = [],
): Promise<{ control: Control; enabled: boolean; row: ControlRow | null }[]> {
  const rows = await controlsDb.forRepo(db, owner, repo);
  const all: Control[] = [...(Object.keys(CONTROLS) as Control[]), ...agents.map((a) => agentControl(a.id))];
  return all.map((control) => {
    const row = rows.find((r) => r.control === control) ?? null;
    return { control, enabled: row ? row.enabled === 1 : controlText(control).default, row };
  });
}

/** Switches a control, and logs the change. */
export function setControl(db: D1Database, owner: string, repo: string, control: Control, enabled: boolean, by: string): Promise<void> {
  return controlsDb.set(db, owner, repo, control, enabled, by);
}

/** Whether merge triage is on for a repo, and which tiers may merge themselves. */
export async function mergeTriageControls(db: D1Database, owner: string, repo: string): Promise<{ on: boolean; policy: MergePolicy }> {
  const all = await controlsFor(db, owner, repo);
  const on = (c: Control) => all.find((x) => x.control === c)?.enabled ?? false;
  const policy = new Set<Exclude<Tier, "a">>();
  if (on("auto_merge_d")) policy.add("d");
  if (on("auto_merge_c")) policy.add("c");
  if (on("auto_merge_b")) policy.add("b");
  return { on: on("merge_triage"), policy };
}

/** Whether build triage is on for a repo, and which lanes it may start itself. */
export async function buildTriageControls(db: D1Database, owner: string, repo: string): Promise<BuildTriageControls> {
  const all = await controlsFor(db, owner, repo);
  const on = (c: Control) => all.find((x) => x.control === c)?.enabled ?? false;
  return { on: on("build_triage"), autoBuild: on("auto_build"), autoDiscuss: on("auto_discuss") };
}
