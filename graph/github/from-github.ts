// Turns a raw GitHub webhook payload into zero or one domain Event.
// This is the piece that was missing from the original design entirely —
// see 03-components.md §3.0. Every case here is grounded in a real label
// or event from loop-dispatch's actual routing table (route-event.sh) and
// the loop skills it fires, not invented.
//
// The label names matched below come from constants/labels.ts's LABELS
// constant, not retyped strings — so a rename there (see
// 10-label-rename.md) propagates here automatically instead of silently
// drifting out of sync. They're today's live spelling; the proposed
// rename is deferred until the basic lane works.
//
// build_succeeded/build_blocked/release_blocked/release_published are
// sourced from a loop's structured outcome comment (see
// 11-outcome-artifact.md) — four of six events that used to be
// "deliberately absent" here because the fact only existed as an agent's
// self-report. rework_pushed is NOT in that family, on purpose: a git push
// is a native, independently-observable GitHub event
// (pull_request.synchronize) — sourcing it from a self-reported comment
// would be a downgrade from what's already true today, not an upgrade.
// merge_gate_failed_* are still absent for a different reason: their
// deterministic source is a live re-check of CI/approval/conflict state
// (the same checks merge-flow itself runs), not something a comment can
// carry — that's the same category as the CI-aggregation stub below, not
// an outcome artifact.

import { isAgentId } from "../agents";
import { EVENTS, type Event } from "../constants/events";
import { LABELS } from "../constants/labels";
import { parseOutcomeShape } from "../outcomes";

export const BOT_LOGIN = "umbraco-mcp-ops[bot]"; // the default; the Worker passes its GitHub App's real login to translate()
export const COMMENT_SIGNATURE = "<!-- issue-discuss-loop -->"; // real marker, from issue-discuss-loop's SKILL.md
const CAPPED_SIGNATURE = "<!-- issue-discuss-loop:capped -->"; // its round-cap comment's

// Matches any loop's outcome marker (plugins/agent-outcomes's format),
// regardless of which routine wrote it — the outcome name inside the JSON
// is what decides the Event, not the marker's routine name, so this
// doesn't need to special-case each loop.
const OUTCOME_MARKER_PATTERN = /<!-- agent-outcome:[a-zA-Z0-9_-]+ -->/;

// Transport-specific: extracting JSON out of a comment body. The shape
// itself (what counts as a valid outcome) is shared with the direct-signal
// transport in routines/from-routine.ts — see ../outcomes.ts — so the two
// can't validate against two different ideas of "valid" as the catalog
// grows.
export function parseOutcomeArtifact(body: string | undefined) {
  if (!body || !OUTCOME_MARKER_PATTERN.test(body)) return null;
  const match = body.match(/```json\s*([\s\S]*?)\s*```/);
  if (!match) return null;
  try {
    return parseOutcomeShape(JSON.parse(match[1] ?? ""));
  } catch {
    return null;
  }
}

export type WebhookPayload = {
  action: string;
  sender?: { login: string; type: "Bot" | "User" };
  label?: { name: string };
  // The labels on the item in the delivery's own snapshot. GitHub fills it when the
  // delivery is sent, not as of the event, so it can already hold a label added after
  // this event: it can't tell which came first. Use the live labels, and the events
  // API for when a label was added.
  labels?: string[];
  comment?: { body: string; author_association?: string; user_type?: "Bot" | "User"; created_at?: string };
  // author_association: the issue opener's, for build triage's trust check.
  issue?: { state?: "open" | "closed"; is_pr?: boolean; author_association?: string };
  review?: { state: "approved" | "changes_requested" | "commented" };
  // head_sha: the PR's head as of this event. The Worker pins merges to the head
  // a person approved with LABELS.AUTO_MERGING (#594).
  // number, title, base_ref and head_ref: what a merge into a branch is handed on by (coordinate/agent-trigger.ts).
  pull_request?: {
    merged?: boolean;
    state?: string;
    body?: string | null;
    merge_commit_sha?: string | null;
    head_sha?: string | null;
    number?: number;
    title?: string;
    base_ref?: string | null;
    head_ref?: string | null;
  };
  // The Worker's own hand-offs between items (coordinate/), never a GitHub
  // payload: a merged PR's commit to each issue it closes, and a published
  // release's version to each issue waiting for one.
  shipped?: { pr: number; sha: string };
  release?: { version: string; tag: string };
  // A build's PR, handed its review (build_succeeded's `pr`): the Worker adds
  // LABELS.AI_REVIEWING there and runs the CI gate, as a person's label would.
  reviewRequest?: { requestedBy: number; agent?: string };
  // The specialist agent (graph/agents.ts) this fire is for: its daily run, or
  // an answer in the discussion on an issue it raised.
  agent?: string;
  // What an event-triggered agent fire (AGENT_TRIGGERED) is for: the merged PR, its title, and the version line to port it to.
  agentTrigger?: { pr: number; title: string; line: string };
  check_suite?: { conclusion: "success" | "failure" | null; status: "completed" | "in_progress" };
};

