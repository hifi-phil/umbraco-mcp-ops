// A specialist agent's outcome on its home issue (23-specialist-agents.md): the
// issue it proposes, which the Worker creates and sends to build triage, or
// nothing (agent_noop). The judgement is the agent's skill's; the Worker checks
// that the report answers its own fire, and the agent's caps. The caps' counts
// and the steps of a raise are in the home issue's DO storage (AgentRecord), so
// a repeat or a crash raises one issue; only a crash mid-create looks on GitHub (finishCreating).

import { capsOf, copenhagen, homeMarker, raisedBody, type Agent } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { parseOutcomeArtifact } from "@orchestrator/graph/github/from-github";
import type { Outcome } from "@orchestrator/graph/outcomes";
import {
  actorOf,
  depsFor,
  type AgentLastOutcome,
  type AgentRecord,
  type CoordinateInput,
  type CoordinateResult,
  type Deps,
  type IssueRef,
  type PendingFire,
} from "./types";
import { applyEvent, deriveState } from "./apply";
import { triageRaisedIssue } from "./build-triage";
import { trustedAuthor } from "./release";
import { releaseAfterRun } from "./agent-trigger";

const BY = "(Automatic, from the orchestrator.)";

type Proposal = Extract<Outcome, { outcome: "agent_issue_proposed" }>;
type AgentEvent = typeof EVENTS.AGENT_ISSUE_PROPOSED | typeof EVENTS.AGENT_NOOP;
/** One accepted report: the run it ends, and the agent the Worker fired it for. */
type Report = { deps: Deps; input: CoordinateInput; labels: string[]; agent: string; pending: PendingFire; reported: string };

/** agent_issue_proposed or agent_noop: accepted only on the home issue, from a trusted author, as the answer to the Worker's own fire. */
export async function agentReported(deps: Deps, input: CoordinateInput, event: AgentEvent, labels: string[]): Promise<CoordinateResult> {
  const outcome = parseOutcomeArtifact(input.payload.comment?.body);
  if (outcome?.outcome !== "agent_issue_proposed" && outcome?.outcome !== "agent_noop") return { outcome: "no_event" };
  if (!(await trustedAuthor(deps, input))) return { outcome: "no_event" };
  // Anywhere but a home issue the table has no rule: dropped and logged. In
  // shadow nothing is raised, and the row says what came.
  if (deriveState(labels) !== LABELS.AI_AGENT || depsFor(deps, event).mode === "shadow") return applyEvent(deps, input, event, labels);

  const pending = await deps.getPendingFire();
  if (!pending?.agent || !answers(input, pending)) return dropUnasked(deps, input, event);
  const report: Report = { deps, input, labels, agent: pending.agent, pending, reported: outcome.outcome };

  if (outcome.outcome === "agent_noop") return noop(report, outcome.reason);
  return proposed(report, outcome);
}

/** Whether a report can be the answer to this fire: an agent's run is out, and a
 * comment was made since it was fired (GitHub's times are whole seconds), not
 * a late redelivery of an earlier run's. */
function answers(input: CoordinateInput, pending: PendingFire): boolean {
  if (pending.run !== ROUTINES.AGENT || pending.deferUntil !== undefined) return false;
  const madeAt = Date.parse(input.payload.comment?.created_at ?? "");
  return Number.isNaN(madeAt) || pending.firedAt === undefined || madeAt + 1000 > pending.firedAt;
}

async function dropUnasked(deps: Deps, input: CoordinateInput, event: AgentEvent): Promise<CoordinateResult> {
  await deps.logTransition({
    deliveryId: input.deliveryId || null,
    actor: actorOf(input),
    owner: input.owner,
    repo: input.repo,
    issueNumber: input.issueNumber,
    fromState: LABELS.AI_AGENT,
    event,
    toEffect: null,
    run: ROUTINES.AGENT,
    droppedReason: "not the answer to a fire: no agent run is out on this home issue",
    mode: "enforce",
  });
  return { outcome: "dropped_no_rule", from: LABELS.AI_AGENT, event };
}

