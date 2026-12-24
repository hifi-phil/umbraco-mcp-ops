// #578: a PR loop never runs on a PR into the wrong base. Loop PRs target
// `dev` or `vN/dev`; only a `release/*` head goes into `main` or `vN/main`.
import { describe, expect, it, vi } from "vitest";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { coordinateWebhook, type Deps, type PullDetails } from "../../src/coordinate";
import { safeRef, wrongBaseReason } from "../../src/coordinate/base-guard";
import { fakeDeps, input } from "./helpers";

const pr = (baseRef: string, headRef = "claude/zealous-curie-gb0z4m"): PullDetails => ({
  headRef,
  headSha: "2fbfb4435da7",
  baseRef,
  defaultBranch: "main",
  merged: false,
  open: true,
});
const deps = (labels: string[], pull: PullDetails, overrides: Partial<Deps> = {}) =>
  fakeDeps({ getLabels: vi.fn(async () => labels), getPullDetails: vi.fn(async () => pull), ...overrides });
const labelled = (name: string) =>
  input({ issueNumber: 65, payload: { action: "pull_request.labeled", label: { name }, sender: { login: "phil", type: "User" } } });

describe("wrongBaseReason", () => {
  it.each([
    ["dev", "claude/x"],
    ["v18/dev", "claude/x"],
    ["v17/dev", "v17/fix/y"],
    ["main", "release/19.0.3-beta.1"],
    ["v18/main", "release/18.4.1-beta.1"],
    ["v18/main", "v18/release/18.4.1"],
  ])("%s from %s is right", (base, head) => {
    expect(wrongBaseReason(base, head)).toBeNull();
  });

  it.each([
    ["main", "claude/zealous-curie-gb0z4m"],
    ["v18/main", "claude/x"],
    ["trunk", "claude/x"],
    ["feature/other", "claude/x"],
    ["devel", "claude/x"],
    ["dev", "release/19.0.3"],
    ["v18/dev", "release/18.4.1"],
  ])("%s from %s is wrong", (base, head) => {
    expect(wrongBaseReason(base, head)).not.toBeNull();
  });
});

