// The issue's stages after its PR: a merged PR hands pr_merged to each issue
// it closes; a published release hands released to each issue waiting for
// one, which closes if the release's tag contains its merge.
import { describe, expect, it, vi } from "vitest";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { coordinateWebhook } from "../../src/coordinate";
import { fakeDeps, input } from "./helpers";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const ref = (issueNumber: number) => ({ owner: OWNER, repo: REPO, issueNumber });

const merged = (body: string | null, merge_commit_sha: string | null = "sha-merge", merge = true) =>
  input({ deliveryId: "d-merge", issueNumber: 50, payload: { action: "pull_request.closed", pull_request: { merged: merge, body, merge_commit_sha } } });
const handOff = (issueNumber: number, payload: Record<string, unknown>) =>
  input({ deliveryId: `d-merge:#${issueNumber}`, issueNumber, payload: payload as never });
const publishedComment = (version: string) =>
  input({
    deliveryId: "d-release",
    issueNumber: 60,
    payload: {
      action: "issue_comment.created",
      comment: { author_association: "OWNER", body: `Done.\n\n<!-- agent-outcome:auto-release-loop -->\n\`\`\`json\n${JSON.stringify({ outcome: "release_published", version })}\n\`\`\`` },
    },
  });

describe("a PR merging hands pr_merged to each issue its description closes", () => {
  it("each closed issue gets it, with the PR and its merge commit, under its own delivery id", async () => {
    const d = fakeDeps();
    await coordinateWebhook(d, merged("Closes #12, and fixes #13. See #14."));
    expect(d.forward).toHaveBeenCalledTimes(2);
    expect(d.forward).toHaveBeenCalledWith(ref(12), { action: "orchestrator.pr_merged", shipped: { pr: 50, sha: "sha-merge" } }, "d-merge:#12");
    expect(d.forward).toHaveBeenCalledWith(ref(13), { action: "orchestrator.pr_merged", shipped: { pr: 50, sha: "sha-merge" } }, "d-merge:#13");
  });

  it("closed without merging, no merge commit, or no closing keyword -> nothing handed on", async () => {
    for (const i of [merged("Closes #12", "sha", false), merged("Closes #12", null), merged("Related to #12")]) {
      const d = fakeDeps();
      await coordinateWebhook(d, i);
      expect(d.forward).not.toHaveBeenCalled();
    }
  });
});

describe(`the issue: pr_merged -> ${LABELS.READY_FOR_RELEASE}`, () => {
  const prMerged = (n: number) => handOff(n, { action: "orchestrator.pr_merged", shipped: { pr: 50, sha: "sha-merge" } });

  it(`from ${LABELS.PR_OPEN}: the stage moves, and the merge commit is kept for the release check`, async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.PR_OPEN]) });
    expect(await coordinateWebhook(d, prMerged(12))).toMatchObject({ outcome: "applied", event: EVENTS.PR_MERGED });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, 12, LABELS.PR_OPEN);
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, 12, LABELS.READY_FOR_RELEASE);
    expect(await d.getShipped()).toEqual({ pr: 50, sha: "sha-merge" });
  });

  it("from no label (a person's PR): the same", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => []) });
    expect(await coordinateWebhook(d, prMerged(12))).toMatchObject({ outcome: "applied" });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, 12, LABELS.READY_FOR_RELEASE);
  });

  it("an issue at another stage (still under discussion) is left alone", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_DISCUSSING]) });
    expect(await coordinateWebhook(d, prMerged(12))).toMatchObject({ outcome: "ignored" });
    expect(d.addLabel).not.toHaveBeenCalled();
    expect(await d.getShipped()).toBeNull();
  });
});

describe("a release published hands released to each issue waiting for one", () => {
  it(`the release issue closes as before, and each open ${LABELS.READY_FOR_RELEASE} issue gets the version`, async () => {
    const d = fakeDeps({
      getLabels: vi.fn(async () => [LABELS.AUTO_RELEASING]),
      openWithLabel: vi.fn(async () => [12, 13]),
    });
    expect(await coordinateWebhook(d, publishedComment("2.1.0"))).toMatchObject({ outcome: "applied", event: EVENTS.RELEASE_PUBLISHED });
    expect(d.closeIssue).toHaveBeenCalledWith(OWNER, REPO, 60);
    expect(d.openWithLabel).toHaveBeenCalledWith(OWNER, REPO, LABELS.READY_FOR_RELEASE);
    expect(d.forward).toHaveBeenCalledWith(ref(12), { action: "orchestrator.released", release: { version: "2.1.0", tag: "v2.1.0" } }, "d-release:#12");
    expect(d.forward).toHaveBeenCalledWith(ref(13), { action: "orchestrator.released", release: { version: "2.1.0", tag: "v2.1.0" } }, "d-release:#13");
  });
});