function isOwnBot(sender: WebhookPayload["sender"], botLogin: string): boolean {
  return sender?.login === botLogin;
}

/** A round issue-discuss-loop posted. Not its round-cap comment (which carries
 * another marker), nor a loop's outcome that quotes the signature. */
export function isDiscussRound(body: string): boolean {
  return body.includes(COMMENT_SIGNATURE) && !body.includes(CAPPED_SIGNATURE) && !OUTCOME_MARKER_PATTERN.test(body);
}

function hasOwnSignatureMarker(body: string | undefined): boolean {
  return !!body && body.includes(COMMENT_SIGNATURE);
}

// loop-dispatch's discussion-round gates 2–7 (route-event.sh's
// issue_comment case), all fail-closed. Gate 1, "the issue carries
// LABELS.AI_DISCUSSING", is the reducer's: DISCUSSION_REPLY only has a rule from
// that state. The self-marker gate (2) is checked by the caller first.
const TRUSTED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];
function isDiscussionReply(payload: WebhookPayload): boolean {
  const c = payload.comment;
  return (
    !!c &&
    !c.body.trimStart().startsWith("//") &&
    TRUSTED_ASSOCIATIONS.includes(c.author_association ?? "") &&
    c.user_type === "User" &&
    payload.issue?.state === "open" &&
    payload.issue.is_pr === false
  );
}

/**
 * `botLogin` is the orchestrator's own GitHub identity (its App's
 * `<slug>[bot]`): label changes it made come back as webhooks and are
 * dropped here, the self-trigger guard. The Worker passes its App's login;
 * without one, BOT_LOGIN (a login no one has) means nothing is dropped.
 */