async function proposed(report: Report, proposal: Proposal): Promise<CoordinateResult> {
  const { deps, input, agent, pending } = report;
  if (proposal.agent !== agent) return noop(report, `proposal refused: it is for the agent ${proposal.agent}, and this run is ${agent}'s`);
  const config = await deps.agentConfig(agent);
  if (!config) return noop(report, `proposal refused: ${agent} isn't in agents.json`);
  const home = await deps.getIssue(input.owner, input.repo, input.issueNumber);
  if (home?.state !== "open") return noop(report, "proposal refused: the home issue is closed");
  if (!home.body.includes(homeMarker(agent))) return noop(report, `proposal refused: the home issue doesn't carry ${agent}'s marker`);

  const kept = await recordOf(deps, input, agent);
  let record = await finishCreating(report, kept);
  // A "creating" that GitHub can't confirm: creating again could raise a duplicate and lose the first number, so this run raises nothing.
  if (record.raise?.state === "creating") {
    const { title } = record.raise;
    console.error(`${input.owner}/${input.repo}: ${agent}'s earlier raise "${title}" is unconfirmed on GitHub; not raising again`);
    await deps.setAgentRecord(agent, { ...record, raise: undefined });
    return noop(report, `proposal not raised: an earlier attempt to raise "${title}" can't be confirmed on GitHub, so it isn't created again; the next fire may raise it`);
  }
  // An issue already made for this proposal, by a delivery that failed after creating it: go on from there.
  const made = record.raise;
  const resumed = made?.issueNumber !== undefined && (made.firedAt === (pending.firedAt ?? null) || (made.state === "created" && made.title === proposal.title));
  if (!resumed) {
    record = await withOpenIssues(report, record);
    const cap = await capReached(report, record, config);
    if (cap) return overCap(report, record, cap);
    record = await create(report, record, proposal);
  }
  return finish(report, record);
}

/** An earlier delivery wrote "creating" and no more: whether GitHub made the
 * issue is unknown, so look for it, and count it if it's there. */
async function finishCreating({ deps, input, agent }: Report, record: AgentRecord): Promise<AgentRecord> {
  const { raise } = record;
  if (raise?.state !== "creating") return record;
  const found = await deps.findRaisedIssue(input.owner, input.repo, raise.title, homeMarker(agent));
  return found === null ? record : saveCreated(deps, agent, record, raise, found);
}

/** `openIssues` as GitHub has them now: the closed and the deleted dropped. */
async function withOpenIssues({ deps, input }: Report, record: AgentRecord): Promise<AgentRecord> {
  const states = await Promise.all(record.openIssues.map((n) => deps.getIssue(input.owner, input.repo, n)));
  return { ...record, openIssues: record.openIssues.filter((_, i) => states[i]?.state === "open") };
}

/** The cap that stops this raise, as the home issue is told it; null if none does. */
async function capReached({ deps, agent }: Report, record: AgentRecord, config: Agent): Promise<string | null> {
  if (!(await deps.agentSwitchedOn(agent))) return "its switch is off for this repo";
  const caps = capsOf(config);
  if (record.openIssues.length >= caps.openIssues) {
    return `it has ${record.openIssues.length} open (${record.openIssues.map((n) => `#${n}`).join(", ") || "none"}), and its cap is ${caps.openIssues} (\`openIssues\`)`;
  }
  if (record.raises >= caps.raisesPerDay) return `it has raised ${record.raises} today, and its cap is ${caps.raisesPerDay} a day (\`raisesPerDay\`)`;
  return null;
}

async function overCap(report: Report, record: AgentRecord, cap: string): Promise<CoordinateResult> {
  await say(report, `🛑 The \`${report.agent}\` agent proposed an issue, but it wasn't raised: ${cap}.`);
  return end(report, EVENTS.AGENT_ISSUE_PROPOSED, record, { outcome: "agent_cap_refused", reason: cap }, { refused: cap });
}

/** Creates the issue, once: "creating" is written first, the number after. */
async function create({ deps, input, agent, pending }: Report, record: AgentRecord, { title, body }: Proposal): Promise<AgentRecord> {
  const raise = { proposalId: input.deliveryId, firedAt: pending.firedAt ?? null, title, state: "creating" as const };
  await deps.setAgentRecord(agent, { ...record, raise });
  const issueNumber = await deps.createIssue(input.owner, input.repo, { title, body: raisedBody(agent, body) });
  return saveCreated(deps, agent, record, raise, issueNumber);
}

/** The issue exists: its number, and its place in the caps' counts, in one write. */
async function saveCreated(deps: Deps, agent: string, record: AgentRecord, raise: NonNullable<AgentRecord["raise"]>, issueNumber: number): Promise<AgentRecord> {
  const created: AgentRecord = {
    ...record,
    raises: record.raises + 1,
    openIssues: [...record.openIssues, issueNumber],
    raise: { ...raise, state: "created", issueNumber },
  };
  await deps.setAgentRecord(agent, created);
  return created;
}

