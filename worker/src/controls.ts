// Per-repo controls (migrations/0005_repo_controls.sql): switches people flip
// from the dashboard, read by the Worker before it acts for a repo. No row
// means the control's default: on for the sweep, off for merge triage and
// each auto-merge tier (21-merge-triage.md).

import * as controlsDb from "./db/controls";
import type { MergePolicy, Tier } from "@orchestrator/graph/merge-triage";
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
