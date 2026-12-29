// A specialist agent in the discussion on an issue it raised
// (23-specialist-agents.md): it is the other side of issue-discuss-loop's
// questions. That loop's comment fires the agent; its answer (agent_reply) is an
// ordinary discussion reply, so it fires the next round. It ends with the plan
// agreed (the Worker takes LABELS.AI_DISCUSSING off and re-triages), a decision
// for a person, or the agent's replies used up (both LABELS.AI_BLOCKED). What to
// answer is the skill's; the Worker counts, and checks who spoke last.
// A person's discussion ends here too, once they agree the plan (discussionAgreed).

import { homeMarker, MAX_AGENT_REPLIES, raisedBy } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS, type Event } from "@orchestrator/graph/constants/events";
import { COMMENT_SIGNATURE, isDiscussRound, parseOutcomeArtifact } from "@orchestrator/graph/github/from-github";
import { actorOf, depsFor, type CoordinateInput, type CoordinateResult, type Deps, type IssueComment } from "./types";
import { applyEvent, deriveState } from "./apply";
import { TRUSTED_ASSOCIATIONS, trustedAuthor } from "./release";

const BY = "(Automatic, from the orchestrator.)";

/** The outcomes that use up an agent's MAX_AGENT_REPLIES. */
const ANSWERS: ReadonlySet<string> = new Set(["agent_reply", "agent_plan_agreed"]);

/** issue-discuss-loop's comment on an agent's issue: the hand-off to that agent,
 * or null when it doesn't apply. The cheap checks come first, since this
 * looks at every comment. */
export async function agentDiscussRequest(deps: Deps, input: CoordinateInput): Promise<CoordinateInput | null> {
  const { comment, issue } = input.payload;
  if (!comment || !isDiscussRound(comment.body) || issue?.state !== "open" || issue.is_pr) return null;
  // Anyone can write the signature: only a trusted author's starts a run.
  if (!(await trustedAuthor(deps, input))) return null;
  if (deriveState(await deps.getLabels(input.owner, input.repo, input.issueNumber)) !== LABELS.AI_DISCUSSING) return null;
  const home = await deps.getIssue(input.owner, input.repo, input.issueNumber);
  // The marker is text anyone can write: only an issue the App opened counts as an agent's.
  const agent = (await openedByApp(deps, home?.author)) ? raisedBy(home?.body ?? "") : null;
  if (!agent || !(await deps.agentSwitchedOn(agent))) return null;
  if (!(await deps.agentConfig(agent))?.hooks.includes("discuss")) return null;
  return { ...input, payload: { ...input.payload, action: "orchestrator.agent_discuss_requested", agent } };
}

/** Fires the agent, or hands the issue to a person once it has used up its replies. */
export async function agentDiscussRequested(deps: Deps, input: CoordinateInput, labels: string[]): Promise<CoordinateResult> {
  const agent = input.payload.agent;
  // An agreed plan counts too: triage can send the issue back to discussion, so an agent that only agrees still has to end.
  const replies = (await allComments(deps, input)).filter((c) => isTrustedUser(c.authorAssociation, c.userType) && ANSWERS.has(parseOutcomeArtifact(c.body)?.outcome ?? "")).length;
  if (replies < MAX_AGENT_REPLIES) return applyEvent(deps, input, EVENTS.AGENT_DISCUSS_REQUESTED, labels, { agent });
  const capped = await applyEvent(deps, input, EVENTS.AGENT_DISCUSS_CAPPED, labels, { agent, replies });
  if (capped.outcome === "applied") {
    await sayBestEffort(
      deps,
      input,
      EVENTS.AGENT_DISCUSS_CAPPED,
      `🛑 The agent and the discussion didn't converge: \`${agent}\` has answered ${replies} times, the most it may on one issue. ` +
        `A person needs to settle what's still open, then add \`${LABELS.AI_READY}\` to build it.`,
    );
  }
  return capped;
}