describe("coordinateWebhook — a PR trigger label on a PR into the wrong base (#578)", () => {
  it.each<[string, string[]]>([
    [LABELS.AUTO_MERGING, [LABELS.READY_FOR_REVIEW]],
    [LABELS.AI_REVIEWING, []],
    [LABELS.AUTO_REWORKING, []],
    [LABELS.AUTO_MERGING, [LABELS.AI_STUCK]],
    [LABELS.AUTO_MERGING, [LABELS.MERGE_BLOCKED]],
    [LABELS.AI_REVIEWING, [LABELS.AI_BLOCKED]],
  ])(`%s (with %j) on a PR into main: nothing fires, the PR goes to ${LABELS.AI_STUCK} with a comment`, async (trigger, others) => {
    const d = deps([...others, trigger], pr("main"));
    const result = await coordinateWebhook(d, labelled(trigger));

    expect(result).toMatchObject({ outcome: "applied", event: EVENTS.WRONG_BASE });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.removeLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, trigger);
    for (const other of others) {
      if (other !== LABELS.AI_STUCK) expect(d.removeLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, other);
    }
    if (!others.includes(LABELS.AI_STUCK)) expect(d.addLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, LABELS.AI_STUCK);
    else {
      expect(d.addLabel).not.toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, LABELS.AI_STUCK);
      expect(d.removeLabel).not.toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, LABELS.AI_STUCK);
    }
    expect(d.commentOnIssue).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, expect.stringContaining("targets `main`"));
  });

  it("a PR into v18/dev carries on as before", async () => {
    const d = deps([LABELS.AUTO_REWORKING], pr("v18/dev"));
    const result = await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(result).toMatchObject({ outcome: "applied", event: EVENTS.LABELLED_AUTO_REWORKING });
    expect(d.fireRoutine).toHaveBeenCalled();
  });

  it("a release/* PR into main is a release, not a wrong base", async () => {
    const d = deps([LABELS.AUTO_REWORKING], pr("main", "release/19.0.3-beta.1"));
    const result = await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(result).toMatchObject({ outcome: "applied", event: EVENTS.LABELLED_AUTO_REWORKING });
  });

  it("a release/* PR into dev is a wrong base", async () => {
    const d = deps([LABELS.AUTO_REWORKING], pr("dev", "release/19.0.3-beta.1"));
    const result = await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(result).toMatchObject({ outcome: "applied", event: EVENTS.WRONG_BASE });
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("a label already gone is left to its own path (stale), without reading the PR", async () => {
    const d = deps([], pr("main"));
    await coordinateWebhook(d, labelled(LABELS.AUTO_MERGING));
    expect(d.getPullDetails).not.toHaveBeenCalled();
  });

  it("a read error other than 404 throws, so the delivery is redelivered", async () => {
    const d = deps([LABELS.AUTO_REWORKING], pr("dev"), {
      getPullDetails: vi.fn(async () => {
        throw new Error("GitHub API GET /repos/o/r/pulls/65 failed: 503 down");
      }),
    });
    await expect(coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING))).rejects.toThrow(/503/);
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it(`a build's PR into main handed to review gets no review label, goes to ${LABELS.AI_STUCK}, and is read once`, async () => {
    const d = deps([], pr("main"));
    const result = await coordinateWebhook(
      d,
      input({ deliveryId: "d-r", issueNumber: 65, payload: { action: "orchestrator.review_requested", reviewRequest: { requestedBy: 46 } } }),
    );
    expect(result).toMatchObject({ outcome: "applied", event: EVENTS.WRONG_BASE });
    expect(d.addLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, LABELS.AI_STUCK);
    expect(d.addLabel).not.toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, LABELS.AI_REVIEWING);
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.getPullDetails).toHaveBeenCalledTimes(1);
  });

  it("a 404 reading the PR (not a PR) is left to the event's own path, never WRONG_BASE", async () => {
    const d = deps([LABELS.AUTO_REWORKING], pr("main"), {
      getPullDetails: vi.fn(async () => {
        throw new Error("GitHub API GET /repos/o/r/pulls/65 failed: 404 not found");
      }),
    });
    const result = await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(result).not.toMatchObject({ event: EVENTS.WRONG_BASE });
    expect(d.addLabel).not.toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, LABELS.AI_STUCK);
  });

  it("a closed PR on a wrong base is left alone", async () => {
    const d = deps([LABELS.AUTO_REWORKING], { ...pr("main"), open: false });
    const result = await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(result).not.toMatchObject({ event: EVENTS.WRONG_BASE });
    expect(d.commentOnIssue).not.toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, expect.stringContaining("targets"));
  });

  it("a failed comment leaves the trigger label on, so the redelivery re-runs the guard", async () => {
    const d = deps([LABELS.AUTO_REWORKING], pr("main"), {
      commentOnIssue: vi.fn(async () => {
        throw new Error("GitHub API failed: 503");
      }),
    });
    await expect(coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING))).rejects.toThrow(/503/);
    expect(d.removeLabel).not.toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 65, LABELS.AUTO_REWORKING);
  });

  it("a ref name with a backtick or @ is not echoed into the comment", async () => {
    const d = deps([LABELS.AUTO_REWORKING], pr("dev", "release/`@someone`x"));
    await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    const body = String((d.commentOnIssue as ReturnType<typeof vi.fn>).mock.calls[0]?.[3]);
    expect(body).not.toContain("@someone");
    expect(body).toContain("an unusual ref name");
  });

  it("safeRef passes plain refs and masks the rest", () => {
    expect(safeRef("v18/release/18.4.1")).toBe("v18/release/18.4.1");
    expect(safeRef("a`b")).toBe("an unusual ref name");
  });
});
