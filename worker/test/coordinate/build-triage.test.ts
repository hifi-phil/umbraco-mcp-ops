// Build triage: on a repo with build triage switched on, a trusted author's new
// issue goes to build-triage; its build_triage_rated verdict starts the lane the
// repo's switches allow, is left as a recommendation, or holds the issue for a
// person. The judgement itself is the skill's.
import { describe, expect, it, vi } from "vitest";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import type { BuildTriageControls } from "@orchestrator/graph/build-triage";
import { coordinateWebhook, type Deps } from "../../src/coordinate";
import { fakeDeps, input } from "./helpers";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const ISSUE = 412;

const opened = (association = "OWNER", extra: { labels?: string[]; is_pr?: boolean } = {}) =>
  input({
    deliveryId: "d-opened",
    payload: {
      action: "issues.opened",
      sender: { login: "hifi-phil", type: "User" },
      issue: { state: "open", is_pr: extra.is_pr ?? false, author_association: association },
      labels: extra.labels ?? [],
    },
  });
const rated = (json: Record<string, unknown>, association = "OWNER") =>
  input({
    deliveryId: "d-rated",
    payload: {
      action: "issue_comment.created",
      sender: { login: "hifi-phil", type: "User" },
      comment: {
        author_association: association,
        body: `Done.\n\n<!-- agent-outcome:build-triage -->\n\`\`\`json\n${JSON.stringify({ outcome: "build_triage_rated", ...json })}\n\`\`\``,
      },
    },
  });

const controls = (c: Partial<BuildTriageControls> = {}) => vi.fn(async () => ({ on: true, autoBuild: false, autoDiscuss: false, ...c }));
const fresh = (over: Partial<Deps> = {}) => fakeDeps({ getLabels: vi.fn(async () => []), buildTriageControls: controls(), ...over });
const triaging = (over: Partial<Deps> = {}) => fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_BUILD_TRIAGING]), buildTriageControls: controls(), ...over });

describe("issues.opened with build triage", () => {
  it("switched on, an author with write access: to AI_BUILD_TRIAGING, firing build-triage", async () => {
    const d = fresh();
    expect(await coordinateWebhook(d, opened())).toMatchObject({ outcome: "applied", event: EVENTS.BUILD_TRIAGE_REQUESTED });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, ISSUE, LABELS.AI_BUILD_TRIAGING);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, ISSUE, ROUTINES.BUILD_TRIAGE);
  });

  it("switched off (the default): nothing happens", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => []) });
    expect(await coordinateWebhook(d, opened())).toMatchObject({ outcome: "no_event" });
    expect(d.addLabel).not.toHaveBeenCalled();
  });

  it("an author without write access is never triaged, and the switch isn't even read", async () => {
    const d = fresh();
    for (const a of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR"]) expect(await coordinateWebhook(d, { ...opened(a), deliveryId: `d-${a}` })).toMatchObject({ outcome: "no_event" });
    expect(d.buildTriageControls).not.toHaveBeenCalled();
    expect(d.addLabel).not.toHaveBeenCalled();
  });

  it("an issue opened with a lane label already chosen is left to that lane", async () => {
    const d = fresh();
    expect(await coordinateWebhook(d, opened("OWNER", { labels: [LABELS.AI_READY] }))).toMatchObject({ outcome: "no_event" });
    expect(d.fireRoutine).not.toHaveBeenCalledWith(OWNER, REPO, ISSUE, ROUTINES.BUILD_TRIAGE);
  });
});

describe("build_triage_rated", () => {
  it("build, with auto_build on: AI_READY, issue-build-loop fired", async () => {
    const d = triaging({ buildTriageControls: controls({ autoBuild: true }) });
    expect(await coordinateWebhook(d, rated({ verdict: "build", reason: "Clear and testable." }))).toMatchObject({ outcome: "applied", event: EVENTS.BUILD_TRIAGE_BUILD });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, ISSUE, LABELS.AI_READY);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, ISSUE, ROUTINES.ISSUE_BUILD_LOOP);
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, ISSUE, expect.stringMatching(/Build triage: build\. Clear and testable\..*issue-build-loop is starting/));
  });

  it("build, with auto_build off: only a recommendation, the label left to a person", async () => {
    const d = triaging();
    expect(await coordinateWebhook(d, rated({ verdict: "build", reason: "Clear." }))).toMatchObject({ event: EVENTS.BUILD_TRIAGE_RECOMMENDED });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, ISSUE, LABELS.AI_BUILD_TRIAGING);
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, ISSUE, expect.stringContaining(`recommends \`${LABELS.AI_READY}\`: Clear.`));
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, ISSUE, expect.stringContaining(`add \`${LABELS.AI_READY}\` to go ahead`));
  });

  it("discuss, with auto_discuss on: AI_DISCUSSING, issue-discuss-loop fired", async () => {
    const d = triaging({ buildTriageControls: controls({ autoDiscuss: true }) });
    expect(await coordinateWebhook(d, rated({ verdict: "discuss", reason: "Two problems." }))).toMatchObject({ event: EVENTS.BUILD_TRIAGE_DISCUSS });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, ISSUE, LABELS.AI_DISCUSSING);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, ISSUE, ROUTINES.ISSUE_DISCUSS_LOOP);
  });

  it("person: AI_BLOCKED, naming the decision", async () => {
    const d = triaging({ buildTriageControls: controls({ autoBuild: true, autoDiscuss: true }) });
    expect(await coordinateWebhook(d, rated({ verdict: "person", reason: "It changes pricing copy.", decision: "which plan names to use" }))).toMatchObject({ event: EVENTS.BUILD_TRIAGE_HELD });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, ISSUE, LABELS.AI_BLOCKED);
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, ISSUE, expect.stringMatching(/needs a person\. It changes pricing copy\. To decide: which plan names to use\./));
  });

  it("hold: AI_BLOCKED, naming the overlap", async () => {
    const d = triaging();
    expect(await coordinateWebhook(d, rated({ verdict: "hold", reason: "Same files as an open PR.", overlap: "#130" }))).toMatchObject({ event: EVENTS.BUILD_TRIAGE_HELD });
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, ISSUE, expect.stringMatching(/on hold\. Same files as an open PR\. Overlaps: #130\./));
  });

  it("an untrusted author's report is ignored", async () => {
    const d = triaging({ buildTriageControls: controls({ autoBuild: true }) });
    expect(await coordinateWebhook(d, rated({ verdict: "build", reason: "x" }, "NONE"))).toMatchObject({ outcome: "no_event" });
    expect(d.addLabel).not.toHaveBeenCalled();
  });

  it("a report on an issue not in triage does nothing", async () => {
    const d = triaging({ getLabels: vi.fn(async () => [LABELS.AI_READY]), buildTriageControls: controls({ autoBuild: true }) });
    await coordinateWebhook(d, rated({ verdict: "build", reason: "x" }));
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.commentOnIssue).not.toHaveBeenCalled();
  });
});

