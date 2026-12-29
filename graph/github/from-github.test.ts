import { describe, expect, it } from "vitest";
import { ROUTINES } from "../constants/routines";
import { EVENTS } from "../constants/events";
import { LABELS } from "../constants/labels";
import { BOT_LOGIN, COMMENT_SIGNATURE, isDiscussRound, parseOutcomeArtifact, translate, type WebhookPayload } from "./from-github";

function payload(overrides: Partial<WebhookPayload>): WebhookPayload {
  return { action: "unknown", sender: { login: "a-human", type: "User" }, ...overrides };
}

function outcomeComment(routine: string, json: unknown): string {
  return `Update.\n\n<!-- agent-outcome:${routine} -->\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\``;
}

describe("translate — issue labels", () => {
  it(`issues.labeled ${LABELS.AI_READY} -> labelled_ai_ready`, () => {
    expect(
      translate(payload({ action: "issues.labeled", label: { name: LABELS.AI_READY } })),
    ).toBe(EVENTS.LABELLED_AI_READY);
  });

  it(`issues.labeled ${LABELS.AUTO_RELEASING} -> labelled_auto_releasing`, () => {
    expect(
      translate(payload({ action: "issues.labeled", label: { name: LABELS.AUTO_RELEASING } })),
    ).toBe(EVENTS.LABELLED_AUTO_RELEASING);
  });

  it(`issues.labeled ${LABELS.AI_DISCUSSING} -> labelled_ai_discussing`, () => {
    expect(
      translate(payload({ action: "issues.labeled", label: { name: LABELS.AI_DISCUSSING } })),
    ).toBe(EVENTS.LABELLED_AI_DISCUSSING);
  });

  it("issues.labeled with an unrelated label -> null", () => {
    expect(
      translate(payload({ action: "issues.labeled", label: { name: "dependencies" } })),
    ).toBeNull();
  });
});

describe("translate — self-trigger guard", () => {
  it("drops any event whose sender is our own bot identity", () => {
    expect(
      translate(
        payload({
          action: "issues.labeled",
          label: { name: LABELS.AI_READY },
          sender: { login: BOT_LOGIN, type: "Bot" },
        }),
      ),
    ).toBeNull();
  });

  it("drops a comment carrying our own signature marker, even from a human-looking sender", () => {
    expect(
      translate(
        payload({
          action: "issue_comment.created",
          comment: { body: `discuss reply here\n${COMMENT_SIGNATURE}` },
        }),
      ),
    ).toBeNull();
  });

  it(`a plain comment with no marker still yields no event — '${LABELS.AI_DISCUSSING}' has no reducer rules`, () => {
    expect(
      translate(payload({ action: "issue_comment.created", comment: { body: "just a reply" } })),
    ).toBeNull();
  });
});