/** agent_plan_agreed: the agent agreed the plan on an issue it raised. */
export async function agentPlanAgreed(deps: Deps, input: CoordinateInput, labels: string[]): Promise<CoordinateResult> {
  const event = EVENTS.AGENT_PLAN_AGREED;
  const outcome = parseOutcomeArtifact(input.payload.comment?.body);
  if (outcome?.outcome !== "agent_plan_agreed" || !reporterTrusted(input)) return { outcome: "no_event" };
  // Not in a discussion: the table has no rule, so it's dropped and logged.
  if (deriveState(labels) !== LABELS.AI_DISCUSSING) return applyEvent(deps, input, event, labels);
  if (!(await raisedByAgent(deps, input, outcome.agent))) return drop(deps, input, event, `not an open issue ${outcome.agent} raised`);
  if (!(await followsDiscussRound(deps, input))) return drop(deps, input, event, "the newest comment before it isn't issue-discuss-loop's, so the discussion stays open");
  return endAgreed(deps, input, event, labels, `\`${outcome.agent}\` agreed the plan`, { agent: outcome.agent });
}

/** discussion_agreed: a person agreed the plan, by issue-discuss-loop's reading.
 * The Worker checks the facts: who reported it, and that no person commented since. */
export async function discussionAgreed(deps: Deps, input: CoordinateInput, labels: string[]): Promise<CoordinateResult> {
  const event = EVENTS.DISCUSSION_AGREED;
  if (!reporterTrusted(input)) return { outcome: "no_event" };
  // Not in a discussion: the table has no rule, so it's dropped and logged.
  if (deriveState(labels) !== LABELS.AI_DISCUSSING) return applyEvent(deps, input, event, labels);
  if (input.payload.issue?.state !== "open") return drop(deps, input, event, "not an open issue");
  if (await personCommentedSince(deps, input)) return drop(deps, input, event, "a person commented after it, so the discussion stays open");
  return endAgreed(deps, input, event, labels, "The plan is agreed");
}

/**
 * Takes LABELS.AI_DISCUSSING off and triages the agreed body, as when a person
 * takes it off (buildTriageAfterDiscussion). The Worker's own removal comes back
 * as its bot's and is ignored, so the triage is asked for here. `said` opens the
 * comment when that doesn't happen.
 */
async function endAgreed(deps: Deps, input: CoordinateInput, event: Event, labels: string[], said: string, detail?: { agent: string }): Promise<CoordinateResult> {
  const agreed = await applyEvent(deps, input, event, labels, detail);
  if (agreed.outcome !== "applied") return agreed;
  const next = `add \`${LABELS.AI_READY}\` to build it.`;
  if (!(await deps.buildTriageControls()).on) {
    await sayBestEffort(deps, input, event, `🤝 ${said}. Build triage is off for this repo, so it waits for a person: ${next}`);
    return agreed;
  }
  try {
    return await applyEvent(deps, input, EVENTS.BUILD_TRIAGE_REQUESTED, labels.filter((l) => l !== LABELS.AI_DISCUSSING));
  } catch (e) {
    // The label is off already, so a redelivery couldn't repeat this: say it instead.
    console.error(`re-triaging ${input.owner}/${input.repo}#${input.issueNumber} failed:`, e instanceof Error ? e.message : e);
    await sayBestEffort(deps, input, event, `⚠️ ${said}, but triage didn't start; ${next}`);
    return agreed;
  }
}

/** agent_needs_person: a decision the agent can't make. A person takes it from here. */
export async function agentNeedsPerson(deps: Deps, input: CoordinateInput, labels: string[]): Promise<CoordinateResult> {
  const event = EVENTS.AGENT_NEEDS_PERSON;
  const outcome = parseOutcomeArtifact(input.payload.comment?.body);
  if (outcome?.outcome !== "agent_needs_person" || !reporterTrusted(input)) return { outcome: "no_event" };
  if (deriveState(labels) !== LABELS.AI_DISCUSSING) return applyEvent(deps, input, event, labels);
  if (!(await raisedByAgent(deps, input, outcome.agent))) return drop(deps, input, event, `not an open issue ${outcome.agent} raised`);
  const { agent, decision } = outcome;
  const blocked = await applyEvent(deps, input, event, labels, { agent, decision });
  if (blocked.outcome === "applied") {
    await sayBestEffort(
      deps,
      input,
      event,
      `🧭 \`${agent}\` needs a person to decide: ${decision}\n\nOnce it's decided, add \`${LABELS.AI_DISCUSSING}\` to carry on the discussion or \`${LABELS.AI_READY}\` to build it.`,
    );
  }
  return blocked;
}

const isTrustedUser = (association: string | undefined, type: string | undefined): boolean => type === "User" && TRUSTED_ASSOCIATIONS.includes(association ?? "");