export function translate(payload: WebhookPayload, { botLogin = BOT_LOGIN }: { botLogin?: string } = {}): Event | null {
  switch (payload.action) {
    case "issues.labeled":
      // Self-trigger guard, identity case — see 03-components.md §3.3.
      // Scoped to label webhooks specifically: a self-authored label write
      // is the actual risk here. Applying this identity check to every
      // payload (as an earlier version of this function did) would also
      // swallow a loop's own outcome comments below, since loops post
      // under the same bot identity — that's not a self-trigger to guard
      // against, it's the fact we want to read.
      if (isOwnBot(payload.sender, botLogin)) return null;
      switch (payload.label?.name) {
        case LABELS.AI_READY:
          return EVENTS.LABELLED_AI_READY;
        case LABELS.AUTO_RELEASING:
          return EVENTS.LABELLED_AUTO_RELEASING;
        case LABELS.AI_DISCUSSING:
          return EVENTS.LABELLED_AI_DISCUSSING;
        // issue-build-loop's own Step 3 swap. The same fact its outcome
        // comment carries, but native and reliably present (the comment
        // wasn't, in shadow run 1). Also how a late build leaves LABELS.AI_STUCK.
        case LABELS.PR_OPEN:
          return EVENTS.BUILD_SUCCEEDED;
        case LABELS.AI_BLOCKED:
          return EVENTS.BUILD_BLOCKED;
        default:
          return null;
      }

    case "issues.unlabeled":
      if (isOwnBot(payload.sender, botLogin)) return null;
      switch (payload.label?.name) {
        case LABELS.AI_READY:
          return EVENTS.UNLABELLED_AI_READY;
        case LABELS.AUTO_RELEASING:
          return EVENTS.UNLABELLED_AUTO_RELEASING;
        default:
          return null;
      }

    case "issues.closed":
      return EVENTS.ISSUE_CLOSED;

    case "issue_comment.created": {
      // Self-trigger guard, content-marker case — see 03-components.md §3.3.
      // issue-discuss-loop posts as the maintainer's own account on purpose,
      // so identity filtering (above) can't catch its own comments; the
      // signed marker is the only thing that does. The one signed comment read
      // is the round that reports the plan agreed.
      const outcome = parseOutcomeArtifact(payload.comment?.body);
      if (hasOwnSignatureMarker(payload.comment?.body)) {
        return outcome?.outcome === "discussion_agreed" ? EVENTS.DISCUSSION_AGREED : null;
      }

      // A loop's structured outcome artifact — see 11-outcome-artifact.md.
      // Deliberately not identity-guarded: this comment is posted under
      // the same bot identity a future reducer would use, but it's the
      // loop's own new fact, not an echo of anything we wrote.
      if (outcome) {
        switch (outcome.outcome) {
          case "build_succeeded":
            return EVENTS.BUILD_SUCCEEDED;
          case "build_blocked":
            return EVENTS.BUILD_BLOCKED;
          case "release_blocked":
            return EVENTS.RELEASE_BLOCKED;
          case "release_published":
            return EVENTS.RELEASE_PUBLISHED;
          case "release_approved":
            return EVENTS.RELEASE_APPROVED;
          case "review_passed":
            return EVENTS.REVIEW_PASSED;
          case "review_findings":
            return EVENTS.REVIEW_FINDINGS;
          case "review_blocked":
            return EVENTS.REVIEW_BLOCKED;
          case "merge_triage_tiered":
            return EVENTS.MERGE_TRIAGE_TIERED;
          case "build_triage_rated":
            return EVENTS.BUILD_TRIAGE_RATED;
          case "rework_no_change":
            return EVENTS.REWORK_NO_CHANGE;
          case "merge_blocked":
            return EVENTS.MERGE_BLOCKED;
          case "discussion_capped":
            return EVENTS.DISCUSSION_CAPPED;
          case "discussion_agreed":
            return EVENTS.DISCUSSION_AGREED;
          case "agent_issue_proposed":
            return EVENTS.AGENT_ISSUE_PROPOSED;
          case "agent_noop":
            return EVENTS.AGENT_NOOP;
          case "agent_plan_agreed":
            return EVENTS.AGENT_PLAN_AGREED;
          case "agent_needs_person":
            return EVENTS.AGENT_NEEDS_PERSON;
          // No case for agent_reply, on purpose: an agent's answer is an
          // ordinary reply, so it falls through to isDiscussionReply below.
        }
      }

      // A discussion round. Whether the issue is actually in LABELS.AI_DISCUSSING is
      // the reducer's call (see isDiscussionReply above).
      if (isDiscussionReply(payload)) return EVENTS.DISCUSSION_REPLY;
      return null;
    }

    case "pull_request.labeled":
      // Self-trigger guard, identity case — see the issues.labeled case above.
      if (isOwnBot(payload.sender, botLogin)) return null;
      switch (payload.label?.name) {
        case LABELS.AUTO_REWORKING:
          return EVENTS.LABELLED_AUTO_REWORKING;
        case LABELS.AUTO_MERGING:
          return EVENTS.LABELLED_AUTO_MERGING;
        case LABELS.AI_REVIEWING:
          return EVENTS.LABELLED_AI_REVIEWING;
        default:
          return null;
      }

    case "pull_request.unlabeled":
      if (isOwnBot(payload.sender, botLogin)) return null;
      switch (payload.label?.name) {
        case LABELS.AUTO_REWORKING:
          return EVENTS.UNLABELLED_AUTO_REWORKING;
        case LABELS.AUTO_MERGING:
          return EVENTS.UNLABELLED_AUTO_MERGING;
        case LABELS.AI_REVIEWING:
          return EVENTS.UNLABELLED_AI_REVIEWING;
        default:
          return null;
      }

    // rework-loop pushing a fix is a native, independently-observable
    // event — GitHub fires this the moment a PR's head branch gets a new
    // commit, regardless of who or what pushed it. No self-report needed,
    // no outcome artifact, no loop change: rework-loop already pushes in
    // its own Step 4; this just reads the webhook that action already
    // produces. Every push maps here; reduce() only acts on it when the PR
    // is in LABELS.AUTO_REWORKING, and elsewhere it's a CONTEXTUAL_EVENT that the
    // coordinator ignores without logging (see graph.ts).
    case "pull_request.synchronize":
      return EVENTS.REWORK_PUSHED;

    // check_suite.completed is deliberately absent here, not a gap: deciding
    // MERGE_GATE_FAILED_SOFT/HARD needs facts this pure function structurally
    // can't have (the full check-run list for the SHA, review state,
    // mergeability — not just this one payload) — that's I/O. Falls to
    // `default` below; worker/src/coordinate/webhook.ts's coordinateWebhook
    // intercepts this action BEFORE translate() is ever called for it, and
    // does the real, independently-fetched aggregation itself — see
    // graph/github/merge-gate.ts.

    case "pull_request.closed":
      if (payload.pull_request?.merged) return EVENTS.MERGED;
      return null;

    // The Worker's own hand-offs (see WebhookPayload's shipped / release).
    case "orchestrator.pr_merged":
      return payload.shipped ? EVENTS.PR_MERGED : null;
    case "orchestrator.build_triage_requested":
      return EVENTS.BUILD_TRIAGE_REQUESTED;
    case "orchestrator.review_requested":
      return payload.reviewRequest ? EVENTS.LABELLED_AI_REVIEWING : null;
    case "orchestrator.released":
      return payload.release ? EVENTS.RELEASED : null;
    case "orchestrator.agent_scheduled":
      return isAgentId(payload.agent) ? EVENTS.AGENT_SCHEDULED : null;
    case "orchestrator.agent_triggered":
      return isAgentId(payload.agent) && payload.agentTrigger ? EVENTS.AGENT_TRIGGERED : null;
    case "orchestrator.agent_discuss_requested":
      return isAgentId(payload.agent) ? EVENTS.AGENT_DISCUSS_REQUESTED : null;

    default:
      return null;
  }
}