describe("the cap on builds triage starts", () => {
  it("below the cap, a build verdict starts the build", async () => {
    const d = triaging({ buildTriageControls: controls({ autoBuild: true }), openWithLabel: vi.fn(async (_o: string, _r: string, l: string) => (l === LABELS.AI_REVIEWING ? [7] : [])) });
    expect(await coordinateWebhook(d, rated({ verdict: "build", reason: "Clear." }))).toMatchObject({ event: EVENTS.BUILD_TRIAGE_BUILD });
  });

  it("at the cap, it's only recommended, saying why", async () => {
    // The same PR under two labels counts once.
    const d = triaging({
      buildTriageControls: controls({ autoBuild: true }),
      openWithLabel: vi.fn(async (_o: string, _r: string, l: string) => (l === LABELS.AI_READY ? [5] : l === LABELS.AI_REVIEWING ? [7] : [7])),
    });
    expect(await coordinateWebhook(d, rated({ verdict: "build", reason: "Clear." }))).toMatchObject({ event: EVENTS.BUILD_TRIAGE_RECOMMENDED });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, ISSUE, expect.stringMatching(/already has 2 builds in flight \(triage starts at most 2\)/));
  });

  it("builds aren't counted when nothing would start", async () => {
    const d = triaging();
    await coordinateWebhook(d, rated({ verdict: "build", reason: "Clear." }));
    expect(d.openWithLabel).not.toHaveBeenCalled();
  });
});

describe("re-triage when a discussion ends", () => {
  const unlabelled = (sender: "User" | "Bot", labels: string[] = []) =>
    input({
      deliveryId: `d-unlabel-${sender}`,
      payload: { action: "issues.unlabeled", label: { name: LABELS.AI_DISCUSSING }, sender: { login: sender === "Bot" ? "bot" : "hifi-phil", type: sender }, issue: { state: "open", is_pr: false }, labels },
    });

  it("a person taking AI_DISCUSSING off, with no lane chosen, triages the agreed body", async () => {
    const d = fresh();
    expect(await coordinateWebhook(d, unlabelled("User"))).toMatchObject({ outcome: "applied", event: EVENTS.BUILD_TRIAGE_REQUESTED });
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, ISSUE, ROUTINES.BUILD_TRIAGE);
  });

  it("not when the Worker took it off, a lane was chosen, or the switch is off", async () => {
    for (const [d, i] of [
      [fresh(), unlabelled("Bot")],
      [fresh({ getLabels: vi.fn(async () => [LABELS.AI_READY]) }), unlabelled("User", [LABELS.AI_READY])],
      [fakeDeps({ getLabels: vi.fn(async () => []) }), unlabelled("User")],
    ] as const) {
      await coordinateWebhook(d, i);
      expect(d.fireRoutine).not.toHaveBeenCalledWith(OWNER, REPO, ISSUE, ROUTINES.BUILD_TRIAGE);
    }
  });
});

describe("leaving AI_BLOCKED", () => {
  it("a person adding AI_READY to a held issue starts the build", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_BLOCKED, LABELS.AI_READY]) });
    const labelled = input({ deliveryId: "d-label", payload: { action: "issues.labeled", label: { name: LABELS.AI_READY }, sender: { login: "hifi-phil", type: "User" }, issue: { state: "open", is_pr: false } } });
    expect(await coordinateWebhook(d, labelled)).toMatchObject({ outcome: "applied", event: EVENTS.LABELLED_AI_READY });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, ISSUE, LABELS.AI_BLOCKED);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, ISSUE, ROUTINES.ISSUE_BUILD_LOOP);
  });
});