/** The report is a comment by a user with write access, as a discussion reply must
 * be. A routine's signal isn't enough: it has no place in the thread to check. */
const reporterTrusted = ({ payload: { comment } }: CoordinateInput): boolean => isTrustedUser(comment?.author_association, comment?.user_type);

async function raisedByAgent(deps: Deps, input: CoordinateInput, agent: string): Promise<boolean> {
  const issue = await deps.getIssue(input.owner, input.repo, input.issueNumber);
  return issue?.state === "open" && issue.body.includes(homeMarker(agent)) && (await openedByApp(deps, issue.author));
}

/** Whether the App's bot opened the issue; unknown on either side fails closed. */
async function openedByApp(deps: Deps, author: string | null | undefined): Promise<boolean> {
  const bot = await deps.botLogin();
  return bot !== null && !!author && author === bot;
}

/** A notice after the label has moved is best-effort: a throw would unmark the
 * delivery, and a redelivery can't repeat a label change that already happened. */
async function sayBestEffort(deps: Deps, input: CoordinateInput, event: Event, text: string): Promise<void> {
  try {
    await say(deps, input, event, text);
  } catch (e) {
    console.error(`notice on ${input.owner}/${input.repo}#${input.issueNumber} failed:`, e instanceof Error ? e.message : e);
  }
}

const allComments = (deps: Deps, { owner, repo, issueNumber }: CoordinateInput): Promise<IssueComment[]> =>
  deps.commentsSince(owner, repo, issueNumber, new Date(0).toISOString());

/** Whether the newest comment before the report is issue-discuss-loop's: a
 * person who replied since then wins. The Worker's own notices (a rate-limited
 * fire, say) are nobody's reply, so they don't count. */
async function followsDiscussRound(deps: Deps, input: CoordinateInput): Promise<boolean> {
  const report = input.payload.comment;
  const bot = await deps.botLogin();
  const byBot = (c: IssueComment) => bot !== null && c.login === bot;
  const thread = (await allComments(deps, input)).filter((c) => !byBot(c) || isDiscussRound(c.body));
  const at = thread.map((c) => c.body === report?.body && c.createdAt === report.created_at).lastIndexOf(true);
  // Not listed (GitHub lags, or it was edited): judge by the newest there is.
  const before = at === -1 ? thread.at(-1) : thread[at - 1];
  return before !== undefined && isDiscussRound(before.body) && (byBot(before) || TRUSTED_ASSOCIATIONS.includes(before.authorAssociation));
}

/** The loop's signature as a line of its own. A person's reply that quotes a
 * round puts `> ` before it, so a quote doesn't pass for the loop's comment. */
const signedOnItsOwnLine = (body: string): boolean => body.split(/\r?\n/).some((line) => line.trim() === COMMENT_SIGNATURE);

/** Whether a person commented after the report. The loop posts as a person's
 * account, so its own comments are told by their signature or outcome. From the
 * report's own second on: GitHub's times are no finer, and a person's comment wins. */
async function personCommentedSince(deps: Deps, input: CoordinateInput): Promise<boolean> {
  const reportedAt = Date.parse(input.payload.comment?.created_at ?? "");
  return (await allComments(deps, input)).some(
    // No time on the report (never from GitHub): every comment counts, so it fails closed.
    (c) => !(Date.parse(c.createdAt) < reportedAt) && c.userType === "User" && !signedOnItsOwnLine(c.body) && !parseOutcomeArtifact(c.body),
  );
}

/** A report the Worker doesn't accept: a row saying why, and nothing else. */
async function drop(deps: Deps, input: CoordinateInput, event: Event, droppedReason: string): Promise<CoordinateResult> {
  await deps.logTransition({
    deliveryId: input.deliveryId || null,
    actor: actorOf(input),
    owner: input.owner,
    repo: input.repo,
    issueNumber: input.issueNumber,
    fromState: LABELS.AI_DISCUSSING,
    event,
    toEffect: null,
    run: null,
    droppedReason,
    mode: depsFor(deps, event).mode,
  });
  return { outcome: "dropped_no_rule", from: LABELS.AI_DISCUSSING, event };
}

const say = (deps: Deps, input: CoordinateInput, event: Event, text: string) =>
  depsFor(deps, event).io.commentOnIssue(input.owner, input.repo, input.issueNumber, `${text} ${BY}`);
