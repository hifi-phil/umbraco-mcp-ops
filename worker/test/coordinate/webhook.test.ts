import { describe, expect, it, vi } from "vitest";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import {
  coordinateWebhook,
  coordinateWatchdogExpired,
  deriveState,
  resolveEnforced,
  watchdogMinutesFor,
  type Deps,
} from "../../src/coordinate";
import { fakeDeps, input } from "./helpers";

describe("coordinateWebhook — enforced events vs the shadowed watchdog", () => {
  const enforced = resolveEnforced("enforce", undefined);
  const mergeLabel = { action: "pull_request.labeled", label: { name: LABELS.AUTO_MERGING }, sender: { login: "phil", type: "User" as const } };

  it("an enforced event fires for real and its row says enforce", async () => {
    const deps = fakeDeps({ enforced, getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]) });
    const result = await coordinateWebhook(deps, input({ payload: mergeLabel }));
    expect(result).toMatchObject({ outcome: "applied", event: EVENTS.LABELLED_AUTO_MERGING });
    expect(deps.fireRoutine).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, ROUTINES.MERGE_FLOW);
    expect(deps.logTransition).toHaveBeenCalledWith(expect.objectContaining({ mode: "enforce" }));
    expect(deps.setPendingFire).toHaveBeenCalledOnce();
  });

  it("with the watchdog in shadow, an expiry posts no comment, moves nothing, and logs shadow", async () => {
    const pending = { owner: "hifi-phil", repo: "umbraco-mcp-ops", issueNumber: 412, run: ROUTINES.MERGE_FLOW };
    const deps = fakeDeps({ enforced, getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]) });
    await deps.setPendingFire(pending);
    await coordinateWatchdogExpired(deps);
    expect(deps.commentOnIssue).not.toHaveBeenCalled();
    expect(deps.addLabel).not.toHaveBeenCalled();
    expect(deps.logTransition).toHaveBeenCalledWith(
      expect.objectContaining({ event: EVENTS.WATCHDOG_EXPIRED, mode: "shadow" }),
    );
  });
});

describe("coordinateWebhook — dedupe", () => {
  it("the same delivery id twice is only processed once", async () => {
    const deps = fakeDeps();
    const msg = input({
      payload: { action: "issues.labeled", label: { name: LABELS.AI_READY } },
    });
    await coordinateWebhook(deps, msg);
    const second = await coordinateWebhook(deps, msg);
    expect(second).toEqual({ outcome: "deduped" });
    expect(deps.logTransition).toHaveBeenCalledTimes(1);
  });

  it("a delivery that failed is processed again when GitHub redelivers it (same id)", async () => {
    let failOnce = true;
    const deps = fakeDeps({
      closeIssue: vi.fn(async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("GitHub API PATCH …/issues/412 failed: 403");
        }
      }),
      getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]),
    });
    const merged = input({ deliveryId: "d-merged", payload: { action: "pull_request.closed", pull_request: { merged: true } } });

    await expect(coordinateWebhook(deps, merged)).rejects.toThrow(/403/);
    const redelivered = await coordinateWebhook(deps, merged);

    expect(redelivered).toMatchObject({ outcome: "applied", event: EVENTS.MERGED });
    expect(deps.closeIssue).toHaveBeenCalledTimes(2);
    // And now it IS seen: a third copy is dropped.
    expect(await coordinateWebhook(deps, merged)).toEqual({ outcome: "deduped" });
  });
});