describe("translate — outcome artifacts (any loop, any marker)", () => {
  it("issue-build-loop's build_succeeded artifact -> build_succeeded", () => {
    expect(
      translate(
        payload({
          action: "issue_comment.created",
          comment: {
            body: outcomeComment(ROUTINES.ISSUE_BUILD_LOOP, {
              outcome: "build_succeeded",
              pr: 123,
            }),
          },
        }),
      ),
    ).toBe(EVENTS.BUILD_SUCCEEDED);
  });

  it("issue-build-loop's build_blocked artifact -> build_blocked", () => {
    expect(
      translate(
        payload({
          action: "issue_comment.created",
          comment: {
            body: outcomeComment(ROUTINES.ISSUE_BUILD_LOOP, {
              outcome: "build_blocked",
              reason: "CI-green cap tripped",
            }),
          },
        }),
      ),
    ).toBe(EVENTS.BUILD_BLOCKED);
  });

  it("auto-release-loop's release_blocked artifact -> release_blocked", () => {
    expect(
      translate(
        payload({
          action: "issue_comment.created",
          comment: {
            body: outcomeComment(ROUTINES.AUTO_RELEASE_LOOP, {
              outcome: "release_blocked",
              reason: "BLOCK: missing changelog entry",
            }),
          },
        }),
      ),
    ).toBe(EVENTS.RELEASE_BLOCKED);
  });

  it("auto-release-loop's release_published artifact -> release_published", () => {
    expect(
      translate(
        payload({
          action: "issue_comment.created",
          comment: {
            body: outcomeComment(ROUTINES.AUTO_RELEASE_LOOP, {
              outcome: "release_published",
              version: "18.0.0-beta3",
            }),
          },
        }),
      ),
    ).toBe(EVENTS.RELEASE_PUBLISHED);
  });

  it("is read even when posted under our own bot identity — this is not a self-trigger", () => {
    expect(
      translate(
        payload({
          action: "issue_comment.created",
          sender: { login: BOT_LOGIN, type: "Bot" },
          comment: {
            body: outcomeComment(ROUTINES.ISSUE_BUILD_LOOP, {
              outcome: "build_succeeded",
              pr: 123,
            }),
          },
        }),
      ),
    ).toBe(EVENTS.BUILD_SUCCEEDED);
  });

  it("marker present but malformed JSON -> null, not a throw", () => {
    expect(
      translate(
        payload({
          action: "issue_comment.created",
          comment: {
            body: `<!-- agent-outcome:${ROUTINES.ISSUE_BUILD_LOOP} -->\n\`\`\`json\nnot json\n\`\`\``,
          },
        }),
      ),
    ).toBeNull();
  });

  it("marker present but an unrecognised outcome shape -> null", () => {
    expect(
      translate(
        payload({
          action: "issue_comment.created",
          comment: {
            body: outcomeComment(ROUTINES.ISSUE_BUILD_LOOP, { outcome: "something_else" }),
          },
        }),
      ),
    ).toBeNull();
  });

  it("valid JSON but no marker at all -> null — this is just a normal comment", () => {
    expect(
      translate(
        payload({
          action: "issue_comment.created",
          comment: { body: '```json\n{"outcome":"build_succeeded","pr":123}\n```' },
        }),
      ),
    ).toBeNull();
  });
});

describe("translate — PR labels", () => {
  it(`pull_request.labeled ${LABELS.AUTO_REWORKING} -> labelled_auto_reworking`, () => {
    expect(
      translate(
        payload({ action: "pull_request.labeled", label: { name: LABELS.AUTO_REWORKING } }),
      ),
    ).toBe(EVENTS.LABELLED_AUTO_REWORKING);
  });

  it(`pull_request.labeled ${LABELS.AUTO_MERGING} -> labelled_auto_merging`, () => {
    expect(
      translate(
        payload({ action: "pull_request.labeled", label: { name: LABELS.AUTO_MERGING } }),
      ),
    ).toBe(EVENTS.LABELLED_AUTO_MERGING);
  });
});

describe("translate — the review", () => {
  it(`pull_request.labeled / unlabeled ${LABELS.AI_REVIEWING} -> labelled_ai_reviewing / unlabelled_ai_reviewing`, () => {
    expect(translate(payload({ action: "pull_request.labeled", label: { name: LABELS.AI_REVIEWING } }))).toBe(
      EVENTS.LABELLED_AI_REVIEWING,
    );
    expect(translate(payload({ action: "pull_request.unlabeled", label: { name: LABELS.AI_REVIEWING } }))).toBe(
      EVENTS.UNLABELLED_AI_REVIEWING,
    );
  });

  it(`the Worker's own ${LABELS.AI_REVIEWING} changes are dropped (self-trigger guard)`, () => {
    const sender = { login: BOT_LOGIN, type: "Bot" as const };
    expect(translate(payload({ action: "pull_request.labeled", label: { name: LABELS.AI_REVIEWING }, sender }))).toBeNull();
  });

  it("review-loop's three outcome artifacts", () => {
    const cases = [
      [{ outcome: "review_passed" }, EVENTS.REVIEW_PASSED],
      [{ outcome: "review_findings", findings: 2 }, EVENTS.REVIEW_FINDINGS],
      [{ outcome: "review_blocked", reason: "wrong approach" }, EVENTS.REVIEW_BLOCKED],
    ] as const;
    for (const [json, event] of cases) {
      const body = outcomeComment(ROUTINES.REVIEW_LOOP, json);
      expect(translate(payload({ action: "issue_comment.created", comment: { body } })), json.outcome).toBe(event);
    }
  });
});

