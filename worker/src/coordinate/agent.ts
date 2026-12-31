// A specialist agent's raise outcome (23-specialist-agents.md): the
// issues it proposes, which the Worker creates and sends to build triage, or
// nothing (agent_noop). The judgement is the agent's skill's; the Worker checks
// that the report answers its own fire, and the agent's caps. The caps' counts
// and the steps of a raise are in the agent's own DO (AgentRecord, types.ts's agentKey), so
// a repeat or a crash raises each issue once; only a crash mid-create looks on GitHub (finishCreating).
// What the Worker has to say about a run goes there too (AgentRecord's `notes`): only the raised issue is written to GitHub.

import { capsOf, copenhagen, homeMarker, raisedBody, raisedBy, type Agent } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { parseOutcomeArtifact } from "@orchestrator/graph/github/from-github";
import type { Outcome, ProposedIssue } from "@orchestrator/graph/outcomes";
import {
  MAX_AGENT_NOTES,
  actorOf,
  depsFor,
  type AgentLastOutcome,
  type AgentRaise,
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
import { reportedOutcome } from "./outcome-dedupe";

type Proposal = Extract<Outcome, { outcome: "agent_issue_proposed" }>;
type AgentEvent = typeof EVENTS.AGENT_ISSUE_PROPOSED | typeof EVENTS.AGENT_NOOP;
/** One accepted report: the run it ends, and the agent the Worker fired it for. */
type Report = { deps: Deps; input: CoordinateInput; labels: string[]; agent: string; pending: PendingFire; reported: string };

/** A raise run's report arrives on the agent's home issue, but the run is in the agent's own DO: hands it over there, and
 * says whose it was. Null when it is for this DO: any other event, one that is in the agent's DO already, or the answer to
 * a run this issue's own DO still tracks (fired before agents had their own). */
export async function handToAgent(deps: Deps, input: CoordinateInput): Promise<CoordinateResult | null> {
  if (input.agent) return null;
  const reported = reportedOutcome(input.payload)?.outcome;
  if (reported !== "agent_issue_proposed" && reported !== "agent_noop") return null;
  if (!(await deps.getLabels(input.owner, input.repo, input.issueNumber)).includes(LABELS.AI_AGENT)) return null;
  if ((await deps.getPendingFire())?.run === ROUTINES.AGENT) return null;
  // Whose home it is, by its marker only: the report's own agent field is the commenter's word, and this runs before trustedAuthor.
  const home = await deps.getIssue(input.owner, input.repo, input.issueNumber);
  const agent = raisedBy(home?.body ?? "");
  if (!agent) return null;
  await deps.forward({ owner: input.owner, repo: input.repo, issueNumber: input.issueNumber }, input.payload, input.deliveryId, agent);
  return { outcome: "handed_to_agent", agent };
}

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
  const { deps, input, agent } = report;
  if (proposal.agent !== agent) return noop(report, `proposal refused: it is for the agent ${proposal.agent}, and this run is ${agent}'s`);
  const config = await deps.agentConfig(agent);
  if (!config) return noop(report, `proposal refused: ${agent} isn't in agents.json`);
  const home = await deps.getIssue(input.owner, input.repo, input.issueNumber);
  if (home?.state !== "open") return noop(report, "proposal refused: the home issue is closed");
  if (!home.body.includes(homeMarker(agent))) return noop(report, `proposal refused: the home issue doesn't carry ${agent}'s marker`);

  const record = await finishCreating(report, await recordOf(deps, input, agent));
  return raiseAll(report, record, config, "issues" in proposal ? proposal.issues : [proposal]);
}

const raisesOf = (record: AgentRecord): AgentRaise[] => record.raiseList ?? (record.raise ? [record.raise] : []);
const withRaises = (record: AgentRecord, raises: AgentRaise[]): AgentRecord => ({
  ...record,
  raise: raises.length === 1 ? raises[0] : undefined,
  raiseList: raises.length > 1 ? raises : undefined,
});

/** Raises the proposed issues in order, each once, up to the first that a cap
 * stops; then says so in one note on the record, and ends the run. Each
 * step is kept before the next, so a retry goes on from where this stopped. */