describe("coordinateWebhook — no event / no rule", () => {
  it("a payload translate() can't map -> no_event, no GitHub calls", async () => {
    const deps = fakeDeps();
    const result = await coordinateWebhook(deps, input({ payload: { action: "pull_request.opened" } }));
    expect(result).toEqual({ outcome: "no_event" });
    expect(deps.addLabel).not.toHaveBeenCalled();
    expect(deps.logTransition).not.toHaveBeenCalled();
  });

  it("a legal event with no rule for the current state -> dropped, logged", async () => {
    // LABELS.PR_OPEN added while the issue is in LABELS.AI_DISCUSSING: build_succeeded
    // has no rule from there, and it isn't a contextual event, so it's a gap.
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_DISCUSSING]) });
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issues.labeled", label: { name: LABELS.PR_OPEN }, sender: { login: "phil", type: "User" } } }),
    );
    expect(result).toEqual({ outcome: "dropped_no_rule", from: LABELS.AI_DISCUSSING, event: EVENTS.BUILD_SUCCEEDED });
    expect(deps.logTransition).toHaveBeenCalledWith(
      expect.objectContaining({ droppedReason: "no matching rule for this (state, event) pair" }),
    );
  });

  it(`a contextual event outside its states (a merge with no ${LABELS.AUTO_MERGING}, a push with no ${LABELS.AUTO_REWORKING}) -> ignored, not logged`, async () => {
    for (const payload of [
      { action: "pull_request.closed", pull_request: { merged: true } },
      { action: "pull_request.synchronize" },
    ]) {
      const deps = fakeDeps({ getLabels: vi.fn(async () => []) });
      const result = await coordinateWebhook(deps, input({ payload }));
      expect(result, payload.action).toMatchObject({ outcome: "ignored", from: "none" });
      expect(deps.logTransition, payload.action).not.toHaveBeenCalled();
    }
  });

  it("the build loop swapping its own label (no outcome comment) clears the watchdog", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.PR_OPEN]) });
    await deps.setPendingFire({ owner: "hifi-phil", repo: "umbraco-mcp-ops", issueNumber: 412, run: ROUTINES.ISSUE_BUILD_LOOP });
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issues.labeled", label: { name: LABELS.PR_OPEN }, sender: { login: "phil", type: "User" } } }),
    );
    expect(result).toMatchObject({ outcome: "applied", from: LABELS.PR_OPEN, event: EVENTS.BUILD_SUCCEEDED });
    expect(await deps.getPendingFire()).toBeNull();
    expect(deps.addLabel).not.toHaveBeenCalled();
    expect(deps.removeLabel).not.toHaveBeenCalled();
  });

  it(`the release loop removing ${LABELS.AUTO_RELEASING} (blocked, no outcome comment) clears the watchdog`, async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => []) });
    await deps.setPendingFire({ owner: "hifi-phil", repo: "umbraco-mcp-ops", issueNumber: 412, run: ROUTINES.AUTO_RELEASE_LOOP });
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issues.unlabeled", label: { name: LABELS.AUTO_RELEASING }, sender: { login: "phil", type: "User" } } }),
    );
    expect(result).toMatchObject({ outcome: "applied", from: "none", event: EVENTS.UNLABELLED_AUTO_RELEASING });
    expect(await deps.getPendingFire()).toBeNull();
  });

  it(`a discussion reply on an ${LABELS.AI_DISCUSSING} issue fires issue-discuss-loop, unwatched`, async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_DISCUSSING]) });
    const result = await coordinateWebhook(
      deps,
      input({
        payload: {
          action: "issue_comment.created",
          comment: { body: "Good point, go with option B", author_association: "OWNER", user_type: "User" },
          issue: { state: "open", is_pr: false },
        },
      }),
    );
    expect(result).toMatchObject({ outcome: "applied", from: LABELS.AI_DISCUSSING, event: EVENTS.DISCUSSION_REPLY });
    expect(deps.fireRoutine).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, ROUTINES.ISSUE_DISCUSS_LOOP);
    expect(deps.setPendingFire).not.toHaveBeenCalled();
  });

  it(`the same comment on an issue that isn't in ${LABELS.AI_DISCUSSING} -> ignored, not logged`, async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => []) });
    const result = await coordinateWebhook(
      deps,
      input({
        payload: {
          action: "issue_comment.created",
          comment: { body: "Thanks!", author_association: "OWNER", user_type: "User" },
          issue: { state: "open", is_pr: false },
        },
      }),
    );
    expect(result).toMatchObject({ outcome: "ignored", event: EVENTS.DISCUSSION_REPLY });
    expect(deps.logTransition).not.toHaveBeenCalled();
    expect(deps.fireRoutine).not.toHaveBeenCalled();
  });

  describe("a comment then the discussing label straight after (umbraco-mcp-ops#649)", () => {
    // Labels as the live read returns them (the label is already on); the delivery's
    // snapshot says so too, since GitHub fills it at send time.
    const reply = (createdAt?: string) =>
      input({
        payload: {
          action: "issue_comment.created",
          comment: { body: "More context", author_association: "OWNER", user_type: "User", created_at: createdAt },
          issue: { state: "open", is_pr: false },
          labels: [LABELS.AI_DISCUSSING],
        },
      });
    const depsWith = (labelledAt: () => Promise<string | null>) =>
      fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_DISCUSSING]), getLabelAddedAt: vi.fn(labelledAt) });

    it("comment before the label -> no round", async () => {
      const deps = depsWith(async () => "2026-12-26T21:34:15Z");
      const result = await coordinateWebhook(deps, reply("2026-12-26T21:34:14Z"));
      expect(result).toMatchObject({ outcome: "ignored", event: EVENTS.DISCUSSION_REPLY });
      expect(deps.getLabelAddedAt).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.AI_DISCUSSING);
      expect(deps.logTransition).not.toHaveBeenCalled();
      expect(deps.fireRoutine).not.toHaveBeenCalled();
    });

    it("comment in the same second as the label -> no round", async () => {
      const deps = depsWith(async () => "2026-12-26T21:34:15Z");
      const result = await coordinateWebhook(deps, reply("2026-12-26T21:34:15Z"));
      expect(result).toMatchObject({ outcome: "ignored", event: EVENTS.DISCUSSION_REPLY });
      expect(deps.fireRoutine).not.toHaveBeenCalled();
    });

    it("comment after the label -> one round", async () => {
      const deps = depsWith(async () => "2026-12-26T21:34:15Z");
      const result = await coordinateWebhook(deps, reply("2026-12-26T21:34:16Z"));
      expect(result).toMatchObject({ outcome: "applied", from: LABELS.AI_DISCUSSING, event: EVENTS.DISCUSSION_REPLY });
      expect(deps.fireRoutine).toHaveBeenCalledTimes(1);
    });

    it("events unreadable -> the live labels stand: one round, and the failure is logged with owner/repo#n", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const deps = depsWith(async () => {
        throw new Error("GitHub API GET failed: 503");
      });
      const result = await coordinateWebhook(deps, reply("2026-12-26T21:34:14Z"));
      expect(result).toMatchObject({ outcome: "applied", event: EVENTS.DISCUSSION_REPLY });
      expect(deps.fireRoutine).toHaveBeenCalledTimes(1);
      expect(err).toHaveBeenCalledWith(expect.stringContaining("hifi-phil/umbraco-mcp-ops#412"), "GitHub API GET failed: 503");
      err.mockRestore();
    });

    it("no labeled event found -> the live labels stand: one round", async () => {
      const deps = depsWith(async () => null);
      const result = await coordinateWebhook(deps, reply("2026-12-26T21:34:14Z"));
      expect(result).toMatchObject({ outcome: "applied", event: EVENTS.DISCUSSION_REPLY });
      expect(deps.fireRoutine).toHaveBeenCalledTimes(1);
    });

    it("a delivery without comment.created_at -> live labels stand, events not read", async () => {
      const deps = depsWith(async () => "2026-12-26T21:34:15Z");
      const result = await coordinateWebhook(deps, reply(undefined));
      expect(result).toMatchObject({ outcome: "applied", event: EVENTS.DISCUSSION_REPLY });
      expect(deps.getLabelAddedAt).not.toHaveBeenCalled();
    });

    it("the events are read only for a discussion reply, not for another event that carries a comment time", async () => {
      const deps = depsWith(async () => "2026-12-26T21:34:15Z");
      const labelled = input({
        payload: {
          action: "issues.labeled",
          label: { name: LABELS.AI_DISCUSSING },
          comment: { body: "x", created_at: "2026-12-26T21:34:14Z" },
          issue: { state: "open", is_pr: false },
        },
      });
      await coordinateWebhook(deps, labelled);
      expect(deps.getLabelAddedAt).not.toHaveBeenCalled();
    });

    it("the events are read only when the issue is in the discussing state", async () => {
      const deps = fakeDeps({ getLabels: vi.fn(async () => []), getLabelAddedAt: vi.fn(async () => "2026-12-26T21:34:15Z") });
      const result = await coordinateWebhook(deps, reply("2026-12-26T21:34:16Z"));
      expect(result).toMatchObject({ outcome: "ignored", event: EVENTS.DISCUSSION_REPLY });
      expect(deps.getLabelAddedAt).not.toHaveBeenCalled();
    });
  });

  it("another event reads the live labels, whatever its payload snapshot says", async () => {
    // Live labels: this event's own AI_READY plus a pre-existing AI_DISCUSSING, which has no
    // rule for labelled_ai_ready, so it is dropped. A snapshot of [] would hide AI_DISCUSSING
    // and let the build fire; only the live labels give the right answer.
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_READY, LABELS.AI_DISCUSSING]) });
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issues.labeled", label: { name: LABELS.AI_READY }, labels: [] } }),
    );
    expect(result).toEqual({ outcome: "dropped_no_rule", from: LABELS.AI_DISCUSSING, event: EVENTS.LABELLED_AI_READY });
    expect(deps.fireRoutine).not.toHaveBeenCalled();
  });

  it("watchdog timeout is per routine: releases 60, builds 60, others the 30 default", () => {
    expect(watchdogMinutesFor(ROUTINES.AUTO_RELEASE_LOOP)).toBe(60);
    expect(watchdogMinutesFor(ROUTINES.ISSUE_BUILD_LOOP)).toBe(60);
    expect(watchdogMinutesFor(ROUTINES.MERGE_FLOW)).toBe(30);
  });

  it("a labelled_* event's own label doesn't count towards ambiguity — only genuinely pre-existing labels do", async () => {
    // LABELS.AI_READY is what THIS event just added, so it's excluded before
    // checking ambiguity; LABELS.AI_DISCUSSING was already there. The real
    // pre-event state is just "LABELS.AI_DISCUSSING", which has no rule for
    // labelled_ai_ready -- correctly dropped, not ambiguous.
    const deps = fakeDeps({
      getLabels: vi.fn(async () => [LABELS.AI_READY, LABELS.AI_DISCUSSING]),
    });
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issues.labeled", label: { name: LABELS.AI_READY } } }),
    );
    expect(result).toEqual({
      outcome: "dropped_no_rule",
      from: LABELS.AI_DISCUSSING,
      event: EVENTS.LABELLED_AI_READY,
    });
  });

  it("two genuinely pre-existing tracked labels (unrelated to this event) -> ambiguous_state", async () => {
    const deps = fakeDeps({
      getLabels: vi.fn(async () => [LABELS.AI_READY, LABELS.AI_BLOCKED]),
    });
    const body = [
      `<!-- agent-outcome:${ROUTINES.ISSUE_BUILD_LOOP} -->`,
      "```json",
      JSON.stringify({ outcome: "build_succeeded", pr: 123 }),
      "```",
    ].join("\n");
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issue_comment.created", comment: { body } } }),
    );
    expect(result).toEqual({ outcome: "ambiguous_state" });
    expect(deps.addLabel).not.toHaveBeenCalled();
    expect(deps.logTransition).toHaveBeenCalledWith(
      expect.objectContaining({ fromState: "ambiguous" }),
    );
  });
});