describe("translate — outcomes that replace a session's label write", () => {
  it("rework_no_change, merge_blocked and discussion_capped", () => {
    const cases = [
      [ROUTINES.REWORK_LOOP, { outcome: "rework_no_change", reason: "nothing to push" }, EVENTS.REWORK_NO_CHANGE],
      [ROUTINES.MERGE_FLOW, { outcome: "merge_blocked", reason: "needs a code owner" }, EVENTS.MERGE_BLOCKED],
      [ROUTINES.ISSUE_DISCUSS_LOOP, { outcome: "discussion_capped" }, EVENTS.DISCUSSION_CAPPED],
    ] as const;
    for (const [routine, json, event] of cases) {
      const body = outcomeComment(routine, json);
      expect(translate(payload({ action: "issue_comment.created", comment: { body } })), json.outcome).toBe(event);
    }
  });

  it("discussion_agreed is read from issue-discuss-loop's signed comment; any other outcome in one is still dropped", () => {
    const signed = (json: object) => translate(payload({ action: "issue_comment.created", comment: { body: `Agreed.\n\n${COMMENT_SIGNATURE}\n${outcomeComment(ROUTINES.ISSUE_DISCUSS_LOOP, json)}` } }));
    expect(signed({ outcome: "discussion_agreed" })).toBe(EVENTS.DISCUSSION_AGREED);
    expect(signed({ outcome: "build_blocked", reason: "x" })).toBeNull();
  });

  it(`a build's PR handed its review reads as ${LABELS.AI_REVIEWING} added, only with the request`, () => {
    expect(translate(payload({ action: "orchestrator.review_requested", reviewRequest: { requestedBy: 364 } }))).toBe(EVENTS.LABELLED_AI_REVIEWING);
    expect(translate(payload({ action: "orchestrator.review_requested" }))).toBeNull();
  });
});

describe("translate — a specialist agent's outcomes", () => {
  it("agent_issue_proposed and agent_noop; a malformed proposal is an agent_noop", () => {
    const cases = [
      [{ outcome: "agent_issue_proposed", agent: "some-agent", title: "T", body: "B" }, EVENTS.AGENT_ISSUE_PROPOSED],
      [{ outcome: "agent_issue_proposed", agent: "some-agent", title: "", body: "B" }, EVENTS.AGENT_NOOP],
      [{ outcome: "agent_noop", agent: "some-agent", reason: "nothing found" }, EVENTS.AGENT_NOOP],
    ] as const;
    for (const [json, event] of cases) {
      expect(translate(payload({ action: "issue_comment.created", comment: { body: outcomeComment(ROUTINES.AGENT, json) } })), JSON.stringify(json)).toBe(event);
    }
  });

  const inDiscussion = (json: object, association = "OWNER") =>
    translate(
      payload({
        action: "issue_comment.created",
        issue: { state: "open", is_pr: false },
        comment: { body: outcomeComment(ROUTINES.AGENT, json), author_association: association, user_type: "User" },
      }),
    );

  it("agent_plan_agreed and agent_needs_person have their own events, so neither starts a discuss round", () => {
    expect(inDiscussion({ outcome: "agent_plan_agreed", agent: "some-agent" })).toBe(EVENTS.AGENT_PLAN_AGREED);
    expect(inDiscussion({ outcome: "agent_needs_person", agent: "some-agent", decision: "x" })).toBe(EVENTS.AGENT_NEEDS_PERSON);
  });

  it("agent_reply has none, on purpose: it is a discussion_reply, under the same trust gate", () => {
    expect(inDiscussion({ outcome: "agent_reply", agent: "some-agent" })).toBe(EVENTS.DISCUSSION_REPLY);
    expect(inDiscussion({ outcome: "agent_reply", agent: "some-agent" }, "NONE")).toBeNull();
  });

  it("isDiscussRound: issue-discuss-loop's signed comment, not its round cap or an outcome that quotes it", () => {
    expect(isDiscussRound(`Which one?\n${COMMENT_SIGNATURE}`)).toBe(true);
    expect(isDiscussRound("A reply.")).toBe(false);
    expect(isDiscussRound("<!-- issue-discuss-loop:capped -->")).toBe(false);
    expect(isDiscussRound(`${COMMENT_SIGNATURE}\n<!-- issue-discuss-loop:capped -->`)).toBe(false);
    expect(isDiscussRound(`${COMMENT_SIGNATURE}\n${outcomeComment(ROUTINES.AGENT, { outcome: "agent_reply", agent: "some-agent" })}`)).toBe(false);
  });
});

describe("translate — the release split", () => {
  it("a release_approved outcome -> release_approved", () => {
    const body = outcomeComment(ROUTINES.AUTO_RELEASE_LOOP, { outcome: "release_approved", pr: 220, sha: "abc", version: "2.1.0", merge_method: "merge" });
    expect(translate(payload({ action: "issue_comment.created", comment: { body } }))).toBe(EVENTS.RELEASE_APPROVED);
  });
});

