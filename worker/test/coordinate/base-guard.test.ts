// #578: a PR loop never runs on a PR into the repo's default branch. Which
// branch it should target is a convention the Worker doesn't hold.
import { describe, expect, it, vi } from "vitest";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { coordinateWebhook, type Deps, type PullDetails } from "../../src/coordinate";
import { safeRef, targetsDefaultBranch } from "../../src/coordinate/base-guard";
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

describe("targetsDefaultBranch", () => {
  it("is the PR's base against the repo's default branch, nothing else", () => {
    expect(targetsDefaultBranch({ baseRef: "main", defaultBranch: "main" })).toBe(true);
    expect(targetsDefaultBranch({ baseRef: "trunk", defaultBranch: "trunk" })).toBe(true);
    for (const baseRef of ["dev", "v18/dev", "v18/main", "feature/other"]) {
      expect(targetsDefaultBranch({ baseRef, defaultBranch: "main" })).toBe(false);
    }
  });
});

describe("coordinateWebhook — a PR trigger label on a PR into the default branch (#578)", () => {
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

  it("a release PR into main gets no loop either: the Worker merges releases itself (release_approved)", async () => {
    const d = deps([LABELS.AUTO_MERGING], pr("main", "release/19.0.3-beta.1"));
    const result = await coordinateWebhook(d, labelled(LABELS.AUTO_MERGING));
    expect(result).toMatchObject({ outcome: "applied", event: EVENTS.WRONG_BASE });
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("the default branch is whatever GitHub says, not a name the Worker knows", async () => {
    const d = deps([LABELS.AUTO_REWORKING], { ...pr("trunk"), defaultBranch: "trunk" });
    expect(await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING))).toMatchObject({ event: EVENTS.WRONG_BASE });
    const e = deps([LABELS.AUTO_REWORKING], pr("main"), {});
    vi.mocked(e.getPullDetails).mockResolvedValue({ ...pr("main"), defaultBranch: "trunk" });
    expect(await coordinateWebhook(e, labelled(LABELS.AUTO_REWORKING))).toMatchObject({ event: EVENTS.LABELLED_AUTO_REWORKING });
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

  it("a closed PR into the default branch is left alone", async () => {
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
    const d = deps([LABELS.AUTO_REWORKING], { ...pr("`@someone`x"), defaultBranch: "`@someone`x" });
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
