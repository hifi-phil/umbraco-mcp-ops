// The outcome shape catalog — same content as plugins/agent-outcomes's
// SKILL.md catalog, kept in code so both transports that can carry an
// outcome (a GitHub comment, parsed in github/from-github.ts; a direct
// routine signal, parsed in routines/from-routine.ts) validate against one
// definition instead of two copies drifting apart. Transport-specific
// extraction (regex out of a comment body vs. a typed field on a direct
// payload) stays in each transport's own file; only the shape itself lives
// here.
//
// Not every event in constants/events.ts belongs here. Only ones actually
// sourced from a self-reported artifact do — rework_pushed and
// merge_gate_failed_* are deliberately absent because they're sourced
// differently (a native push webhook; a live gate re-check), not because
// they're unfinished. See 11-outcome-artifact.md.

import { ANY_AGENT_MARKER, isAgentId } from "./agents";
import { isTier, type Tier } from "./merge-triage";
import { isVerdict, type Verdict } from "./build-triage";

export type Outcome =
  | { outcome: "build_succeeded"; pr: number }
  | { outcome: "build_blocked"; reason: string }
  | { outcome: "release_blocked"; reason: string }
  // `tag`: the release's tag, as the project names it (release-publish
  // reports it); absent from the agent that still publishes itself.
  | { outcome: "release_published"; version: string; tag?: string }
  // The release split (17-release-flow.md): the pre-publish review passed.
  // The Worker merges the PR the way the project says (merge_method), pinned
  // to the commit the review saw.
  | { outcome: "release_approved"; pr: number; sha: string; version: string; merge_method: MergeMethod }
  | { outcome: "review_passed" }
  | { outcome: "review_findings"; findings: number }
  | { outcome: "review_blocked"; reason: string }
  // merge-triage: the blast-radius tier (graph/merge-triage.ts) of the PR at `head`,
  // and the file or fact that set it.
  | { outcome: "merge_triage_tiered"; tier: Tier; head: string; driver?: string }
  // build-triage: its verdict on a new issue (graph/build-triage.ts), why, and for
  // person / hold the decision needed or the issue or PR it overlaps.
  | { outcome: "build_triage_rated"; verdict: Verdict; reason: string; decision?: string; overlap?: string }
  // The Worker owns every label write (phase 1 of 3): the sessions that used
  // to take a label off themselves report it instead.
  // rework-loop with nothing to push: the Worker takes LABELS.AUTO_REWORKING off.
  | { outcome: "rework_no_change"; reason: string }
  // merge-flow hit a hard block the gate missed: the Worker swaps
  // LABELS.AUTO_MERGING for LABELS.MERGE_BLOCKED and comments the reason.
  | { outcome: "merge_blocked"; reason: string }
  // issue-discuss-loop reached its round cap: the Worker takes LABELS.AI_DISCUSSING off.
  | { outcome: "discussion_capped" }
  // issue-discuss-loop, once a person has agreed the plan the body holds: the
  // Worker takes LABELS.AI_DISCUSSING off and re-triages (coordinate/agent-discuss.ts).
  | { outcome: "discussion_agreed" }
  // A specialist agent (graph/agents.ts), on its home issue: one issue worth
  // raising, which the Worker creates (coordinate/agent.ts).
  | ({ outcome: "agent_issue_proposed"; agent: string } & ProposedIssue)
  // Or several, the parts of one finding that must be built separately.
  | { outcome: "agent_issue_proposed"; agent: string; issues: ProposedIssue[] }
  // Or nothing to raise. A malformed proposal reads as this too, so it still
  // ends the run; `agent` is null when the report names none.
  | { outcome: "agent_noop"; agent: string | null; reason: string }
  // The same agent, in the discussion on an issue it raised
  // (coordinate/agent-discuss.ts): an answer; that the plan is agreed; or a
  // decision only a person can make.
  | { outcome: "agent_reply"; agent: string }
  | { outcome: "agent_plan_agreed"; agent: string }
  | { outcome: "agent_needs_person"; agent: string; decision: string };

export type ProposedIssue = { title: string; body: string };

/** A proposed issue's limits, inside GitHub's own (256 and 65536). */
export const MAX_PROPOSED_TITLE = 200;
export const MAX_PROPOSED_BODY = 60_000;
/** How many issues one report may propose, and all their titles and bodies
 * together: the report is one GitHub comment (65536), and as JSON they take
 * more room than their characters. */
export const MAX_PROPOSED_ISSUES = 5;
export const MAX_PROPOSED_TOTAL = 50_000;

export type MergeMethod = "merge" | "squash" | "rebase";
const MERGE_METHODS: readonly string[] = ["merge", "squash", "rebase"];

/** agent_issue_proposed, checked: its text becomes issues the Worker vouches
 * for, so it can't carry an outcome or an agent's marker of its own. One bad
 * item in `issues` makes the whole report malformed. */