describe(`the issue: released -> closed, if the release's tag contains its merge`, () => {
  const releasedIn = (version: string) => handOff(12, { action: "orchestrator.released", release: { version, tag: `v${version}` } });

  it("its merge is in the tag the release reported: closed", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.READY_FOR_RELEASE]) });
    await d.setShipped({ pr: 50, sha: "sha-merge" });
    expect(await coordinateWebhook(d, releasedIn("2.1.0"))).toMatchObject({ outcome: "applied", event: EVENTS.RELEASED });
    expect(d.commitInTag).toHaveBeenCalledWith(OWNER, REPO, "sha-merge", "v2.1.0");
    expect(d.closeIssue).toHaveBeenCalledWith(OWNER, REPO, 12);
  });

  it("merged after the release was cut (not in the tag): waits for the next release, nothing written", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.READY_FOR_RELEASE]), commitInTag: vi.fn(async () => false) });
    await d.setShipped({ pr: 50, sha: "sha-merge" });
    expect(await coordinateWebhook(d, releasedIn("2.1.0"))).toMatchObject({ outcome: "ignored" });
    expect(d.closeIssue).not.toHaveBeenCalled();
    expect(d.logTransition).not.toHaveBeenCalled();
  });

  it("no merge on record (labelled by hand): nothing to check, left open", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.READY_FOR_RELEASE]) });
    expect(await coordinateWebhook(d, releasedIn("2.1.0"))).toMatchObject({ outcome: "ignored" });
    expect(d.commitInTag).not.toHaveBeenCalled();
    expect(d.closeIssue).not.toHaveBeenCalled();
  });
});

describe("a PR merging exports its work log as one comment on the PR", () => {
  const entry = (item: number, kind: "journal" | "decision" | "build") => ({
    id: item,
    item,
    kind,
    category: kind === "build" ? null : ("assumption" as const),
    refs: [],
    routine: "issue-build-loop",
    body: `on #${item}`,
    created_at: "2026-10-07 10:00:00",
  });

  it("reads the PR's entries and those of the issues it closes, and posts them on the PR", async () => {
    const d = fakeDeps({ workLogFor: vi.fn(async () => [entry(12, "decision"), entry(50, "build")]) });
    await coordinateWebhook(d, merged("Closes #12."));
    expect(d.workLogFor).toHaveBeenCalledWith(OWNER, REPO, [50, 12]);
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, 50, expect.stringContaining("📒 **Work log**"));
  });

  it("nothing logged, or closed without merging: no comment", async () => {
    const d = fakeDeps();
    await coordinateWebhook(d, merged("Closes #12."));
    expect(d.commentOnIssue).not.toHaveBeenCalled();
    const unmerged = fakeDeps({ workLogFor: vi.fn(async () => [entry(50, "build")]) });
    await coordinateWebhook(unmerged, merged("Closes #12.", "sha", false));
    expect(unmerged.workLogFor).not.toHaveBeenCalled();
  });

  it("shadow: read, but not posted", async () => {
    const d = fakeDeps({ enforced: () => false, workLogFor: vi.fn(async () => [entry(50, "build")]) });
    await coordinateWebhook(d, merged("Closes #12."));
    expect(d.commentOnIssue).not.toHaveBeenCalled();
  });

  it("a failed read or post never fails the merge's delivery (the hand-offs still go)", async () => {
    const d = fakeDeps({ workLogFor: vi.fn(async () => Promise.reject(new Error("D1 down"))) });
    await expect(coordinateWebhook(d, merged("Closes #12."))).resolves.toBeDefined();
    expect(d.forward).toHaveBeenCalledTimes(1);
  });
});