describe("coordinateWebhook — a real transition, applied end to end", () => {
  it("labelled_ai_ready: no label ops needed (webhook already added it), fires the routine, sets pendingFire", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_READY]) });
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issues.labeled", label: { name: LABELS.AI_READY } } }),
    );
    expect(result.outcome).toBe("applied");
    expect(deps.addLabel).not.toHaveBeenCalled(); // already present from the triggering webhook
    expect(deps.fireRoutine).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, ROUTINES.ISSUE_BUILD_LOOP);
    expect(deps.setPendingFire).toHaveBeenCalledWith({
      owner: "hifi-phil",
      repo: "umbraco-mcp-ops",
      issueNumber: 412,
      run: ROUTINES.ISSUE_BUILD_LOOP,
    });
    expect(deps.clearPendingFire).not.toHaveBeenCalled();
  });

  it(`build_succeeded outcome artifact, realistic ordering (issue-build-loop's own Step 3 already swapped ${LABELS.AI_READY} -> ${LABELS.PR_OPEN} before commenting): applied as a noop confirm, no GitHub write, clears pendingFire`, async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.PR_OPEN]) });
    const body = [
      "PR opened.",
      "",
      `<!-- agent-outcome:${ROUTINES.ISSUE_BUILD_LOOP} -->`,
      "```json",
      JSON.stringify({ outcome: "build_succeeded", pr: 123 }),
      "```",
    ].join("\n");
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issue_comment.created", comment: { body } } }),
    );
    expect(result.outcome).toBe("applied");
    expect(deps.removeLabel).not.toHaveBeenCalled();
    expect(deps.addLabel).not.toHaveBeenCalled();
    expect(deps.fireRoutine).not.toHaveBeenCalled();
    expect(deps.clearPendingFire).toHaveBeenCalledOnce();
    expect(deps.setPendingFire).not.toHaveBeenCalled();
  });

  it(`Phase 5: build_succeeded marker while ${LABELS.AI_READY} is still on -> the Worker does the swap itself`, async () => {
    // Orchestrated loops post the marker and don't swap, so this is the main
    // path now. For a loop that still swaps, this is the rare reverse race;
    // the Worker's swap is then redundant but harmless (the loop's own
    // remove gets a tolerated 404, its add finds the label present).
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_READY]) });
    await deps.setPendingFire({ owner: "hifi-phil", repo: "umbraco-mcp-ops", issueNumber: 412, run: ROUTINES.ISSUE_BUILD_LOOP });
    const body = [
      `<!-- agent-outcome:${ROUTINES.ISSUE_BUILD_LOOP} -->`,
      "```json",
      JSON.stringify({ outcome: "build_succeeded", pr: 123 }),
      "```",
    ].join("\n");
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issue_comment.created", comment: { body } } }),
    );
    expect(result).toMatchObject({ outcome: "applied", from: LABELS.AI_READY, event: EVENTS.BUILD_SUCCEEDED });
    expect(deps.removeLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.AI_READY);
    expect(deps.addLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.PR_OPEN);
    expect(deps.fireRoutine).not.toHaveBeenCalled();
    expect(await deps.getPendingFire()).toBeNull(); // the outcome ends the watch
  });

  it(`Phase 5: release_blocked marker while ${LABELS.AUTO_RELEASING} is still on -> the Worker removes it`, async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_RELEASING]) });
    const body = [
      `<!-- agent-outcome:${ROUTINES.AUTO_RELEASE_LOOP} -->`,
      "```json",
      JSON.stringify({ outcome: "release_blocked", reason: "pre-publish review: BLOCK" }),
      "```",
    ].join("\n");
    const result = await coordinateWebhook(deps, input({ payload: { action: "issue_comment.created", comment: { body } } }));
    expect(result).toMatchObject({ outcome: "applied", from: LABELS.AUTO_RELEASING, event: EVENTS.RELEASE_BLOCKED });
    expect(deps.removeLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.AUTO_RELEASING);
  });

  it("merged PR: closes the issue via the close effect, not a label op", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]) });
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "pull_request.closed", pull_request: { merged: true } } }),
    );
    expect(result.outcome).toBe("applied");
    expect(deps.closeIssue).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412);
    expect(deps.addLabel).not.toHaveBeenCalled();
    expect(deps.removeLabel).not.toHaveBeenCalled();
  });

  it("labelled_ai_discussing: fires issue-discuss-loop but does NOT arm the watchdog (it never reports an outcome)", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_DISCUSSING]) });
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issues.labeled", label: { name: LABELS.AI_DISCUSSING } } }),
    );
    expect(result.outcome).toBe("applied");
    expect(deps.fireRoutine).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, ROUTINES.ISSUE_DISCUSS_LOOP);
    expect(deps.setPendingFire).not.toHaveBeenCalled();
    expect(deps.clearPendingFire).toHaveBeenCalledOnce();
  });
});

