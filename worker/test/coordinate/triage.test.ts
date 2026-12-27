// Triage: on a repo with triage switched on, a passed review goes to
// triage-loop; its triage_tiered outcome merges the PR (the repo allows the
// tier, no guardrail file, the rated head, a clear gate) or hands it to a person.
import { describe, expect, it, vi } from "vitest";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import type { MergePolicy } from "@orchestrator/graph/triage";
import { coordinateWebhook, type Deps } from "../../src/coordinate";
import { fakeDeps, gateFacts, input } from "./helpers";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const PR = 412;
const HEAD = "1".repeat(40);

const outcome = (routine: string, json: Record<string, unknown>, association = "OWNER") =>
  input({
    deliveryId: `d-${routine}`,
    payload: {
      action: "issue_comment.created",
      sender: { login: "hifi-phil", type: "User" },
      comment: { author_association: association, body: `Done.\n\n<!-- agent-outcome:${routine} -->\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`` },
    },
  });
const tiered = (tier: string, extra: Record<string, unknown> = {}, association?: string) =>
  outcome("triage-loop", { outcome: "triage_tiered", tier, head: HEAD, driver: "README.md: docs", ...extra }, association);

const controls = (on: boolean, tiers: string[] = []) => vi.fn(async () => ({ on, policy: new Set(tiers) as MergePolicy }));
const triaging = (over: Partial<Deps> = {}) =>
  fakeDeps({
    getLabels: vi.fn(async () => [LABELS.AI_TRIAGING]),
    triageControls: controls(true, ["d"]),
    getMergeGateFacts: vi.fn(async () => gateFacts({ headSha: HEAD })),
    ...over,
  });

describe("review_passed with triage", () => {
  it("triage switched on: to AI_TRIAGING, firing triage-loop", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_REVIEWING]), triageControls: controls(true) });
    expect(await coordinateWebhook(d, outcome("review-loop", { outcome: "review_passed" }))).toMatchObject({ outcome: "applied", event: EVENTS.REVIEW_PASSED_TRIAGE });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_TRIAGING);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.TRIAGE_LOOP);
  });

  it("triage off (the default): straight to a person, as before", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_REVIEWING]) });
    expect(await coordinateWebhook(d, outcome("review-loop", { outcome: "review_passed" }))).toMatchObject({ outcome: "applied", event: EVENTS.REVIEW_PASSED });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.READY_FOR_REVIEW);
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });
});

describe("triage_tiered", () => {
  it("an allowed tier at the rated head with a clear gate: AUTO_MERGING, merge-flow fired, the rated head approved", async () => {
    const d = triaging();
    expect(await coordinateWebhook(d, tiered("d"))).toMatchObject({ outcome: "applied", event: EVENTS.TRIAGE_MERGE });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AUTO_MERGING);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.MERGE_FLOW);
    expect(d.setApprovedHead).toHaveBeenCalledWith(HEAD);
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/tier d .*merging `1111111`/));
  });

  it("a session that rates a tool change as docs is held at the path tier", async () => {
    const d = triaging({ getPullFiles: vi.fn(async () => ["src/umbraco-api/tools/form/get/get-form.ts"]) });
    expect(await coordinateWebhook(d, tiered("d"))).toMatchObject({ event: EVENTS.TRIAGE_HOLD });
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/tier b .*by path/));
  });

  it("a guardrail file holds it as tier a, whatever the session reported", async () => {
    const d = triaging({ getPullFiles: vi.fn(async () => ["README.md", ".github/workflows/ci.yml"]) });
    expect(await coordinateWebhook(d, tiered("d"))).toMatchObject({ event: EVENTS.TRIAGE_HOLD });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.READY_FOR_REVIEW);
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/tier a.*guardrail/));
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("a tier the repo doesn't allow goes to a person", async () => {
    const d = triaging();
    expect(await coordinateWebhook(d, tiered("c"))).toMatchObject({ event: EVENTS.TRIAGE_HOLD });
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/doesn't let tier c merge itself/));
  });

  it("a push since the rating goes to a person", async () => {
    const d = triaging({ getMergeGateFacts: vi.fn(async () => gateFacts({ headSha: "2".repeat(40) })) });
    expect(await coordinateWebhook(d, tiered("d"))).toMatchObject({ event: EVENTS.TRIAGE_HOLD });
  });

  it("a hard block or red CI goes to a person, not to MERGE_BLOCKED or a CI fix", async () => {
    for (const facts of [gateFacts({ headSha: HEAD, mergeable: false }), gateFacts({ headSha: HEAD, checkRuns: [{ status: "completed", conclusion: "failure" }] })]) {
      const d = triaging({ getMergeGateFacts: vi.fn(async () => facts) });
      expect(await coordinateWebhook(d, tiered("d"))).toMatchObject({ event: EVENTS.TRIAGE_HOLD });
      expect(d.addLabel).not.toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.MERGE_BLOCKED);
      expect(d.fireRoutine).not.toHaveBeenCalled();
    }
  });

  it("files the Worker can't list count as tier a", async () => {
    const d = triaging({ getPullFiles: vi.fn(async () => null) });
    expect(await coordinateWebhook(d, tiered("d"))).toMatchObject({ event: EVENTS.TRIAGE_HOLD });
  });

  it("an untrusted author's report is ignored", async () => {
    const d = triaging();
    expect(await coordinateWebhook(d, tiered("d", {}, "NONE"))).toMatchObject({ outcome: "no_event" });
    expect(d.addLabel).not.toHaveBeenCalled();
  });

  it("a report on a PR not in triage does nothing", async () => {
    const d = triaging({ getLabels: vi.fn(async () => [LABELS.READY_FOR_REVIEW]) });
    await coordinateWebhook(d, tiered("d"));
    expect(d.addLabel).not.toHaveBeenCalled();
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });
});

describe("the Worker's rules", () => {
  it("triage-loop's script and the Worker hold the same guardrail list", async () => {
    const { FLOOR: worker } = await import("@orchestrator/graph/triage");
    // @ts-expect-error: a checkJs'd .mjs with no declaration file
    const { FLOOR: skill } = await import("../../../plugins/mcp-issue-loop/skills/triage-loop/scripts/triage.mjs");
    expect((skill as RegExp[]).map(String)).toEqual(worker.map(String));
  });

  it("and the same path rules, in the same order", async () => {
    const { RULES: worker } = await import("@orchestrator/graph/triage");
    // @ts-expect-error: a checkJs'd .mjs with no declaration file
    const { RULES: skill } = await import("../../../plugins/mcp-issue-loop/skills/triage-loop/scripts/triage.mjs");
    const shape = (r: { re: RegExp; tier: string }) => [String(r.re), r.tier];
    expect((skill as { re: RegExp; tier: string }[]).map(shape)).toEqual(worker.map(shape));
  });
});

describe("Dependabot PRs", () => {
  const opened = () =>
    input({ deliveryId: "d-opened", payload: { action: "pull_request.opened", sender: { login: "dependabot[bot]", type: "Bot" } } });
  const dependabotPull = vi.fn(async () => ({ headRef: "dependabot/npm_and_yarn/x-1.2.3", headSha: HEAD, baseRef: "dev", defaultBranch: "main", merged: false, open: true, author: "dependabot[bot]" }));

  it("triage on: opened goes to AI_REVIEWING, and green CI fires dependabot-review, not review-loop", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => []), triageControls: controls(true), getPullDetails: dependabotPull });
    await coordinateWebhook(d, opened());
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_REVIEWING);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.DEPENDABOT_REVIEW);
    expect(d.fireRoutine).not.toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.REVIEW_LOOP);
  });

  it("triage off: a Dependabot PR is left alone", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => []), getPullDetails: dependabotPull });
    expect(await coordinateWebhook(d, opened())).toMatchObject({ outcome: "no_event" });
    expect(d.addLabel).not.toHaveBeenCalled();
  });

  it("a PR someone else opened is not a Dependabot hand-off", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => []), triageControls: controls(true) });
    await coordinateWebhook(d, input({ payload: { action: "pull_request.opened", sender: { login: "hifi-phil", type: "User" } } }));
    expect(d.addLabel).not.toHaveBeenCalled();
  });

  it("dependabot_passed goes on to triage; dependabot_held waits for a person", async () => {
    const reviewing = (over: Partial<Deps> = {}) => fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_REVIEWING]), triageControls: controls(true), ...over });
    let d = reviewing();
    expect(await coordinateWebhook(d, outcome("dependabot-review", { outcome: "dependabot_passed" }))).toMatchObject({ event: EVENTS.REVIEW_PASSED_TRIAGE });
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.TRIAGE_LOOP);
    d = reviewing();
    expect(await coordinateWebhook(d, outcome("dependabot-review", { outcome: "dependabot_held", reason: "major bump drops Node 18" }))).toMatchObject({ event: EVENTS.REVIEW_BLOCKED });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_BLOCKED);
  });
});