describe("a merged PR from an orchestrated build with no work log says so", () => {
  it("built by the loop, nothing logged: a ⚠️ comment naming the issue, instead of the export", async () => {
    const d = fakeDeps({ builtByLoop: vi.fn(async () => [12]) });
    await coordinateWebhook(d, merged("Closes #12."));
    expect(d.builtByLoop).toHaveBeenCalledWith(OWNER, REPO, [12]);
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, 50, expect.stringContaining("⚠️ **No work log recorded.** An orchestrated build finished #12"));
  });

  it("not built by the loop (a person's PR), or no issue closed: nothing said, and no lookup without an issue", async () => {
    const d = fakeDeps();
    await coordinateWebhook(d, merged("Closes #12."));
    expect(d.commentOnIssue).not.toHaveBeenCalled();
    const noIssue = fakeDeps({ builtByLoop: vi.fn(async () => [12]) });
    await coordinateWebhook(noIssue, merged("No closing keyword."));
    expect(noIssue.builtByLoop).not.toHaveBeenCalled();
    expect(noIssue.commentOnIssue).not.toHaveBeenCalled();
  });

  it("a log there is: the export, not the warning, and no lookup", async () => {
    const entry = { id: 1, item: 12, kind: "build" as const, category: null, refs: [], routine: "issue-build-loop", body: "Commit: x", created_at: "2026-10-07 10:00:00" };
    const d = fakeDeps({ workLogFor: vi.fn(async () => [entry]), builtByLoop: vi.fn(async () => [12]) });
    await coordinateWebhook(d, merged("Closes #12."));
    expect(d.builtByLoop).not.toHaveBeenCalled();
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, 50, expect.stringContaining("📒 **Work log**"));
  });

  it("shadow: decided, not posted", async () => {
    const d = fakeDeps({ enforced: () => false, builtByLoop: vi.fn(async () => [12]) });
    await coordinateWebhook(d, merged("Closes #12."));
    expect(d.commentOnIssue).not.toHaveBeenCalled();
  });
});

describe("a PR merging that names an issue without closing it (#721)", () => {
  const labelled = (m: Record<number, string[]>) => vi.fn(async (_o: string, _r: string, n: number) => m[n] ?? []);

  it(`${LABELS.PR_OPEN} comes off, with a comment, and no pr_merged is handed on`, async () => {
    const d = fakeDeps({ getLabels: labelled({ 704: [LABELS.PR_OPEN] }) });
    await coordinateWebhook(d, merged("Refs #704"));
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, 704, LABELS.PR_OPEN);
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, 704, "PR #50 merged as part of this issue; the rest is still to do.");
    expect(d.forward).not.toHaveBeenCalled();
  });

  it("another open PR still closes or names it: left as it is", async () => {
    const d = fakeDeps({
      getLabels: labelled({ 704: [LABELS.PR_OPEN] }),
      openPullBodies: vi.fn(async () => [{ number: 60, body: "Closes #704" }]),
    });
    await coordinateWebhook(d, merged("Refs #704"));
    expect(d.removeLabel).not.toHaveBeenCalled();
    expect(d.commentOnIssue).not.toHaveBeenCalled();
  });

  it(`an issue not in ${LABELS.PR_OPEN} is left alone`, async () => {
    const d = fakeDeps({ getLabels: labelled({ 704: [LABELS.AI_DISCUSSING] }) });
    await coordinateWebhook(d, merged("Refs #704"));
    expect(d.removeLabel).not.toHaveBeenCalled();
  });

  it("a #N that names no issue (404) is skipped; the other named issue is still handled", async () => {
    const getLabels = vi.fn(async (_o: string, _r: string, n: number) => {
      if (n === 999) throw new Error("GitHub API GET /repos/o/r/issues/999/labels failed: 404 Not Found");
      return n === 704 ? [LABELS.PR_OPEN] : [];
    });
    const d = fakeDeps({ getLabels });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await coordinateWebhook(d, merged("Refs #999 #704"));
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, 704, LABELS.PR_OPEN);
  });

  it("a 5xx on the label lookup rethrows so the delivery is retried", async () => {
    const getLabels = vi.fn(async () => {
      throw new Error("GitHub API GET /repos/o/r/issues/704/labels failed: 502 Bad Gateway");
    });
    const d = fakeDeps({ getLabels });
    await expect(coordinateWebhook(d, merged("Refs #704"))).rejects.toThrow(/502/);
    expect(d.removeLabel).not.toHaveBeenCalled();
  });

  it("a failed comment leaves the label on, so a retry still finds it", async () => {
    const d = fakeDeps({
      getLabels: labelled({ 704: [LABELS.PR_OPEN] }),
      commentOnIssue: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    await expect(coordinateWebhook(d, merged("Refs #704"))).rejects.toThrow(/boom/);
    expect(d.removeLabel).not.toHaveBeenCalled();
  });

  it("Closes #N behaves as before: pr_merged handed on, no partial hand-off", async () => {
    const d = fakeDeps({ getLabels: labelled({ 704: [LABELS.PR_OPEN] }) });
    await coordinateWebhook(d, merged("Closes #704"));
    expect(d.forward).toHaveBeenCalledTimes(1);
    expect(d.removeLabel).not.toHaveBeenCalled();
  });
});