describe(`coordinateWebhook — leaving ${LABELS.AI_STUCK}`, () => {
  const outcomeComment = (outcome: Record<string, unknown>) =>
    [`<!-- agent-outcome:${ROUTINES.ISSUE_BUILD_LOOP} -->`, "```json", JSON.stringify(outcome), "```"].join("\n");

  it(`a late build_succeeded after the routine's own swap landed (${LABELS.AI_STUCK} + ${LABELS.PR_OPEN}): read as ${LABELS.AI_STUCK}, only ${LABELS.AI_STUCK} removed`, async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_STUCK, LABELS.PR_OPEN]) });
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issue_comment.created", comment: { body: outcomeComment({ outcome: "build_succeeded", pr: 123 }) } } }),
    );
    expect(result).toMatchObject({ outcome: "applied", from: LABELS.AI_STUCK, event: EVENTS.BUILD_SUCCEEDED });
    expect(deps.removeLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.AI_STUCK);
    expect(deps.addLabel).not.toHaveBeenCalled(); // LABELS.PR_OPEN already there
  });

  it(`a late build_blocked with no swap visible yet (only ${LABELS.AI_STUCK}): swaps ${LABELS.AI_STUCK} -> ${LABELS.AI_BLOCKED} itself`, async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_STUCK]) });
    await coordinateWebhook(
      deps,
      input({ payload: { action: "issue_comment.created", comment: { body: outcomeComment({ outcome: "build_blocked", reason: "ambiguous spec" }) } } }),
    );
    expect(deps.removeLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.AI_STUCK);
    expect(deps.addLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.AI_BLOCKED);
  });

  it(`a human retry — re-adding ${LABELS.AI_READY} on a stuck issue: removes ${LABELS.AI_STUCK}, re-fires issue-build-loop, re-arms the watchdog`, async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_STUCK, LABELS.AI_READY]) });
    const result = await coordinateWebhook(
      deps,
      input({ payload: { action: "issues.labeled", label: { name: LABELS.AI_READY } } }),
    );
    expect(result).toMatchObject({ outcome: "applied", from: LABELS.AI_STUCK });
    expect(deps.removeLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.AI_STUCK);
    expect(deps.addLabel).not.toHaveBeenCalled();
    expect(deps.fireRoutine).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, ROUTINES.ISSUE_BUILD_LOOP);
    expect(deps.setPendingFire).toHaveBeenCalledOnce();
  });

  it(`${LABELS.AI_STUCK} plus two other tracked labels is still genuinely ambiguous`, () => {
    expect(deriveState([LABELS.AI_STUCK, LABELS.PR_OPEN, LABELS.AUTO_MERGING])).toBe("ambiguous");
  });
});

