// Per-repo controls (migrations/0005_repo_controls.sql): switches people flip
// from the dashboard, read by the Worker before it acts for a repo. No row
// means the control's default: on for the sweep, off for merge triage and
// each auto-merge tier (21-merge-triage.md), and off for build triage and its
// two auto switches (22-build-triage.md). Each specialist agent has one too, off by
// default, generated from its registry (graph/agents.ts, 23-specialist-agents.md).

import * as controlsDb from "./db/controls";
import { LABELS } from "@orchestrator/graph/constants/labels";
import type { MergePolicy, Tier } from "@orchestrator/graph/merge-triage";
import type { BuildTriageControls } from "@orchestrator/graph/build-triage";
import { AGENTS, type AgentId } from "@orchestrator/graph/agents";
import type { ControlRow } from "./db/controls";

type Snake<S extends string> = S extends `${infer A}-${infer B}` ? `${A}_${Snake<B>}` : S;
type AgentControl = `agent_${Snake<AgentId>}`;

/** An agent's switch: `test-improver` is `agent_test_improver`. */
export const agentControl = (id: AgentId) => `agent_${id.replace(/-/g, "_")}` as AgentControl;

const agentControls = Object.fromEntries(
  AGENTS.map(({ id, name, about }) => [agentControl(id), { name, about, default: false }]),
) as Record<AgentControl, { name: string; about: string; default: false }>;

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
  ...agentControls,
} as const;

export type Control = keyof typeof CONTROLS;

export const isControl = (c: string): c is Control => Object.prototype.hasOwnProperty.call(CONTROLS, c);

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

/** One repo's controls, each with its row if it was ever set (no row: its default). */
export async function controlsFor(db: D1Database, owner: string, repo: string): Promise<{ control: Control; enabled: boolean; row: ControlRow | null }[]> {
  const rows = await controlsDb.forRepo(db, owner, repo);
  return (Object.keys(CONTROLS) as Control[]).map((control) => {
    const row = rows.find((r) => r.control === control) ?? null;
    return { control, enabled: row ? row.enabled === 1 : CONTROLS[control].default, row };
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