async function raiseAll(report: Report, record: AgentRecord, config: Agent, items: ProposedIssue[]): Promise<CoordinateResult> {
  const { deps, input, agent } = report;
  const firedAt = report.pending.firedAt ?? null;
  const kept = raisesOf(record);

  // The note was made already, by a delivery that failed after that: only the run's end is left.
  const told = kept.filter((r) => r.firedAt === firedAt && r.state === "recorded");
  if (told.length > 0) return endRaised(report, record, items, told, record.lastOutcome?.reason);

  // The issues already made: this fire's by their place in the list; an earlier fire's that no note was made of, by title.
  let raises: AgentRaise[] = items.flatMap(({ title }, index) => {
    const made = kept.find((r) => r.issueNumber !== undefined && (r.firedAt === firedAt ? (r.index ?? 0) === index : r.state !== "recorded" && r.title === title));
    return made ? [{ ...made, firedAt, index }] : [];
  });

  // Why the rest isn't raised; null while nothing stops it.
  let stop: string | null = null;
  // A "creating" that GitHub can't confirm: creating again could raise a duplicate and lose the first number, so this
  // run creates nothing more. It stays on the record until the note is made, so a retry doesn't create it either.
  const unconfirmed = kept.find((r) => r.state === "creating");
  if (unconfirmed) {
    console.error(`${input.owner}/${input.repo}: ${agent}'s earlier raise "${unconfirmed.title}" is unconfirmed on GitHub; not raising again`);
    stop = `an earlier attempt to raise "${unconfirmed.title}" can't be confirmed on GitHub, so it isn't created again; the next fire may raise it`;
  }
  const save = async (raise: AgentRaise) => {
    raises = [...raises.filter((r) => r.index !== raise.index), raise];
    record = withRaises(record, unconfirmed ? [...raises, unconfirmed] : raises);
    await deps.setAgentRecord(agent, record);
  };

  const createdNow: number[] = [];
  for (const [index, item] of items.entries()) {
    let raise = raises.find((r) => r.index === index);
    if (!raise) {
      if (stop === null) {
        record = await withOpenIssues(report, record, createdNow);
        stop = await capReached(report, record, config);
      }
      if (stop !== null) continue;
      // Created once: "creating" is written first; the number, and its place in the caps' counts, after, in one write.
      raise = { proposalId: input.deliveryId, firedAt, index, title: item.title, state: "creating" };
      await save(raise);
      const issueNumber = await deps.createIssue(input.owner, input.repo, { title: item.title, body: raisedBody(agent, item.body) });
      createdNow.push(issueNumber);
      record = counted(record, issueNumber);
      raise = { ...raise, state: "created", issueNumber };
      await save(raise);
    }
    const issue = raise.issueNumber;
    if (issue === undefined) throw new Error(`${agent}'s raise ${index} has no issue number`);
    // The agent's name goes in the new issue's own DO before triage starts (triage on or off), so the
    // PR built for it can be reviewed by the agent however the issue's text is later edited. Saved again on
    // every pass, so a retry after a crash still does it.
    await deps.setReviewAgentOf(issue, agent);
    // Triage dedupes on the issue, so it runs once; its line is kept ("triaged") until the note at the end, so a
    // retry still has it.
    if (raise.state !== "triaged" || raise.note === undefined) await save({ ...raise, state: "triaged", note: await startTriage(report, issue) });
  }

  if (raises.length === 0) {
    if (!unconfirmed) return overCap(report, record, stop ?? "no cap reached", items.length);
    await deps.setAgentRecord(agent, withRaises(record, []));
    return noop(report, `proposal not raised: ${stop}`);
  }

  raises.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const left = items.filter((_, index) => !raises.some((r) => r.index === index)).map(({ title }) => `\`${title.replace(/`/g, "'")}\``);
  const lines = raises.map((r) => r.note ?? "");
  if (left.length > 0) lines.push(`🛑 The \`${agent}\` agent also proposed ${left.join(", ")}, not raised: ${stop}.`);
  // "recorded" and the note in one write, with the reason a retry would need.
  const reason = left.length > 0 ? (stop ?? undefined) : undefined;
  record = { ...noted(withRaises(record, raises.map((r) => ({ ...r, state: "recorded" as const }))), lines.join("\n")), lastOutcome: raisedOutcome(reason) };
  await deps.setAgentRecord(agent, record);
  return endRaised(report, record, items, raises, reason);
}

const raisedOutcome = (reason?: string): AgentLastOutcome => ({ outcome: "agent_issue_proposed", ...(reason && { reason }), at: new Date().toISOString() });