describe("coordinateWebhook — manual_override (a person editing a tracked label)", () => {
  const bot = "umbraco-agent-orchestrator[bot]";
  const change = (action: string, label: string, login = "phil", type: "User" | "Bot" = "User") =>
    input({ deliveryId: "d-manual", payload: { action, label: { name: label }, sender: { login, type } } });
  const row = (deps: Deps) => (deps.logTransition as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];

  it(`a person clears ${LABELS.AI_BLOCKED} -> a manual_override row: before, the change, who, after; nothing written to GitHub`, async () => {
    const deps = fakeDeps({ botLogin: async () => bot, getLabels: vi.fn(async () => []) });
    const result = await coordinateWebhook(deps, change("issues.unlabeled", LABELS.AI_BLOCKED));
    expect(result).toEqual({ outcome: "manual_override", change: `-${LABELS.AI_BLOCKED}`, by: "phil" });
    expect(row(deps)).toMatchObject({ deliveryId: "d-manual", event: "manual_override", fromState: LABELS.AI_BLOCKED, droppedReason: null });
    expect(JSON.parse(row(deps).toEffect)).toEqual({ kind: "manual", change: `-${LABELS.AI_BLOCKED}`, by: "phil", now: "none" });
    expect(deps.addLabel).not.toHaveBeenCalled();
    expect(deps.removeLabel).not.toHaveBeenCalled();
    expect(deps.fireRoutine).not.toHaveBeenCalled();
  });

  it(`a person adds ${LABELS.MERGE_BLOCKED} by hand -> logged, from ${LABELS.AUTO_MERGING}`, async () => {
    const deps = fakeDeps({ botLogin: async () => bot, getLabels: vi.fn(async () => [LABELS.AUTO_MERGING, LABELS.MERGE_BLOCKED]) });
    const result = await coordinateWebhook(deps, change("pull_request.labeled", LABELS.MERGE_BLOCKED));
    expect(result).toMatchObject({ outcome: "manual_override", change: `+${LABELS.MERGE_BLOCKED}` });
    expect(row(deps).fromState).toBe(LABELS.AUTO_MERGING);
  });

  it(`a person removes ${LABELS.AUTO_MERGING} from a ${LABELS.MERGE_BLOCKED} PR (contextual there, normally unlogged) -> logged`, async () => {
    const deps = fakeDeps({ botLogin: async () => bot, getLabels: vi.fn(async () => [LABELS.MERGE_BLOCKED]) });
    const result = await coordinateWebhook(deps, change("pull_request.unlabeled", LABELS.AUTO_MERGING));
    expect(result).toMatchObject({ outcome: "manual_override", change: `-${LABELS.AUTO_MERGING}` });
  });

  it(`a quick ${LABELS.AI_BLOCKED} removal then ${LABELS.AI_READY} add: each row names the state the person left, never ambiguous`, async () => {
    // Live labels already hold both changes; each event's own snapshot doesn't.
    const live = vi.fn(async () => [LABELS.AI_READY]);
    const withLabels = (action: string, label: string, labels: string[]) =>
      input({ deliveryId: "d-manual", payload: { action, label: { name: label }, labels, sender: { login: "phil", type: "User" } } });
    const removed = fakeDeps({ botLogin: async () => bot, getLabels: live });
    await coordinateWebhook(removed, withLabels("issues.unlabeled", LABELS.AI_BLOCKED, []));
    expect(row(removed).fromState).toBe(LABELS.AI_BLOCKED);
    expect(JSON.parse(row(removed).toEffect).now).toBe("none");
    const added = fakeDeps({ botLogin: async () => bot, getLabels: live });
    await coordinateWebhook(added, withLabels("issues.labeled", LABELS.AI_READY, [LABELS.AI_READY]));
    expect(row(added).event).toBe(EVENTS.LABELLED_AI_READY);
    expect(row(added).fromState).toBe("none");
    expect(row(added).droppedReason).toBeNull();
  });

  it("the Worker's own bot changing a label -> not an override, nothing logged", async () => {
    const deps = fakeDeps({ botLogin: async () => bot, getLabels: vi.fn(async () => []) });
    expect(await coordinateWebhook(deps, change("issues.unlabeled", LABELS.AI_BLOCKED, bot, "Bot"))).toEqual({ outcome: "no_event" });
    expect(deps.logTransition).not.toHaveBeenCalled();
  });

  it("a person adding a trigger label is a command, not an override: its own rule's row", async () => {
    const deps = fakeDeps({ botLogin: async () => bot, getLabels: vi.fn(async () => [LABELS.AI_READY]) });
    expect(await coordinateWebhook(deps, change("issues.labeled", LABELS.AI_READY))).toMatchObject({
      outcome: "applied",
      event: EVENTS.LABELLED_AI_READY,
    });
    expect(row(deps).event).toBe(EVENTS.LABELLED_AI_READY);
  });

  it("an untracked label (dependencies) -> nothing logged", async () => {
    const deps = fakeDeps({ botLogin: async () => bot });
    expect(await coordinateWebhook(deps, change("issues.labeled", "dependencies"))).toEqual({ outcome: "no_event" });
    expect(deps.logTransition).not.toHaveBeenCalled();
  });
});