describe("translate — the Worker's own hand-offs between items", () => {
  it("orchestrator.agent_scheduled -> agent_scheduled, only with a kebab-case agent id", () => {
    expect(translate(payload({ action: "orchestrator.agent_scheduled", agent: "some-agent" }))).toBe(EVENTS.AGENT_SCHEDULED);
    expect(translate(payload({ action: "orchestrator.agent_scheduled", agent: "Not Kebab" }))).toBeNull();
    expect(translate(payload({ action: "orchestrator.agent_scheduled" }))).toBeNull();
  });

  it("orchestrator.agent_discuss_requested -> agent_discuss_requested, only with a kebab-case agent id", () => {
    expect(translate(payload({ action: "orchestrator.agent_discuss_requested", agent: "some-agent" }))).toBe(EVENTS.AGENT_DISCUSS_REQUESTED);
    expect(translate(payload({ action: "orchestrator.agent_discuss_requested" }))).toBeNull();
  });

  it("orchestrator.pr_merged -> pr_merged, orchestrator.released -> released, each only with its data", () => {
    expect(translate(payload({ action: "orchestrator.pr_merged", shipped: { pr: 7, sha: "abc" } }))).toBe(EVENTS.PR_MERGED);
    expect(translate(payload({ action: "orchestrator.released", release: { version: "2.1.0", tag: "v2.1.0" } }))).toBe(EVENTS.RELEASED);
    expect(translate(payload({ action: "orchestrator.pr_merged" }))).toBeNull();
    expect(translate(payload({ action: "orchestrator.released" }))).toBeNull();
  });
});

describe("translate — rework push (native signal, not an outcome artifact)", () => {
  it("pull_request.synchronize -> rework_pushed unconditionally", () => {
    expect(translate(payload({ action: "pull_request.synchronize" }))).toBe(
      EVENTS.REWORK_PUSHED,
    );
  });

  it("is not identity-guarded — a push webhook can't be a self-authored write", () => {
    expect(
      translate(
        payload({ action: "pull_request.synchronize", sender: { login: BOT_LOGIN, type: "Bot" } }),
      ),
    ).toBe(EVENTS.REWORK_PUSHED);
  });
});

describe("translate — merge", () => {
  it("pull_request.closed with merged:true -> merged", () => {
    expect(
      translate(payload({ action: "pull_request.closed", pull_request: { merged: true } })),
    ).toBe(EVENTS.MERGED);
  });

  it("pull_request.closed with merged:false (just closed) -> null", () => {
    expect(
      translate(payload({ action: "pull_request.closed", pull_request: { merged: false } })),
    ).toBeNull();
  });
});

describe("translate — unmapped events", () => {
  it("an action with no case in the switch -> null, not a throw", () => {
    expect(translate(payload({ action: "pull_request.opened" }))).toBeNull();
  });
});

describe("translate — a loop's own label swap (native completion signal)", () => {
  it(`issues.labeled ${LABELS.PR_OPEN} / ${LABELS.AI_BLOCKED} -> build_succeeded / build_blocked`, () => {
    expect(translate(payload({ action: "issues.labeled", label: { name: LABELS.PR_OPEN } }))).toBe(EVENTS.BUILD_SUCCEEDED);
    expect(translate(payload({ action: "issues.labeled", label: { name: LABELS.AI_BLOCKED } }))).toBe(EVENTS.BUILD_BLOCKED);
  });

  it("removing a trigger label -> unlabelled_*, issues and PRs", () => {
    expect(translate(payload({ action: "issues.unlabeled", label: { name: LABELS.AI_READY } }))).toBe(EVENTS.UNLABELLED_AI_READY);
    expect(translate(payload({ action: "issues.unlabeled", label: { name: LABELS.AUTO_RELEASING } }))).toBe(
      EVENTS.UNLABELLED_AUTO_RELEASING,
    );
    expect(translate(payload({ action: "pull_request.unlabeled", label: { name: LABELS.AUTO_REWORKING } }))).toBe(
      EVENTS.UNLABELLED_AUTO_REWORKING,
    );
    expect(translate(payload({ action: "pull_request.unlabeled", label: { name: LABELS.AUTO_MERGING } }))).toBe(
      EVENTS.UNLABELLED_AUTO_MERGING,
    );
    expect(translate(payload({ action: "issues.unlabeled", label: { name: "bug" } }))).toBeNull();
  });

  it("the guard uses the bot login it's given (the Worker's App), and only that one", () => {
    const added = (login: string) =>
      payload({ action: "pull_request.labeled", label: { name: LABELS.AUTO_REWORKING }, sender: { login, type: "Bot" } });
    const app = { botLogin: "hifi-agent-orchestrator[bot]" };
    expect(translate(added("hifi-agent-orchestrator[bot]"), app), "the App's own label add").toBeNull();
    expect(translate(added("someone-else[bot]"), app)).toBe(EVENTS.LABELLED_AUTO_REWORKING);
    expect(translate(added("hifi-agent-orchestrator[bot]")), "no login passed: not ours").toBe(EVENTS.LABELLED_AUTO_REWORKING);
  });

  it("our own bot removing a label is not an event (self-trigger guard)", () => {
    expect(
      translate(
        payload({ action: "issues.unlabeled", label: { name: LABELS.AI_READY }, sender: { login: BOT_LOGIN, type: "Bot" } }),
      ),
    ).toBeNull();
  });

  it("issues.closed -> issue_closed", () => {
    expect(translate(payload({ action: "issues.closed" }))).toBe(EVENTS.ISSUE_CLOSED);
  });
});