function parseProposal(v: Record<string, unknown>): Outcome {
  const agent = isAgentId(v.agent) ? v.agent : null;
  const malformed = (why: string): Outcome => ({ outcome: "agent_noop", agent, reason: `malformed agent_issue_proposed: ${why}` });
  if (!agent) return malformed("no valid agent id");
  if (v.issues === undefined) {
    const issue = parseProposedIssue(v);
    return typeof issue === "string" ? malformed(issue) : { outcome: "agent_issue_proposed", agent, ...issue };
  }
  if (v.title !== undefined || v.body !== undefined) return malformed("it has both issues and a title or body");
  if (!Array.isArray(v.issues) || v.issues.length < 1 || v.issues.length > MAX_PROPOSED_ISSUES) {
    return malformed(`issues must be a list of 1 to ${MAX_PROPOSED_ISSUES}`);
  }
  const issues: ProposedIssue[] = [];
  for (const [i, item] of v.issues.entries()) {
    const issue = parseProposedIssue((item ?? {}) as Record<string, unknown>);
    if (typeof issue === "string") return malformed(`issue ${i + 1}: ${issue}`);
    // A create that can't be confirmed is looked up by its title, so two alike couldn't be told apart.
    if (issues.some((other) => other.title === issue.title)) return malformed(`issue ${i + 1}: the same title as an earlier one`);
    issues.push(issue);
  }
  const total = issues.reduce((sum, { title, body }) => sum + title.length + body.length, 0);
  if (total > MAX_PROPOSED_TOTAL) return malformed(`the titles and bodies are over ${MAX_PROPOSED_TOTAL} characters in total`);
  return { outcome: "agent_issue_proposed", agent, issues };
}

/** One proposed issue, checked; or what is wrong with it. */
function parseProposedIssue(v: Record<string, unknown>): ProposedIssue | string {
  // One line, trimmed: as GitHub keeps it, so a retry finds the issue by its exact title.
  const title = typeof v.title === "string" ? v.title.replace(/\s+/g, " ").trim() : "";
  const body = typeof v.body === "string" ? v.body : "";
  if (!title) return "no title";
  if (title.length > MAX_PROPOSED_TITLE) return `the title is over ${MAX_PROPOSED_TITLE} characters`;
  if (!body.trim()) return "no body";
  if (body.length > MAX_PROPOSED_BODY) return `the body is over ${MAX_PROPOSED_BODY} characters`;
  if (/[`~]{3,}\s*json/i.test(body)) return "the body has a json fence";
  if (/<!--\s*agent-outcome/i.test(body)) return "the body has an agent-outcome marker";
  if (ANY_AGENT_MARKER.test(body)) return "the body has a specialist-agent marker";
  return { title, body };
}

export function parseOutcomeShape(value: unknown): Outcome | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;

  if (v.outcome === "build_succeeded" && typeof v.pr === "number") {
    return { outcome: "build_succeeded", pr: v.pr };
  }
  if (v.outcome === "build_blocked" && typeof v.reason === "string") {
    return { outcome: "build_blocked", reason: v.reason };
  }
  if (v.outcome === "release_blocked" && typeof v.reason === "string") {
    return { outcome: "release_blocked", reason: v.reason };
  }
  if (v.outcome === "release_published" && typeof v.version === "string") {
    return typeof v.tag === "string"
      ? { outcome: "release_published", version: v.version, tag: v.tag }
      : { outcome: "release_published", version: v.version };
  }
  if (
    v.outcome === "release_approved" &&
    typeof v.pr === "number" &&
    typeof v.sha === "string" &&
    typeof v.version === "string" &&
    typeof v.merge_method === "string" &&
    MERGE_METHODS.includes(v.merge_method)
  ) {
    return { outcome: "release_approved", pr: v.pr, sha: v.sha, version: v.version, merge_method: v.merge_method as MergeMethod };
  }
  if (v.outcome === "review_passed") return { outcome: "review_passed" };
  if (v.outcome === "review_findings" && typeof v.findings === "number") {
    return { outcome: "review_findings", findings: v.findings };
  }
  if (v.outcome === "review_blocked" && typeof v.reason === "string") {
    return { outcome: "review_blocked", reason: v.reason };
  }
  if (v.outcome === "merge_triage_tiered" && isTier(v.tier) && typeof v.head === "string" && /^[0-9a-f]{40}$/.test(v.head)) {
    return typeof v.driver === "string"
      ? { outcome: "merge_triage_tiered", tier: v.tier, head: v.head, driver: v.driver.slice(0, 300) }
      : { outcome: "merge_triage_tiered", tier: v.tier, head: v.head };
  }
  if (v.outcome === "build_triage_rated" && isVerdict(v.verdict) && typeof v.reason === "string") {
    const text = (k: "decision" | "overlap") => (typeof v[k] === "string" && v[k] !== "" ? { [k]: (v[k] as string).slice(0, 300) } : {});
    return { outcome: "build_triage_rated", verdict: v.verdict, reason: v.reason.slice(0, 500), ...text("decision"), ...text("overlap") };
  }
  if (v.outcome === "rework_no_change" && typeof v.reason === "string") {
    return { outcome: "rework_no_change", reason: v.reason };
  }
  if (v.outcome === "merge_blocked" && typeof v.reason === "string") {
    return { outcome: "merge_blocked", reason: v.reason };
  }
  if (v.outcome === "discussion_capped") return { outcome: "discussion_capped" };
  if (v.outcome === "discussion_agreed") return { outcome: "discussion_agreed" };
  if (v.outcome === "agent_issue_proposed") return parseProposal(v);
  if (v.outcome === "agent_noop" && typeof v.reason === "string") {
    return { outcome: "agent_noop", agent: isAgentId(v.agent) ? v.agent : null, reason: v.reason.slice(0, 500) };
  }
  if ((v.outcome === "agent_reply" || v.outcome === "agent_plan_agreed") && isAgentId(v.agent)) return { outcome: v.outcome, agent: v.agent };
  if (v.outcome === "agent_needs_person" && isAgentId(v.agent) && typeof v.decision === "string" && v.decision.trim()) {
    return { outcome: "agent_needs_person", agent: v.agent, decision: v.decision.trim().slice(0, 300) };
  }
  return null;
}