/** Ends a run that raised something: which issues, and why any others weren't. */
function endRaised(report: Report, record: AgentRecord, items: ProposedIssue[], raises: AgentRaise[], reason?: string): Promise<CoordinateResult> {
  const issues = raises.flatMap((r) => r.issueNumber ?? []);
  const detail = items.length === 1 ? { issue: issues[0] } : { issues, ...(reason && { refused: reason }) };
  return end(report, EVENTS.AGENT_ISSUE_PROPOSED, record, raisedOutcome(reason), detail);
}

/** An earlier delivery wrote "creating" and no more: whether GitHub made the
 * issue is unknown, so look for it, and count it if it's there. */
async function finishCreating({ deps, input, agent }: Report, record: AgentRecord): Promise<AgentRecord> {
  const raises = raisesOf(record);
  const raise = raises.find((r) => r.state === "creating"); // at most one: nothing is created after it
  if (!raise) return record;
  const found = await deps.findRaisedIssue(input.owner, input.repo, raise.title, homeMarker(agent));
  if (found === null) return record;
  const created = withRaises(counted(record, found), raises.map((r) => (r === raise ? { ...r, state: "created", issueNumber: found } : r)));
  await deps.setAgentRecord(agent, created);
  return created;
}

/** A raised issue's place in the caps' counts. */
const counted = (record: AgentRecord, issue: number): AgentRecord => ({ ...record, raises: record.raises + 1, openIssues: [...record.openIssues, issue] });

/** `openIssues` as GitHub has them now: the closed and the deleted dropped, but not
 * one created a moment ago (`justCreated`), which GitHub may not serve yet. */
async function withOpenIssues({ deps, input }: Report, record: AgentRecord, justCreated: number[]): Promise<AgentRecord> {
  const states = await Promise.all(record.openIssues.map(async (n) => justCreated.includes(n) || (await deps.getIssue(input.owner, input.repo, n))?.state === "open"));
  return { ...record, openIssues: record.openIssues.filter((_, i) => states[i]) };
}

/** The cap that stops this raise, as the note says it; null if none does. */
async function capReached({ deps, agent }: Report, record: AgentRecord, config: Agent): Promise<string | null> {
  if (!(await deps.agentSwitchedOn(agent))) return "its switch is off for this repo";
  const caps = capsOf(config);
  const raisesPerDay = deps.caps.agentRaisesPerDay ?? caps.raisesPerDay;
  if (record.openIssues.length >= caps.openIssues) {
    return `it has ${record.openIssues.length} open (${record.openIssues.map((n) => `#${n}`).join(", ") || "none"}), and its cap is ${caps.openIssues} (\`openIssues\`)`;
  }
  if (record.raises >= raisesPerDay) return `it has raised ${record.raises} today, and its cap is ${raisesPerDay} a day (\`raisesPerDay\`)`;
  return null;
}

async function overCap(report: Report, record: AgentRecord, cap: string, proposed: number): Promise<CoordinateResult> {
  const what = proposed === 1 ? "an issue, but it wasn't raised" : `${proposed} issues, but none was raised`;
  const told = noted(record, `🛑 The \`${report.agent}\` agent proposed ${what}: ${cap}.`);
  return end(report, EVENTS.AGENT_ISSUE_PROPOSED, told, { outcome: "agent_cap_refused", reason: cap }, { refused: cap });
}

/** Hands the new issue to build triage, where the repo has it on; its line in the note. */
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

/** Nothing to raise (a malformed proposal reads as that too): logged. A proposal refused here is also noted. */
async function noop(report: Report, reason: string): Promise<CoordinateResult> {
  const kept = await recordOf(report.deps, report.input, report.agent);
  const record = report.reported === "agent_issue_proposed" ? noted(kept, `🛑 The \`${report.agent}\` agent's report raised nothing: ${reason}.`) : kept;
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

/** The record with one more note. */
const noted = (record: AgentRecord, text: string): AgentRecord => ({
  ...record,
  notes: [...(record.notes ?? []), { text, at: new Date().toISOString() }].slice(-MAX_AGENT_NOTES),
});

/** A note on the agent's record about its run: what an issue's own run gets as a comment (routine-signal.ts's blocked). */
export async function noteOnAgent(deps: Deps, home: IssueRef, agent: string, text: string): Promise<void> {
  await deps.setAgentRecord(agent, noted(await recordOf(deps, home, agent), text));
}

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