describe("translate — discussion rounds (loop-dispatch's gates 2–7)", () => {
  const reply = (
    over: Partial<WebhookPayload> = {},
    comment: Partial<NonNullable<WebhookPayload["comment"]>> = {},
  ) =>
    payload({
      action: "issue_comment.created",
      comment: { body: "Option B, please", author_association: "OWNER", user_type: "User", ...comment },
      issue: { state: "open", is_pr: false },
      ...over,
    });

  it("a trusted human's reply on an open issue -> discussion_reply", () => {
    expect(translate(reply())).toBe(EVENTS.DISCUSSION_REPLY);
    expect(translate(reply({}, { author_association: "MEMBER" }))).toBe(EVENTS.DISCUSSION_REPLY);
  });

  it("each gate fails closed", () => {
    expect(translate(reply({}, { body: `Round 2 ${COMMENT_SIGNATURE}` })), "loop-signed").toBeNull();
    expect(translate(reply({}, { body: "  // for a colleague, not the loop" })), "// prefix").toBeNull();
    expect(translate(reply({}, { author_association: "CONTRIBUTOR" })), "untrusted").toBeNull();
    expect(translate(reply({}, { author_association: undefined })), "no association").toBeNull();
    expect(translate(reply({}, { user_type: "Bot" })), "bot author").toBeNull();
    expect(translate(reply({ issue: { state: "closed", is_pr: false } })), "closed").toBeNull();
    expect(translate(reply({ issue: { state: "open", is_pr: true } })), "PR").toBeNull();
    expect(translate(reply({ issue: undefined })), "no issue").toBeNull();
  });

  it("an outcome artifact still wins over the reply check", () => {
    const body = outcomeComment(ROUTINES.ISSUE_BUILD_LOOP, { outcome: "build_succeeded", pr: 123 });
    expect(translate(reply({}, { body }))).toBe(EVENTS.BUILD_SUCCEEDED);
  });
});

describe("parseOutcomeArtifact — collapsed-evidence layout", () => {
  const outcome = { outcome: "build_triage_rated", verdict: "build", reason: "Small, clear change." };
  const body = [
    "Build triage report: build. Evidence below.",
    "",
    "<details>",
    "<summary>Evidence</summary>",
    "",
    "1. Needs a person? No: the issue names the files.",
    "2. Clear requirements? Yes: three testable bullets.",
    "</details>",
    "",
    "<!-- agent-outcome:build-triage -->",
    "```json",
    JSON.stringify(outcome),
    "```",
  ].join("\n");

  it("returns the same outcome with the evidence collapsed above the marker", () => {
    expect(parseOutcomeArtifact(body)).toEqual(parseOutcomeArtifact(outcomeComment("build-triage", outcome)));
    expect(parseOutcomeArtifact(body)).not.toBeNull();
  });

  it("fails if the evidence holds a json fence (the first fence wins)", () => {
    const bad = body.replace("1. Needs", "```json\n{}\n```\n1. Needs");
    expect(parseOutcomeArtifact(bad)).toBeNull();
  });
});
