// Triage (21-merge-triage.md): merge-triage rates a reviewed PR's blast
// radius and reports merge_triage_tiered. The rating is the skill's, rules and
// all; the orchestrator only looks the tier up in the repo's switches.
//
//   a  guardrails, and core code everything uses (never merges itself)
//   b  one feature's code
//   c  tests only
//   d  dev dependencies, docs, repo metadata

export const TIERS = ["a", "b", "c", "d"] as const;
export type Tier = (typeof TIERS)[number];

export const isTier = (v: unknown): v is Tier => typeof v === "string" && (TIERS as readonly string[]).includes(v);

/** Tiers that may merge themselves, from the repo's switches. Never a. */
export type MergePolicy = ReadonlySet<Exclude<Tier, "a">>;

/** Whether the repo lets a PR of this tier merge itself. */
export const mayMerge = (tier: Tier, policy: MergePolicy): boolean => tier !== "a" && policy.has(tier);