/** The issue is there: ask for its triage, say so on the home issue (once), and end the run. */
async function finish(report: Report, record: AgentRecord): Promise<CoordinateResult> {
  const { raise } = record;
  const issue = raise?.issueNumber;
  if (!raise || issue === undefined) throw new Error(`no raised issue on ${report.agent}'s record`);
  if (raise.state !== "recorded") {
    // The agent's name goes in the new issue's own DO before triage starts (triage on or off), so the
    // PR built for it can be reviewed by the agent however the issue's text is later edited. Saved again on
    // every pass, so a retry after a crash still does it.
    await report.deps.setReviewAgentOf(issue, report.agent);
    // Triage dedupes on the issue, so it runs once; its line is kept ("triaged") before it is posted, so a retry
    // after a failed comment posts it again (a repeat beats a lost instruction), and "recorded" follows the comment.
    let note = raise.note;
    if (raise.state !== "triaged" || note === undefined) {
      note = await startTriage(report, issue);
      record = { ...record, raise: { ...raise, state: "triaged", note } };
      await report.deps.setAgentRecord(report.agent, record);
    }
    await say(report, note);
    record = { ...record, raise: { ...raise, note, state: "recorded" } };
    await report.deps.setAgentRecord(report.agent, record);
  }
  return end(report, EVENTS.AGENT_ISSUE_PROPOSED, record, { outcome: "agent_issue_proposed" }, { issue });
}

/** Hands the new issue to build triage, where the repo has it on; the line the home issue gets. */
async function startTriage({ deps, input }: Report, issue: number): Promise<string> {
  const add = `add \`${LABELS.AI_READY}\` or \`${LABELS.AI_DISCUSSING}\` to go ahead.`;
  if (!(await deps.buildTriageControls()).on) return `🤖 Raised #${issue}. Build triage is off for this repo, so it waits for a person: ${add}`;
  try {
    await triageRaisedIssue(deps, { owner: input.owner, repo: input.repo, issueNumber: issue });
  } catch (e) {
    console.error(`starting build triage on ${input.owner}/${input.repo}#${issue} failed:`, e instanceof Error ? e.message : e);
    return `⚠️ #${issue} was raised but triage didn't start; ${add}`;
  }
  return `🤖 Raised #${issue}, and sent it to build triage.`;
}

/** Nothing to raise, or a proposal refused as malformed or not this agent's: logged, no comment. */
async function noop(report: Report, reason: string): Promise<CoordinateResult> {
  const record = await recordOf(report.deps, report.input, report.agent);
  return end(report, EVENTS.AGENT_NOOP, record, { outcome: "agent_noop", reason }, { reason });
}

/** The run is over: its outcome on the record, then the rule, which clears the pending fire and logs `detail`. */
async function end(
  { deps, input, labels, agent, pending, reported }: Report,
  event: AgentEvent,
  record: AgentRecord,
  last: Omit<AgentLastOutcome, "at">,
  detail: Record<string, unknown>,
): Promise<CoordinateResult> {
  await deps.setAgentRecord(agent, { ...record, lastOutcome: { ...last, at: new Date().toISOString() } });
  const result = await applyEvent(deps, input, event, labels, { agent, ...detail });
  // The run is over: the next held trigger (a PR merged while it ran) may fire now. The outcome's other carrier is
  // still to come; remembered against the fire it came from, it isn't taken for the next run's answer.
  if (result.outcome === "applied") {
    const next = await releaseAfterRun(deps, input, labels, agent);
    if (next !== null) await deps.setAppliedOutcome(ROUTINES.AGENT, { run: ROUTINES.AGENT, firedAt: pending.firedAt ?? null, outcome: reported, releasedFire: next });
  }
  return result;
}

const say = ({ deps, input }: Report, text: string) => deps.commentOnIssue(input.owner, input.repo, input.issueNumber, `${text} ${BY}`);

/** The agent's record for today: a new Copenhagen date starts its raises at 0. */
async function recordOf(deps: Deps, home: IssueRef, agent: string): Promise<AgentRecord> {
  const { date } = copenhagen(Date.now());
  const kept = await deps.getAgentRecord(agent);
  return {
    openIssues: [],
    lastOutcome: null,
    ...kept,
    homeIssue: home.issueNumber,
    date,
    raises: kept?.date === date ? kept.raises : 0,
  };
}

/** The watchdog ended the agent's run (watchdog.ts): it reported nothing. */
export async function recordAgentExpired(deps: Deps, home: IssueRef, agent: string): Promise<void> {
  const record = await recordOf(deps, home, agent);
  await deps.setAgentRecord(agent, { ...record, lastOutcome: { outcome: "watchdog_expired", at: new Date().toISOString() } });
}