describe("coordinateWebhook — a closed issue", () => {
  it("a trigger label added to a closed issue starts nothing (a closed release isn't released again)", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_RELEASING]) });
    const msg = input({
      payload: { action: "issues.labeled", label: { name: LABELS.AUTO_RELEASING }, issue: { state: "closed", is_pr: false } },
    });
    expect(await coordinateWebhook(deps, msg)).toEqual({ outcome: "closed_issue", event: EVENTS.LABELLED_AUTO_RELEASING });
    expect(deps.fireRoutine).not.toHaveBeenCalled();
    expect(deps.logTransition).not.toHaveBeenCalled();
  });

  it("an open one still starts as usual", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_RELEASING]) });
    const msg = input({
      payload: { action: "issues.labeled", label: { name: LABELS.AUTO_RELEASING }, issue: { state: "open", is_pr: false } },
    });
    expect(await coordinateWebhook(deps, msg)).toMatchObject({ outcome: "applied" });
  });
});

describe("a loop label added to a closed or merged PR (#721)", () => {
  const labelOn = (label: string, pull_request: Record<string, unknown>) =>
    input({ payload: { action: "pull_request.labeled", label: { name: label }, sender: { login: "phil", type: "User" as const }, pull_request } as never });

  it("the rework label on a merged PR: dropped and logged as merged, no fire, no label", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_REWORKING]) });
    await coordinateWebhook(deps, labelOn(LABELS.AUTO_REWORKING, { merged: true, state: "closed" }));
    expect(deps.fireRoutine).not.toHaveBeenCalled();
    expect(deps.addLabel).not.toHaveBeenCalled();
    expect(deps.logTransition).toHaveBeenCalledWith(expect.objectContaining({ droppedReason: "pr merged", run: null }));
  });

  it("the review label on a PR closed without merging: dropped as closed", async () => {
    const deps = fakeDeps();
    await coordinateWebhook(deps, labelOn(LABELS.AI_REVIEWING, { merged: false, state: "closed" }));
    expect(deps.fireRoutine).not.toHaveBeenCalled();
    expect(deps.logTransition).toHaveBeenCalledWith(expect.objectContaining({ droppedReason: "pr closed" }));
  });

  it("the merge label on a merged PR: no fire, no error", async () => {
    const deps = fakeDeps();
    const result = await coordinateWebhook(deps, labelOn(LABELS.AUTO_MERGING, { merged: true, state: "closed" }));
    expect(result).toMatchObject({ outcome: "closed_issue" });
    expect(deps.fireRoutine).not.toHaveBeenCalled();
  });

  it("an open PR is unaffected", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_REWORKING]) });
    await coordinateWebhook(deps, labelOn(LABELS.AUTO_REWORKING, { merged: false, state: "open" }));
    expect(deps.fireRoutine).toHaveBeenCalled();
  });
});
