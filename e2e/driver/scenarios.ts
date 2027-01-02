// The scenarios from docs/agent-orchestration/14-e2e-testing.md, plus
// everything else the orchestrator does today. Each one's setup is
// genuinely real (CI really fails, the conflict is real), so a real agent
// given it should end where the hint scripts the stub to; the hint is only
// for the stub. Assertions are on labels, the path the labels took, markers
// and end state, never on comment wording (bar the orchestrator's own fixed
// phrases). Every scenario uses its own issues/PRs, so they run concurrently.

import { expect } from "vitest";
import { readFileSync } from "node:fs";
import { agentControl, parseAgents } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { agentLine, agentScript, BLOCKED_BY_SCRIPT_REASON, BLOCKED_DETAIL, BLOCKED_MISMATCH, ENDED_DETAIL, outcomeComment } from "../stub/src/loops";
import { runHook } from "./hook";
import type { Outcome } from "@orchestrator/graph/outcomes";
import {
  addLabel,
  cleanUp,
  closeWithMarker,
  waitListed,
  comment,
  devSha,
  gh,
  hasMarker,
  labelHistory,
  labelledAt,
  merge,
  openIssue,
  openPr,
  putFile,
  removeLabel,
  driverLogin,
  forceAgents,
  setControl,
  sweep,
  REPO,
  review,
  setHint,
  sleep,
  snapshot,
  statusOf,
  transitions,
  waitFor,
  waitForChecks,
  ciRuns,
  waitForMergeable,
  type LogRow,
  type Snapshot,
} from "./github";

// alone: run by itself, after the others: it flips a switch that would change what they do.
// skip: why it can't run yet; it's reported as skipped.
export type Scenario = { name: string; timeoutMs: number; alone?: boolean; skip?: string; run: () => Promise<void> };

const MIN = 60_000;
/** The sandbox's watchdog (tofu's e2e_watchdog_minutes). */
const WATCHDOG_MINUTES = Number(process.env.E2E_WATCHDOG_MINUTES ?? 2);
// Two timeouts: a run that never reports a step is fired once more before it's stuck
// (coordinate/watchdog.ts); one that did report goes straight there, well inside this.
const STUCK_WAIT = (2 * WATCHDOG_MINUTES + 2) * MIN;
/** How long a review scenario gives each CI run: GitHub Actions can queue a
 * sandbox run for minutes (05-10-2026: one started 5.5 min after its push),
 * and the review waits for green CI before it fires. Only spent if CI is slow. */
const CI_WAIT = 8 * MIN;
/** The sandbox's CI-fix and review-round caps (tofu's e2e_rework_cap). */
const CAP = Number(process.env.E2E_REWORK_CAP ?? 1);

/** For the audit (run.e2e.test.ts): an issue whose label delivery to redeliver, and the two PRs sharing a head. */
// sweepIssues: every attempt's issue (a retried scenario leaves its first
// attempt's scripted refusal behind); sweepIssue: the latest.
export const runLog: { redeliverIssue?: number; sharedHead?: number[]; manualOverrideIssue?: number; sweepIssue?: number; sweepIssues?: number[] } = {};

/** Every issue and PR this run's scenarios created (each registers its own,
 * see scoped()), so the audit judges only the run's items, not whatever
 * else touched the sandbox in the same minutes. */
export const runItems = new Set<number>();

const labelsAre = (...want: string[]) => (s: Snapshot) => JSON.stringify(s.labels) === JSON.stringify([...want].sort());
const expectLabels = (s: Snapshot, n: number, ...want: string[]) => expect(s.labels, `#${n} labels`).toEqual([...want].sort());
const hasComment = (s: Snapshot, ...parts: string[]) => s.comments.some((c) => parts.every((p) => c.includes(p)));

type Track = { n: (x: number) => number; branch: (b: string) => string };

/** Runs `body`, then closes and deletes whatever it registered. */
async function scoped(body: (t: Track) => Promise<void>) {
  const numbers: number[] = [];
  const branches: string[] = [];
  try {
    await body({ n: (x) => (numbers.push(x), runItems.add(x), x), branch: (b) => (branches.push(b), b) });
  } finally {
    await cleanUp(numbers, branches);
  }
}

async function trackedPr(t: Track, opts: Parameters<typeof openPr>[0]) {
  const pr = await openPr(opts);
  t.n(pr.number);
  t.branch(pr.branch);
  return pr;
}

/** A loop that never reports: the trigger goes on, and the watchdog moves it to {@link LABELS.AI_STUCK}. */
async function expectStuck(n: number, trigger: string): Promise<Snapshot> {
  await addLabel(n, trigger);
  const s = await waitFor(n, labelsAre(LABELS.AI_STUCK), STUCK_WAIT);
  expectLabels(s, n, LABELS.AI_STUCK);
  expect(hasComment(s, "hasn't reported back within", `${WATCHDOG_MINUTES} minutes`), `#${n} watchdog comment`).toBe(true);
  await expectLogged(n, { event: "watchdog_expired", effect: LABELS.AI_STUCK });
  return s;
}

/**
 * The D1 log has these events for `n`, in this order (others may sit
 * between), each enforced and actually applied. `effect` optionally names
 * a label the row's effect must mention.
 */
const expectLogged = (n: number, ...want: Wanted[]): Promise<LogRow[]> => expectRows(`#${n}`, () => transitions(n), want);

type Wanted = string | { event: string; effect?: string; run?: string };

/** The same, over the rows `read` gives; `what` names them in a failure. */
async function expectRows(what: string, read: () => Promise<LogRow[]>, want: Wanted[]): Promise<LogRow[]> {
  // GitHub can show the outcome a moment before the webhook that logs it has
  // run (found on #251: merged on GitHub, its row a second behind), so give
  // the log a few seconds to catch up before checking it.
  const last = typeof want.at(-1) === "string" ? (want.at(-1) as string) : (want.at(-1) as { event: string }).event;
  let rows = await read();
  for (let tries = 0; tries < 6 && !rows.some((r) => r.event === last); tries++) {
    await sleep(5000);
    rows = await read();
  }
  let i = 0;
  for (const w of want) {
    const spec = typeof w === "string" ? { event: w } : w;
    while (
      i < rows.length &&
      !(
        rows[i]!.event === spec.event &&
        (!spec.effect || (rows[i]!.to_effect ?? "").includes(spec.effect)) &&
        (!spec.run || rows[i]!.run === spec.run)
      )
    ) {
      i++;
    }
    expect(i < rows.length, `${what} log has ${JSON.stringify(spec)} (in order) — rows: ${rows.map((r) => r.event).join(", ")}`).toBe(true);
    expect(rows[i]!.mode, `${what} ${spec.event} row mode`).toBe("enforce");
    expect(rows[i]!.dropped_reason, `${what} ${spec.event} row applied`).toBeNull();
    i++;
  }
  return rows;
}

/** A late loop's outcome, posted as the loop would (the marker isn't identity-guarded). */
const lateOutcome = (n: number, loop: string, outcome: Outcome) => comment(n, outcomeComment(loop, outcome));

/** The agents this release ships (plugins/specialist-agents/agents.json), which the Worker reads from main. */
const shippedAgents = () => parseAgents(readFileSync(new URL("../../plugins/specialist-agents/agents.json", import.meta.url), "utf8")).agents;
/** The first that answers in discussions, if one does yet. */
const discussAgent = shippedAgents().find((a) => a.hooks.includes("discuss"))?.id;
/** The agent firedAgent raises issues for, when it also has the review hook. */
const reviewAgent = shippedAgents()[0]?.hooks.includes("review") ? shippedAgents()[0]!.id : undefined;

/** How long firedAgent waits: two attempts of a failing agent scenario stay well inside the deploy step's timeout. */
const AGENT_FIRE_WAIT = 4 * MIN;

/** One fire of an agent: whose, the issue that scripts the stub's run, and the log's last row before it. */
type AgentRun = { id: string; script: number; since: number };

/** What the log holds of this agent's runs since `since`, oldest first: they have no issue, so their rows are under 0, the repo's own activity. */
async function agentRows({ id, since }: Pick<AgentRun, "id" | "since">): Promise<LogRow[]> {
  return (await transitions(0)).filter((r) => r.id > since && (JSON.parse(r.to_effect ?? "{}") as { agent?: string }).agent === id);
}

const applied = (rows: LogRow[], event: string) => rows.filter((r) => r.event === event && r.dropped_reason === null);

const expectAgentLogged = (run: AgentRun, ...want: Wanted[]): Promise<LogRow[]> => expectRows(`agent ${run.id}`, () => agentRows(run), want);

/** The one issue this run raised, from the log. */
async function raisedBy(run: AgentRun): Promise<number> {
  const said = applied(await agentRows(run), "agent_issue_proposed").flatMap((r) => (JSON.parse(r.to_effect ?? "{}") as { issue?: number }).issue ?? []);
  expect(said, `agent ${run.id}: one issue raised`).toHaveLength(1);
  return said[0]!;
}

/** No home issue is made for an agent (#748): none carrying {@link LABELS.AI_AGENT} was created since `from`. One an earlier version made is older. */
async function expectNoHomeIssue(from: string): Promise<void> {
  const labelled = await gh<{ number: number; created_at: string }[]>(
    "GET",
    `/repos/${REPO}/issues?labels=${encodeURIComponent(LABELS.AI_AGENT)}&state=all&sort=created&direction=desc&per_page=100`,
  );
  expect(labelled.filter((i) => i.created_at >= from).map((i) => `#${i.number}`), "home issues created").toEqual([]);
}

/**
 * The first agent in plugins/specialist-agents/agents.json, switched on and
 * fired once. The issue that scripts the stub's run is opened before the switch
 * goes on, so no fire goes out without it (with build triage on, the stub's triage holds that issue too: harmless).
 */
async function firedAgent(t: Track, hint: string, agentId = shippedAgents()[0]?.id): Promise<AgentRun> {
  const id = agentId;
  if (!id) throw new Error("plugins/specialist-agents/agents.json lists no agent");
  const from = new Date(Date.now() - 5_000).toISOString().replace(/\.\d+Z$/, "Z");
  // Only this run's issue may script it: close any an earlier scenario or attempt left open, then wait for the new one to be listed.
  await closeWithMarker(agentScript(id));
  const script = t.n(await openIssue("agent script", `What the stub's ${id} agent does in this scenario.\n\n${agentScript(id)}`, hint));
  await waitListed(script, agentScript(id));
  const run: AgentRun = { id, script, since: Math.max(0, ...(await transitions(0)).map((r) => r.id)) };
  await setControl(agentControl(id), true);
  try {
    // The other scenarios' builds and the sandbox's shared routine come
    // first, so ask until there's room. The deployed alarm may get there
    // before this does: a fire it makes counts as well.
    const fired = async () => applied(await agentRows(run), "agent_scheduled").length > 0;
    // Short: a fault here must not use the deploy step's 45 minutes, even with the retry.
    const deadline = Date.now() + AGENT_FIRE_WAIT;
    let last = "no pass ran";
    while (!(await fired()) && Date.now() < deadline) {
      const pass = await forceAgents();
      last = `fired [${pass.fired.join(", ")}], skipped [${pass.skipped.join(", ")}], errors [${pass.errors.join(", ")}]`;
      if (!(await fired())) await sleep(10_000);
    }
    // The last pass says why an agent wasn't fired (a skip reason, an error), which the bare log row doesn't.
    if (!(await fired())) throw new Error(`${id}: no agent_scheduled row within ${AGENT_FIRE_WAIT / MIN} min; last agent pass: ${last}`);
    await expectAgentLogged(run, { event: "agent_scheduled", run: "agent" });
    // The switch is one of the caps a proposal is checked against, so it stays on until the agent has reported.
    if (hint === "agent_propose") await expectAgentLogged(run, "agent_scheduled", "agent_issue_proposed");
    await expectNoHomeIssue(from);
    return run;
  } finally {
    await setControl(agentControl(id), false);
  }
}

export const scenarios: Scenario[] = [
  // --- The lane --------------------------------------------------------------
  {
    name: `full lane: build -> PR -> ${LABELS.AUTO_MERGING} -> merged (issue ${LABELS.READY_FOR_RELEASE}), then release -> published (issue closed)`,
    timeoutMs: 8 * MIN + CI_WAIT,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("Add a build note", "Add a file under builds/ for this issue.", "success"));
        await addLabel(issue, LABELS.AI_READY);
        const built = await waitFor(issue, labelsAre(LABELS.PR_OPEN), 2 * MIN);
        expectLabels(built, issue, LABELS.PR_OPEN);
        expect(hasMarker(built, "issue-build-loop", "build_succeeded"), `#${issue} build_succeeded marker`).toBe(true);
        const pr = t.n(Number(built.comments.join("\n").match(/"outcome":"build_succeeded","pr":(\d+)/)?.[1]));
        // The live-status view: the built issue shows its last run.
        expect(await statusOf(issue), `#${issue} status`).toMatchObject({
          state: LABELS.PR_OPEN,
          routine: "issue-build-loop",
          attempt: 1,
          running: 0,
        });

        // The orchestrator hands the build's PR its review: the stub only reports
        // build_succeeded, so the label (and the review it starts once CI is
        // green) comes from the Worker. A person's approval follows the pass.
        const reviewed = await waitFor(pr, (s) => labelsAre(LABELS.READY_FOR_REVIEW)(s) && hasMarker(s, "review-loop", "review_passed"), CI_WAIT);
        expectLabels(reviewed, pr, LABELS.READY_FOR_REVIEW);
        await expectLogged(
          pr,
          { event: "review_ci_passed", run: "review-loop" },
          { event: "review_passed", effect: LABELS.READY_FOR_REVIEW },
        );

        // The PR merges, and its "Closes #N" moves the issue on.
        await addLabel(pr, LABELS.AUTO_MERGING);
        const merged = await waitFor(pr, (s) => s.merged, 4 * MIN);
        expect(merged.merged, `PR #${pr} merged`).toBe(true);
        expectLabels(await waitFor(issue, labelsAre(LABELS.READY_FOR_RELEASE), MIN), issue, LABELS.READY_FOR_RELEASE);

        // The work log (16-work-log.md): the stub's build wrote a journal entry,
        // a decision pointing at it and a build entry on the issue with its
        // fire's log_token, and the merge exported them as one comment on the PR.
        const exported = (s: { comments: string[] }) => s.comments.find((c) => c.startsWith("📒 **Work log**"));
        const log = exported(await waitFor(pr, (s) => !!exported(s), MIN));
        expect(log, `PR #${pr} work log`).toMatch(
          new RegExp(`### Decisions \\(1\\)\\n\\n- \\*\\*judgment-call\\*\\* · One file per build \\(e2e #${issue}\\) — .* · from journal #\\d+\\)_`),
        );
        expect(log, `PR #${pr} work log`).toContain("### Build log (1)");
        expect(log, `PR #${pr} work log`).toContain("### Journal (1)");
        expect(log, `PR #${pr} work log`).toContain(`Decision: one file per build (e2e #${issue}).`);

        // A release containing the merge closes the issue. The release split:
        // before (the stub's agent approves), the merge (the orchestrator, as
        // the App), after (release-publish: the stub tags main as the repo's
        // workflow would and reports release_published with the tag).
        const release = t.n(await openIssue("release (e2e, retitled below)", "Release what's on dev.", "approve"));
        const version = `0.0.${release}`;
        await gh("PATCH", `/repos/${REPO}/issues/${release}`, { title: `release ${version}` });
        try {
          await addLabel(release, LABELS.AUTO_RELEASING);
          const published = await waitFor(release, (s) => s.state === "closed", 2 * MIN);
          expect(published.state, `#${release}`).toBe("closed");
          expect(hasMarker(published, "auto-release-loop", "release_approved"), `#${release} marker`).toBe(true);
          const shipped = await waitFor(issue, (s) => s.state === "closed", MIN);
          expect(shipped.state, `#${issue} closed by the release`).toBe("closed");

          await expectLogged(
            issue,
            { event: "labelled_ai_ready", run: "issue-build-loop" },
            { event: "build_succeeded", effect: LABELS.PR_OPEN },
            { event: "pr_merged", effect: LABELS.READY_FOR_RELEASE },
            { event: "released", effect: "close" },
          );
          await expectLogged(pr, { event: "labelled_auto_merging", run: "merge-flow" }, { event: "merged", effect: "close" });
          await expectLogged(
            release,
            { event: "labelled_auto_releasing", run: "auto-release-loop" },
            { event: "release_approved" },
            { event: "release_merged", run: "release-publish" },
            { event: "release_published", effect: "close" },
          );
          const releasePrs = await gh<{ number: number; merged_at: string | null; merge_commit_sha: string | null; head: { ref: string } }[]>(
            "GET",
            `/repos/${REPO}/pulls?state=closed&base=main&per_page=20`,
          );
          const releasePr = releasePrs.find((p) => p.head.ref === `release/${version}`);
          expect(releasePr?.merged_at, `release/${version} merged into main by the orchestrator`).toBeTruthy();
          const merge = await gh<{ parents: unknown[] }>("GET", `/repos/${REPO}/commits/${releasePr?.merge_commit_sha}`);
          expect(merge.parents.length, "a merge commit, not a squash").toBe(2);

          // After the closes' own webhooks have all landed (issues.closed comes
          // after the Worker's own close, and must not put a row back).
          await sleep(20_000);
          expect(await statusOf(pr), `PR #${pr} status, closed`).toBeUndefined();
          expect(await statusOf(release), `#${release} status, closed`).toBeUndefined();
          expect(await statusOf(issue), `#${issue} status, closed`).toBeUndefined();
        } finally {
          await gh("DELETE", `/repos/${REPO}/git/refs/tags/v${version}`).catch(() => {});
          await gh("DELETE", `/repos/${REPO}/git/refs/heads/release/${version}`).catch(() => {});
        }
      }),
  },
  {
    name: `build blocked: ${LABELS.AI_READY} -> ${LABELS.AI_BLOCKED}`,
    timeoutMs: 3 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(
          await openIssue(
            "Add a flux capacitor to ci-state",
            "Needs a design decision nobody has made yet: what should a flux capacitor do here? Block until a human decides.",
            "blocked",
          ),
        );
        runLog.redeliverIssue = issue;
        await addLabel(issue, LABELS.AI_READY);
        const s = await waitFor(issue, labelsAre(LABELS.AI_BLOCKED), 2 * MIN);
        expectLabels(s, issue, LABELS.AI_BLOCKED);
        expect(s.state).toBe("open");
        expect(hasMarker(s, "issue-build-loop", "build_blocked"), `#${issue} marker`).toBe(true);
        await expectLogged(issue, { event: "labelled_ai_ready", run: "issue-build-loop" }, { event: "build_blocked", effect: LABELS.AI_BLOCKED });
      }),
  },
  {
    name: `live status: a release closed by hand with ${LABELS.AUTO_RELEASING} still on -> its row goes`,
    timeoutMs: 2 * MIN,
    run: () =>
      scoped(async (t) => {
        // issue_closed from LABELS.AUTO_RELEASING is a noop rule that applies; the
        // row must still go, whatever order the close's webhooks land in.
        const issue = t.n(await openIssue("Close me mid-release", "A person closes this while it's releasing.", "silent"));
        await addLabel(issue, LABELS.AUTO_RELEASING);
        let row = await statusOf(issue);
        for (let tries = 0; tries < 10 && !row; tries++) {
          await sleep(3000);
          row = await statusOf(issue);
        }
        expect(row, `#${issue} status, releasing`).toMatchObject({ state: LABELS.AUTO_RELEASING, routine: "auto-release-loop", running: 1 });

        await gh("PATCH", `/repos/${REPO}/issues/${issue}`, { state: "closed" });
        await expectLogged(issue, { event: "labelled_auto_releasing", run: "auto-release-loop" }, { event: "issue_closed", effect: "noop" });
        await sleep(10_000);
        expect(await statusOf(issue), `#${issue} status, closed`).toBeUndefined();
      }),
  },
  {
    name: `manual override: a human clears ${LABELS.AI_BLOCKED} -> logged as manual_override, nothing else done`,
    timeoutMs: 3 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("Clear a block by hand", "Blocks, then a maintainer clears it.", "blocked"));
        runLog.manualOverrideIssue = issue;
        await addLabel(issue, LABELS.AI_READY);
        expectLabels(await waitFor(issue, labelsAre(LABELS.AI_BLOCKED), 2 * MIN), issue, LABELS.AI_BLOCKED);

        await removeLabel(issue, LABELS.AI_BLOCKED);
        const rows = await expectLogged(issue, "build_blocked", "manual_override");
        const override = rows.find((r) => r.event === "manual_override")!;
        expect(override.from_state).toBe(LABELS.AI_BLOCKED);
        expect(JSON.parse(override.to_effect!)).toEqual({ kind: "manual", change: `-${LABELS.AI_BLOCKED}`, by: await driverLogin(), now: "none" });
        await sleep(10_000); // and the Worker did nothing about it
        expectLabels(await snapshot(issue), issue);
      }),
  },
  {
    name: `release blocked: ${LABELS.AUTO_RELEASING} removed, issue stays open`,
    timeoutMs: 3 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("release 9.9.9", "Release with a failing pre-publish review.", "blocked"));
        await addLabel(issue, LABELS.AUTO_RELEASING);
        const s = await waitFor(issue, (x) => x.labels.length === 0, 2 * MIN);
        expectLabels(s, issue);
        expect(s.state).toBe("open");
        expect(hasMarker(s, "auto-release-loop", "release_blocked"), `#${issue} marker`).toBe(true);
        await expectLogged(issue, "labelled_auto_releasing", { event: "release_blocked", effect: "unlabel" });
      }),
  },
  {
    name: `review rework: ${LABELS.AUTO_REWORKING} -> push -> label cleared`,
    timeoutMs: 3 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "review rework", hint: "rework", files: { [`notes/${Date.now()}.txt`]: "draft\n" } });
        await addLabel(pr.number, LABELS.AUTO_REWORKING);
        const s = await waitFor(pr.number, (x) => x.labels.length === 0, 2 * MIN);
        expectLabels(s, pr.number);
        const commits = await gh<unknown[]>("GET", `/repos/${REPO}/pulls/${pr.number}/commits`);
        expect(commits.length, "the stub's rework push").toBe(2);
        await expectLogged(pr.number, { event: "labelled_auto_reworking", run: "rework-loop" }, { event: "rework_pushed", effect: "unlabel" });
      }),
  },
  {
    name: `discussion: ${LABELS.AI_DISCUSSING} -> a round, a human reply -> the next round; '//' replies are ignored`,
    timeoutMs: 3 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("What colour should the button be?", "Talk it through first.", "discuss"));
        const rounds = (s: Snapshot) => s.comments.filter((c) => c.startsWith("<!-- issue-discuss-loop -->")).length;
        await addLabel(issue, LABELS.AI_DISCUSSING);
        expect(rounds(await waitFor(issue, (s) => rounds(s) === 1, MIN)), "round 1").toBe(1);

        await comment(issue, "Blue, please.");
        expect(rounds(await waitFor(issue, (s) => rounds(s) === 2, MIN)), "round 2").toBe(2);

        await comment(issue, "// a note to self, not a reply");
        await sleep(20_000);
        const s = await snapshot(issue);
        expect(rounds(s), "no round for a '//' comment").toBe(2);
        expectLabels(s, issue, LABELS.AI_DISCUSSING);
        const rows = await expectLogged(
          issue,
          { event: "labelled_ai_discussing", run: "issue-discuss-loop" },
          { event: "discussion_reply", run: "issue-discuss-loop" },
        );
        expect(rows.filter((r) => r.event === "discussion_reply"), "one logged reply, not two").toHaveLength(1);
      }),
  },
  {
    name: `discussion: a comment, then ${LABELS.AI_DISCUSSING} straight after -> one round, not two`,
    timeoutMs: 3 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("Which logo?", "Comment first, label second.", "discuss"));
        const rounds = (s: Snapshot) => s.comments.filter((c) => c.startsWith("<!-- issue-discuss-loop -->")).length;
        // The comment is made before the label; the label follows within a second. Only the
        // label may start a round: the comment's payload must report issue.labels as of the comment.
        await comment(issue, "Context before the label.");
        await addLabel(issue, LABELS.AI_DISCUSSING);
        expect(rounds(await waitFor(issue, (s) => rounds(s) === 1, MIN)), "round 1").toBe(1);
        await sleep(20_000);
        const s = await snapshot(issue);
        expect(rounds(s), "exactly one round-1 reply").toBe(1);
        const rows = await expectLogged(issue, { event: "labelled_ai_discussing", run: "issue-discuss-loop" });
        expect(rows.filter((r) => r.run === "issue-discuss-loop"), "one issue-discuss-loop row").toHaveLength(1);
      }),
  },

  // --- The merge gate ------------------------------------------------------------
  {
    name: `CI red before ${LABELS.AUTO_MERGING}: ${LABELS.AUTO_REWORKING} at label time -> fix -> ${LABELS.AUTO_MERGING} -> merged`,
    timeoutMs: 8 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "ci red first", hint: "ci_fail", files: { "ci-state": "fail\n" } });
        const runs = await waitForChecks(pr.number);
        expect(runs.map((r) => r.conclusion), "CI red before the label").toContain("failure");
        await addLabel(pr.number, LABELS.AUTO_MERGING);
        const s = await waitFor(pr.number, (x) => x.merged, 7 * MIN);
        expect(s.merged, `PR #${pr.number} merged`).toBe(true);
        expect(await labelHistory(pr.number)).toEqual(expect.arrayContaining([`+${LABELS.AUTO_REWORKING}`, `-${LABELS.AUTO_REWORKING}`]));
        expect(hasComment(s, "🔧 CI failing", `attempt 1 of ${CAP}`)).toBe(true);
      }),
  },
  {
    name: `CI red after ${LABELS.AUTO_MERGING}: the check_suite path -> ${LABELS.AUTO_REWORKING} -> fix -> merged`,
    timeoutMs: 8 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "ci red later", hint: "ci_fail", files: { "ci-state": "fail\n" } });
        await addLabel(pr.number, LABELS.AUTO_MERGING);
        const labelled = await labelledAt(pr.number, LABELS.AUTO_MERGING);
        const { head } = await gh<{ head: { sha: string } }>("GET", `/repos/${REPO}/pulls/${pr.number}`);
        const s = await waitFor(pr.number, (x) => x.merged, 7 * MIN);
        expect(s.merged, `PR #${pr.number} merged`).toBe(true);
        // The path under test: the first red CI finished after the label went on.
        const check_runs = await ciRuns(head.sha);
        expect(labelled! < check_runs[0]!.completed_at!, "label added before CI finished (else the setup raced)").toBe(true);
        expect(hasComment(s, "🔧 CI failing", `attempt 1 of ${CAP}`)).toBe(true);
        await expectLogged(
          pr.number,
          { event: "labelled_auto_merging", run: "merge-flow" },
          { event: "merge_gate_failed_soft", effect: LABELS.AUTO_REWORKING },
          { event: "ci_fix_pushed", effect: LABELS.AUTO_MERGING },
          "merged",
        );
      }),
  },
  {
    name: `CI-fix limit: fixes that don't fix it, up to the cap -> ${LABELS.MERGE_BLOCKED}`,
    timeoutMs: (4 + 3 * CAP) * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "ci never fixed", hint: "ci_never_fixed", files: { "ci-state": "fail\n" } });
        await addLabel(pr.number, LABELS.AUTO_MERGING);
        const s = await waitFor(pr.number, labelsAre(LABELS.MERGE_BLOCKED), (3 + 3 * CAP) * MIN);
        expectLabels(s, pr.number, LABELS.MERGE_BLOCKED);
        expect(s.merged).toBe(false);
        const reworks = (await labelHistory(pr.number)).filter((h) => h === `+${LABELS.AUTO_REWORKING}`);
        expect(reworks.length, "rework rounds").toBe(CAP);
        expect(hasComment(s, `after ${CAP} fix attempts`)).toBe(true);
        const rows = await expectLogged(pr.number, { event: "merge_gate_failed_hard", effect: LABELS.MERGE_BLOCKED });
        expect(rows.filter((r) => r.event === "merge_gate_failed_soft"), "a soft fail per fix").toHaveLength(CAP);
        expect(rows.filter((r) => r.event === "ci_fix_pushed"), "a CI-fix push per fix").toHaveLength(CAP);
      }),
  },
  {
    name: `merge conflict -> ${LABELS.MERGE_BLOCKED}; fixed and ${LABELS.AUTO_MERGING} re-added -> merged`,
    timeoutMs: 8 * MIN,
    run: () =>
      scoped(async (t) => {
        const path = `conflicts/${Date.now()}.txt`;
        const base = await devSha();
        // dev's side lands before the PR opens: GitHub computes mergeable at
        // open and doesn't recompute it promptly for a later push to the base.
        const pr = await trackedPr(t, {
          title: "conflict",
          hint: "merge",
          files: { [path]: "from the PR\n" },
          fromSha: base,
          beforePr: () => putFile("dev", path, "from dev\n", "e2e: the other side of a conflict"),
        });
        expect(await waitForMergeable(pr.number, false), `PR #${pr.number} mergeable`).toBe(false);

        await addLabel(pr.number, LABELS.AUTO_MERGING);
        const blocked = await waitFor(pr.number, labelsAre(LABELS.MERGE_BLOCKED), 2 * MIN);
        expectLabels(blocked, pr.number, LABELS.MERGE_BLOCKED);
        expect(hasComment(blocked, "merge conflict")).toBe(true);
        await sleep(20_000); // CI finishing mustn't merge it either
        expect((await snapshot(pr.number)).merged).toBe(false);

        // A human resolves it (same content both sides) and retries.
        await putFile(pr.branch, path, "from dev\n", "e2e: resolve the conflict");
        expect(await waitForMergeable(pr.number, true), `PR #${pr.number} mergeable after the fix`).toBe(true);
        await addLabel(pr.number, LABELS.AUTO_MERGING);
        const merged = await waitFor(pr.number, (x) => x.merged, 4 * MIN);
        expect(merged.merged, `PR #${pr.number} merged after the retry`).toBe(true);
        expect(await labelHistory(pr.number)).toContain(`-${LABELS.MERGE_BLOCKED}`);
        await expectLogged(
          pr.number,
          { event: "merge_gate_failed_hard", effect: LABELS.MERGE_BLOCKED },
          { event: "labelled_auto_merging", run: "merge-flow" },
          "merged",
        );
      }),
  },
  {
    name: `requested changes -> ${LABELS.MERGE_BLOCKED}; approved and ${LABELS.AUTO_MERGING} re-added -> merged`,
    timeoutMs: 6 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "changes requested", hint: "merge", files: { [`notes/${Date.now()}.txt`]: "draft\n" } });
        const asked = await review(pr.number, "REQUEST_CHANGES");
        expect(asked.by, "reviewed as the App's bot, not the PR's author").toMatch(/\[bot\]$/);

        await addLabel(pr.number, LABELS.AUTO_MERGING);
        const blocked = await waitFor(pr.number, labelsAre(LABELS.MERGE_BLOCKED), 2 * MIN);
        expectLabels(blocked, pr.number, LABELS.MERGE_BLOCKED);
        expect(hasComment(blocked, "changes requested"), `#${pr.number} block reason`).toBe(true);

        await review(pr.number, "APPROVE");
        await addLabel(pr.number, LABELS.AUTO_MERGING);
        const merged = await waitFor(pr.number, (x) => x.merged, 4 * MIN);
        expect(merged.merged, `PR #${pr.number} merged after approval`).toBe(true);
        await expectLogged(
          pr.number,
          { event: "merge_gate_failed_hard", effect: LABELS.MERGE_BLOCKED },
          { event: "labelled_auto_merging", run: "merge-flow" },
          "merged",
        );
      }),
  },
  {
    name: "check_suite on a commit two PRs share -> each PR's DO gets it",
    timeoutMs: 4 * MIN,
    run: () =>
      scoped(async (t) => {
        const a = await trackedPr(t, { title: "shared head", hint: "merge", files: { [`shared/${Date.now()}.txt`]: "x\n" } });
        const b = await trackedPr(t, { title: "shared head into main", hint: "merge", files: {}, branch: a.branch, base: "main" });
        await waitForChecks(a.number);
        await waitForChecks(b.number);
        // Asserted from the Worker's own answer in the audit's delivery pass.
        runLog.sharedHead = [a.number, b.number];
      }),
  },

  // --- The watchdog and LABELS.AI_STUCK (the sandbox's watchdog is real, short) --------
  {
    name: `watchdog: silent build -> ${LABELS.AI_STUCK}; late build_succeeded -> ${LABELS.PR_OPEN}`,
    timeoutMs: STUCK_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("Say nothing (late success)", "The agent reports long after the watchdog.", "silent"));
        const stuck = await expectStuck(issue, LABELS.AI_READY);
        expect(hasComment(stuck, "No progress step was ever reported")).toBe(true);
        // A run that never reported a step got one more fire before it was stuck.
        expect(hasComment(stuck, "Firing it once more"), `#${issue} retry comment`).toBe(true);
        await expectLogged(issue, { event: "watchdog_retried" }, { event: "watchdog_expired", effect: LABELS.AI_STUCK });
        await lateOutcome(issue, "issue-build-loop", { outcome: "build_succeeded", pr: issue });
        expectLabels(await waitFor(issue, labelsAre(LABELS.PR_OPEN), MIN), issue, LABELS.PR_OPEN);
      }),
  },
  {
    name: `watchdog: a heartbeat is quoted by the expiry; late build_blocked -> ${LABELS.AI_BLOCKED}`,
    timeoutMs: STUCK_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("Say little (heartbeat)", "The agent reports one step, then dies.", "heartbeat"));
        const stuck = await expectStuck(issue, LABELS.AI_READY);
        expect(hasComment(stuck, "Last reported step: `e2e-heartbeat`")).toBe(true);
        // The live-status view keeps where the dead run got to.
        expect(await statusOf(issue), `#${issue} status, stuck`).toMatchObject({
          state: LABELS.AI_STUCK,
          routine: "issue-build-loop",
          running: 0,
          last_step: "e2e-heartbeat",
        });
        await lateOutcome(issue, "issue-build-loop", { outcome: "build_blocked", reason: "late" });
        expectLabels(await waitFor(issue, labelsAre(LABELS.AI_BLOCKED), MIN), issue, LABELS.AI_BLOCKED);
        expect(await statusOf(issue), `#${issue} status, blocked`).toMatchObject({ state: LABELS.AI_BLOCKED });
      }),
  },
  {
    name: `watchdog: a completion signal cancels the watchdog (no ${LABELS.AI_STUCK})`,
    timeoutMs: STUCK_WAIT + MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("Finish quietly", "The agent signals completion but posts nothing.", "complete"));
        await addLabel(issue, LABELS.AI_READY);
        await sleep((WATCHDOG_MINUTES + 1) * MIN);
        const s = await snapshot(issue);
        expectLabels(s, issue, LABELS.AI_READY);
        expect(hasComment(s, "hasn't reported back"), "no watchdog comment").toBe(false);
        const rows = await expectLogged(issue, { event: "labelled_ai_ready", run: "issue-build-loop" });
        expect(rows.map((r) => r.event), "no watchdog_expired logged").not.toContain("watchdog_expired");
      }),
  },
  {
    name: `blocked signal: one comment naming the detail, labels unchanged; the watchdog still decides -> ${LABELS.AI_STUCK}`,
    timeoutMs: STUCK_WAIT + MIN,
    run: () =>
      scoped(async (t) => {
        // The stub sends the blocked signal twice, as a second prompt would.
        const issue = t.n(await openIssue("Wait on a permission", "The agent hits a permission prompt nobody answers.", "blocked_signal"));
        const said = (s: Snapshot) => s.comments.filter((c) => c.includes("is waiting for a permission") && c.includes(BLOCKED_DETAIL)).length;
        await addLabel(issue, LABELS.AI_READY);
        await waitFor(issue, (s) => said(s) > 0, MIN);
        await sleep(10_000); // the second signal, and anything it might wrongly do
        const s = await snapshot(issue);
        expect(said(s), `#${issue} one blocked comment for two signals`).toBe(1);
        expect(hasComment(s, BLOCKED_MISMATCH), `#${issue} the stub saw blocked_noted, then blocked_already_noted`).toBe(false);
        expectLabels(s, issue, LABELS.AI_READY);

        // No label moved, so the watchdog still decides, quoting the blocked
        // step (a run with a step goes straight to LABELS.AI_STUCK, no retry).
        const stuck = await waitFor(issue, labelsAre(LABELS.AI_STUCK), STUCK_WAIT);
        expectLabels(stuck, issue, LABELS.AI_STUCK);
        expect(hasComment(stuck, `Last reported step: \`blocked: ${BLOCKED_DETAIL}\``), `#${issue} expiry quotes the blocked step`).toBe(true);
        const rows = await expectLogged(issue, { event: "labelled_ai_ready", run: "issue-build-loop" }, { event: "watchdog_expired", effect: LABELS.AI_STUCK });
        expect(rows.map((r) => r.event), "no watchdog_retried logged").not.toContain("watchdog_retried");
      }),
  },
  {
    name: `ended signal: no outcome -> one comment, ${LABELS.AI_STUCK} at once, not after the watchdog`,
    timeoutMs: 3 * MIN + (WATCHDOG_MINUTES + 1) * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("End early", "The agent's session stops without reporting an outcome.", "ended_signal"));
        await addLabel(issue, LABELS.AI_READY);
        // Well inside the watchdog's timeout: only the signal can have done it.
        const s = await waitFor(issue, labelsAre(LABELS.AI_STUCK), (WATCHDOG_MINUTES * MIN) / 2);
        expectLabels(s, issue, LABELS.AI_STUCK);
        const ended = s.comments.filter((c) => c.includes("session ended without reporting an outcome") && c.includes(ENDED_DETAIL));
        expect(ended, `#${issue} one ended comment`).toHaveLength(1);
        const check = async (when: string) => {
          const rows = await expectLogged(issue, { event: "labelled_ai_ready", run: "issue-build-loop" }, { event: "watchdog_expired", effect: LABELS.AI_STUCK });
          const expired = rows.filter((r) => r.event === "watchdog_expired");
          expect(expired, `${when}: one expiry`).toHaveLength(1);
          expect(expired[0]!.actor, `${when}: the expiry came from the ended signal`).toBe("routine-signal");
          expect(rows.map((r) => r.event), `${when}: no watchdog_retried logged`).not.toContain("watchdog_retried");
        };
        expect(hasComment(s, "hasn't reported back"), "no watchdog comment").toBe(false);
        await check("at once");
        // The watchdog cannot have fired yet: wait past its timeout, then check it stayed disarmed.
        await sleep((WATCHDOG_MINUTES + 1) * MIN);
        const later = await snapshot(issue);
        expectLabels(later, issue, LABELS.AI_STUCK);
        expect(hasComment(later, "hasn't reported back"), "no watchdog comment after its timeout").toBe(false);
        expect(later.comments.filter((c) => c.includes("session ended without reporting an outcome")), "still one ended comment").toHaveLength(1);
        await check("after the watchdog's timeout");
      }),
  },
  {
    name: `outcome signal: a build that reports through the script and posts no comment still moves to ${LABELS.PR_OPEN}`,
    timeoutMs: 3 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("Build by script", "The build reports through post-outcome.sh's signal alone.", "success_by_script"));
        await addLabel(issue, LABELS.AI_READY);
        const built = await waitFor(issue, labelsAre(LABELS.PR_OPEN), 2 * MIN);
        expectLabels(built, issue, LABELS.PR_OPEN);
        expect(hasMarker(built, "issue-build-loop", "build_succeeded"), `#${issue} posted no outcome comment`).toBe(false);
        // Applied from the signal: build_succeeded fires nothing on the issue (review starts on the PR).
        const rows = await expectLogged(issue, { event: "build_succeeded", effect: LABELS.PR_OPEN });
        expect(
          rows.some((r) => r.event === "build_succeeded" && r.delivery_id?.startsWith("routine-signal:")),
          `#${issue}'s build_succeeded came from the outcome signal`,
        ).toBe(true);
      }),
  },
  {
    name: `outcome signal: a blocked build reported through the script alone -> ${LABELS.AI_BLOCKED}, the Worker posts the reason once`,
    timeoutMs: 4 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("Blocked by script", "The build reports build_blocked through post-outcome.sh's signal alone.", "blocked_by_script"));
        await addLabel(issue, LABELS.AI_READY);
        const s = await waitFor(issue, (x) => labelsAre(LABELS.AI_BLOCKED)(x) && x.comments.some((c) => c.includes(BLOCKED_BY_SCRIPT_REASON)), 2 * MIN);
        expectLabels(s, issue, LABELS.AI_BLOCKED);
        expect(hasMarker(s, "issue-build-loop", "build_blocked"), `#${issue}: the stub posted no outcome comment of its own`).toBe(false);
        // The Worker's comment (routine-signal.ts) is the only place the reason appears. Give a duplicate time to
        // land, then read a fresh snapshot: the one waitFor returned can't show a late second comment.
        await sleep(20_000);
        const later = await snapshot(issue);
        expect(later.comments.filter((c) => c.includes(BLOCKED_BY_SCRIPT_REASON)), `#${issue}'s comments giving the reason`).toHaveLength(1);
        await expectLogged(issue, { event: "build_blocked", effect: LABELS.AI_BLOCKED });
      }),
  },
  {
    name: "real hook: a heartbeat from the agent-outcomes hook is quoted by the expiry",
    timeoutMs: STUCK_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("Hook heartbeat", "The real hook reports a step, then the run goes quiet.", "silent"));
        await addLabel(issue, LABELS.AI_READY);
        await sleep(10_000); // the fire, and its pending watchdog
        const log = await runHook("issue-build-loop", issue, {
          tool_name: "Bash",
          tool_input: { command: "npm test", description: "e2e hook step" },
        });
        expect(log, "the hook sent its heartbeat").toContain("sent heartbeat");
        const s = await waitFor(issue, labelsAre(LABELS.AI_STUCK), STUCK_WAIT);
        expectLabels(s, issue, LABELS.AI_STUCK);
        expect(hasComment(s, "Last reported step: `Bash: e2e hook step`"), `#${issue} expiry quotes the hook's step`).toBe(true);
      }),
  },
  {
    name: "sweep: a fire that never got out -> re-fired once idle twice its timeout",
    timeoutMs: (2 * WATCHDOG_MINUTES + 4) * MIN,
    run: () =>
      scoped(async (t) => {
        // The stub refuses the fire: no watchdog, no log row, the label left
        // on. Nothing but the sweep will ever look at it again.
        const issue = t.n(await openIssue("Left behind", "Its fire never gets out; the sweep finds it.", "fail_fire"));
        runLog.sweepIssue = issue;
        (runLog.sweepIssues ??= []).push(issue);
        const key = `${REPO}#${issue}`.toLowerCase();
        await addLabel(issue, LABELS.AI_READY);
        await sleep(15_000); // the Worker's fire, and its retries, refused
        await setHint(issue, "blocked"); // what the re-fire will find (and its last activity)

        await sleep(45_000);
        expect((await sweep()).refired.map((r) => r.toLowerCase()), "too recent to re-fire").not.toContain(key);

        await sleep(2 * WATCHDOG_MINUTES * MIN - 45_000 + 30_000); // past twice the timeout since that edit
        // The deployed alarm sweep may get there first; either way the log
        // below must show exactly that re-fire.
        await sweep();
        expectLabels(await waitFor(issue, labelsAre(LABELS.AI_BLOCKED), MIN), issue, LABELS.AI_BLOCKED);
        await expectLogged(
          issue,
          { event: "reconcile_refire", run: "issue-build-loop" },
          { event: "build_blocked", effect: LABELS.AI_BLOCKED },
        );
      }),
  },
  {
    name: `watchdog: stuck build, ${LABELS.AI_READY} re-added -> retried -> ${LABELS.AI_BLOCKED}`,
    timeoutMs: STUCK_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("Say nothing (retry)", "Dies once, then blocks on the retry.", "silent"));
        await expectStuck(issue, LABELS.AI_READY);
        await setHint(issue, "blocked");
        await addLabel(issue, LABELS.AI_READY);
        expectLabels(await waitFor(issue, labelsAre(LABELS.AI_BLOCKED), MIN), issue, LABELS.AI_BLOCKED);
      }),
  },
  {
    name: "watchdog: stuck release; late release_published -> closed",
    timeoutMs: STUCK_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("release 0.9.1", "Dies mid-release, publishes late.", "silent"));
        await expectStuck(issue, LABELS.AUTO_RELEASING);
        await lateOutcome(issue, "auto-release-loop", { outcome: "release_published", version: "0.9.1" });
        expect((await waitFor(issue, (s) => s.state === "closed", MIN)).state).toBe("closed");
      }),
  },
  {
    name: `watchdog: stuck release; late release_blocked -> ${LABELS.AI_STUCK} cleared`,
    timeoutMs: STUCK_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("release 0.9.2", "Dies mid-release, blocks late.", "silent"));
        await expectStuck(issue, LABELS.AUTO_RELEASING);
        await lateOutcome(issue, "auto-release-loop", { outcome: "release_blocked", reason: "late" });
        const s = await waitFor(issue, (x) => x.labels.length === 0, MIN);
        expectLabels(s, issue);
        expect(s.state).toBe("open");
      }),
  },
  {
    name: `watchdog: stuck release, ${LABELS.AUTO_RELEASING} re-added -> retried -> published`,
    timeoutMs: STUCK_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const issue = t.n(await openIssue("release 0.9.3", "Dies once, publishes on the retry.", "silent"));
        await expectStuck(issue, LABELS.AUTO_RELEASING);
        await setHint(issue, "published");
        await addLabel(issue, LABELS.AUTO_RELEASING);
        expect((await waitFor(issue, (s) => s.state === "closed", MIN)).state).toBe("closed");
      }),
  },
  {
    name: `watchdog: stuck rework; a late push -> ${LABELS.AI_STUCK} cleared`,
    timeoutMs: STUCK_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "stuck rework late", hint: "silent", files: { [`notes/${Date.now()}.txt`]: "draft\n" } });
        await expectStuck(pr.number, LABELS.AUTO_REWORKING);
        await putFile(pr.branch, `rework/${pr.number}.txt`, "late\n", "e2e: a late rework push");
        expectLabels(await waitFor(pr.number, (x) => x.labels.length === 0, MIN), pr.number);
      }),
  },
  {
    name: `watchdog: stuck rework, ${LABELS.AUTO_REWORKING} re-added -> retried -> pushed and cleared`,
    timeoutMs: STUCK_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "stuck rework retry", hint: "silent", files: { [`notes/${Date.now()}.txt`]: "draft\n" } });
        await expectStuck(pr.number, LABELS.AUTO_REWORKING);
        await setHint(pr.number, "rework");
        await addLabel(pr.number, LABELS.AUTO_REWORKING);
        expectLabels(await waitFor(pr.number, (x) => x.labels.length === 0, MIN), pr.number);
      }),
  },
  {
    name: `watchdog: stuck merge-flow, ${LABELS.AUTO_MERGING} re-added -> retried -> merged`,
    timeoutMs: STUCK_WAIT + 3 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "stuck merge retry", hint: "silent", files: { [`notes/${Date.now()}.txt`]: "ok\n" } });
        await expectStuck(pr.number, LABELS.AUTO_MERGING);
        await setHint(pr.number, "merge");
        await addLabel(pr.number, LABELS.AUTO_MERGING);
        expect((await waitFor(pr.number, (x) => x.merged, 2 * MIN)).merged).toBe(true);
      }),
  },
  {
    name: "watchdog: stuck merge-flow; a human merges it -> closed",
    timeoutMs: STUCK_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "stuck merge manual", hint: "silent", files: { [`notes/${Date.now()}.txt`]: "ok\n" } });
        await expectStuck(pr.number, LABELS.AUTO_MERGING);
        await waitForChecks(pr.number);
        await merge(pr.number);
        const s = await waitFor(pr.number, (x) => x.state === "closed", MIN);
        expect(s.merged).toBe(true);
      }),
  },
  // --- The specialist agents (23-specialist-agents.md) ------------------------
  {
    name: "agents: switched on -> fired with no home issue made, and the watchdog just ends the run",
    timeoutMs: 6 * MIN + STUCK_WAIT,
    run: () =>
      scoped(async (t) => {
        const run = await firedAgent(t, "silent");
        const deadline = Date.now() + STUCK_WAIT;
        while (applied(await agentRows(run), "watchdog_expired").length === 0 && Date.now() < deadline) await sleep(10_000);
        const rows = await expectAgentLogged(run, "agent_scheduled", "watchdog_expired");
        expect(applied(rows, "agent_scheduled"), "one fire").toHaveLength(1);
      }),
  },
  {
    // Alone: it switches the same agent as the others. A noop, so it uses none of the agent's raises for the day.
    name: "agents: a fire with no issue number -> the agent runs, and its report ends the run",
    timeoutMs: 6 * MIN,
    alone: true,
    run: () =>
      scoped(async (t) => {
        const run = await firedAgent(t, "agent_noop");
        // Reported by signal: the stub does so only for a fire that named no issue.
        const rows = await expectAgentLogged(run, "agent_scheduled", "agent_noop");
        expect(rows.filter((r) => r.dropped_reason === null).at(-1)?.event, "the report ended the run").toBe("agent_noop");
        expect((await snapshot(run.script)).comments, "nothing about the run on GitHub").toEqual([]);
      }),
  },
  {
    // Alone: with build triage on, every issue another scenario opens would be triaged too.
    name: `agents: a proposal -> the Worker raises the issue -> ${LABELS.AI_BUILD_TRIAGING}`,
    timeoutMs: 10 * MIN,
    alone: true,
    run: () =>
      scoped(async (t) => {
        await setControl("build_triage", true);
        try {
          const run = await firedAgent(t, "agent_propose");
          const raised = t.n(await raisedBy(run));
          // The stub's build-triage holds everything for a person.
          await waitFor(raised, labelsAre(LABELS.AI_BLOCKED), 3 * MIN);
          expect(await labelHistory(raised)).toContain(`+${LABELS.AI_BUILD_TRIAGING}`);
          await expectLogged(raised, { event: "build_triage_requested", run: "build-triage" }, "build_triage_rated");
          const { title, body } = await gh<{ title: string; body: string }>("GET", `/repos/${REPO}/issues/${raised}`);
          expect(title).toBe(`e2e: proposed from #${run.script}`);
          expect(body).toContain("<!-- specialist-agent:");
        } finally {
          await setControl("build_triage", false);
        }
      }),
  },
  {
    // Alone: build triage is on for the end of it, as above. The driver posts the
    // agent's reports: they count only from a user, and the stub is the App's bot.
    name: `agents: a discussion on an agent's issue -> the agent answers -> agreed -> ${LABELS.AI_BUILD_TRIAGING}`,
    timeoutMs: 10 * MIN,
    alone: true,
    ...(discussAgent ? {} : { skip: "no agent in agents.json has the discuss hook yet (#704, part b)" }),
    run: () =>
      scoped(async (t) => {
        const id = discussAgent!;
        const rounds = (s: Snapshot) => s.comments.filter((c) => c.startsWith("<!-- issue-discuss-loop -->")).length;
        const asked = async (n: number, times: number) => {
          const count = async () => (await transitions(n)).filter((r) => r.event === "agent_discuss_requested" && r.run === "agent" && r.dropped_reason === null).length;
          const deadline = Date.now() + MIN;
          while ((await count()) < times && Date.now() < deadline) await sleep(5000);
          expect(await count(), `#${n} agent fires`).toBe(times);
        };
        // Raised the way it happens live: the agent proposes, so the Worker raises the issue and stores the agent's name
        // (since #729 the discussing agent comes from that, not from the body marker). build_triage stays off here, so
        // the raised issue is left as it is for the discussion.
        const issue = t.n(await raisedBy(await firedAgent(t, "agent_propose", id)));
        await setControl(agentControl(id), true);
        try {
          // The stub's proposal body has no hint, and its discuss() says nothing without `discuss`.
          const raised = (await gh("GET", `/repos/${REPO}/issues/${issue}`)) as { body: string | null };
          await gh("PATCH", `/repos/${REPO}/issues/${issue}`, { body: `${raised.body ?? ""}\n\n<!-- e2e: discuss -->` });
          await addLabel(issue, LABELS.AI_DISCUSSING);
          expect(rounds(await waitFor(issue, (s) => rounds(s) === 1, MIN)), "round 1").toBe(1);
          await asked(issue, 1);

          await comment(issue, outcomeComment("agent", { outcome: "agent_reply", agent: id }));
          expect(rounds(await waitFor(issue, (s) => rounds(s) === 2, MIN)), "round 2, on the agent's answer").toBe(2);
          await asked(issue, 2);

          // Only now: with it on earlier, opening the issue would have triaged it.
          await setControl("build_triage", true);
          await comment(issue, outcomeComment("agent", { outcome: "agent_plan_agreed", agent: id }));
          // The stub's build-triage holds everything for a person.
          const s = await waitFor(issue, labelsAre(LABELS.AI_BLOCKED), 3 * MIN);
          expectLabels(s, issue, LABELS.AI_BLOCKED);
          expect(rounds(s), "no round for the agreement").toBe(2);
          expect(await labelHistory(issue)).toEqual(expect.arrayContaining([`-${LABELS.AI_DISCUSSING}`, `+${LABELS.AI_BUILD_TRIAGING}`]));
          await expectLogged(
            issue,
            { event: "agent_discuss_requested", run: "agent" },
            { event: "discussion_reply", run: "issue-discuss-loop" },
            { event: "agent_discuss_requested", run: "agent" },
            "agent_plan_agreed",
            { event: "build_triage_requested", run: "build-triage" },
            "build_triage_rated",
          );
        } finally {
          await setControl("build_triage", false);
          await setControl(agentControl(id), false);
        }
      }),
  },
  {
    // Alone: the scenarios above switch the same agent on and off. What an agent finds is review-loop's skill's,
    // which the stub doesn't run: this proves the Worker names the agent that raised the PR's issue in every review fire.
    name: "agents: a PR closing an issue an agent raised -> its review fires name that agent, again after a rework",
    timeoutMs: 15 * MIN + 2 * CI_WAIT,
    alone: true,
    ...(reviewAgent ? {} : { skip: "the first agent in agents.json has no review hook" }),
    run: () =>
      scoped(async (t) => {
        const id = reviewAgent!;
        const raised = t.n(await raisedBy(await firedAgent(t, "agent_propose")));
        await setControl(agentControl(id), true);
        try {
          const pr = await trackedPr(t, { title: "review with agent", hint: "review_findings_once", closes: raised, files: { [`notes/${Date.now()}.txt`]: "draft\n" } });
          await addLabel(pr.number, LABELS.AI_REVIEWING);
          const s = await waitFor(pr.number, (x) => labelsAre(LABELS.READY_FOR_REVIEW)(x) && hasMarker(x, "review-loop", "review_passed"), 2 * CI_WAIT);
          expectLabels(s, pr.number, LABELS.READY_FOR_REVIEW);
          expect(s.comments.filter((c) => c.startsWith(agentLine(id).trim())), "both reviews were fired with the agent").toHaveLength(2);
          const effect = JSON.stringify({ agent: id }).slice(1, -1);
          await expectLogged(
            pr.number,
            { event: "review_ci_passed", run: "review-loop", effect },
            { event: "review_findings", effect: LABELS.AUTO_REWORKING, run: "rework-loop" },
            { event: "review_ci_passed", run: "review-loop", effect },
            { event: "review_passed", effect: LABELS.READY_FOR_REVIEW },
          );
        } finally {
          await setControl(agentControl(id), false);
        }
      }),
  },
  // --- The review (15-agent-splits.md) ---------------------------------------
  {
    name: `review: ${LABELS.AI_REVIEWING} on a green PR -> review-loop -> passed -> ${LABELS.READY_FOR_REVIEW}; re-added -> reviewed again`,
    timeoutMs: 2 * CI_WAIT + 4 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "review pass", hint: "review_pass", files: { [`notes/${Date.now()}.txt`]: "draft\n" } });
        await waitForChecks(pr.number, CI_WAIT);
        await addLabel(pr.number, LABELS.AI_REVIEWING);
        const passed = await waitFor(pr.number, (s) => labelsAre(LABELS.READY_FOR_REVIEW)(s) && hasMarker(s, "review-loop", "review_passed"), CI_WAIT);
        expectLabels(passed, pr.number, LABELS.READY_FOR_REVIEW);
        // The label's webhook and the check suite's can be handled in either
        // order. Label first: a labelled_ai_reviewing row, then the gate
        // fires. Check suite first: it fires, and the label's webhook is
        // already handled (#226), with no row. Either way, one review.
        const first = await expectLogged(
          pr.number,
          { event: "review_ci_passed", run: "review-loop" },
          { event: "review_passed", effect: LABELS.READY_FOR_REVIEW },
        );
        expect(first.filter((r) => r.event === "review_ci_passed"), "one review fired").toHaveLength(1);

        // A person re-running it (say after editing the PR by hand).
        await addLabel(pr.number, LABELS.AI_REVIEWING);
        const twice = (s: Snapshot) =>
          labelsAre(LABELS.READY_FOR_REVIEW)(s) && s.comments.filter((c) => c.includes('"outcome":"review_passed"')).length === 2;
        expectLabels(await waitFor(pr.number, twice, CI_WAIT), pr.number, LABELS.READY_FOR_REVIEW);
        const rows = await transitions(pr.number);
        expect(rows.filter((r) => r.event === "review_ci_passed"), "two reviews fired").toHaveLength(2);
      }),
  },
  {
    name: "review: findings -> rework-loop -> push -> CI -> reviewed again -> passed",
    timeoutMs: 2 * CI_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "review findings", hint: "review_findings_once", files: { [`notes/${Date.now()}.txt`]: "draft\n" } });
        // Labelled at once, before CI has finished: the check_suite path fires the review.
        await addLabel(pr.number, LABELS.AI_REVIEWING);
        const s = await waitFor(pr.number, (x) => labelsAre(LABELS.READY_FOR_REVIEW)(x) && hasMarker(x, "review-loop", "review_passed"), 2 * CI_WAIT);
        expectLabels(s, pr.number, LABELS.READY_FOR_REVIEW);
        expect(hasComment(s, `Review round 1 of ${CAP}`)).toBe(true);
        const commits = await gh<unknown[]>("GET", `/repos/${REPO}/pulls/${pr.number}/commits`);
        expect(commits.length, "the stub's rework push").toBe(2);
        await expectLogged(
          pr.number,
          { event: "review_ci_passed", run: "review-loop" },
          { event: "review_findings", effect: LABELS.AUTO_REWORKING, run: "rework-loop" },
          { event: "review_fix_pushed", effect: LABELS.AI_REVIEWING },
          { event: "review_ci_passed", run: "review-loop" },
          { event: "review_passed", effect: LABELS.READY_FOR_REVIEW },
        );
      }),
  },
  {
    name: `review: blocked -> ${LABELS.AI_BLOCKED}, waits; a person re-adds ${LABELS.AI_REVIEWING} -> reviewed again -> passed`,
    timeoutMs: 2 * CI_WAIT + 4 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "review block", hint: "review_block", files: { [`notes/${Date.now()}.txt`]: "draft\n" } });
        await waitForChecks(pr.number, CI_WAIT);
        await addLabel(pr.number, LABELS.AI_REVIEWING);
        const blocked = await waitFor(pr.number, labelsAre(LABELS.AI_BLOCKED), CI_WAIT);
        expectLabels(blocked, pr.number, LABELS.AI_BLOCKED);
        await expectLogged(pr.number, { event: "review_ci_passed", run: "review-loop" }, { event: "review_blocked", effect: LABELS.AI_BLOCKED });

        await setHint(pr.number, "review_pass");
        await addLabel(pr.number, LABELS.AI_REVIEWING);
        const passed = await waitFor(pr.number, (s) => labelsAre(LABELS.READY_FOR_REVIEW)(s) && hasMarker(s, "review-loop", "review_passed"), 2 * MIN);
        expectLabels(passed, pr.number, LABELS.READY_FOR_REVIEW);
      }),
  },
  {
    name: `review: CI red under ${LABELS.AI_REVIEWING} -> CI fix -> back to ${LABELS.AI_REVIEWING} -> passed`,
    timeoutMs: 2 * CI_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "review ci red", hint: "review_ci_fail", files: { "ci-state": "fail\n" } });
        await addLabel(pr.number, LABELS.AI_REVIEWING);
        const s = await waitFor(pr.number, (x) => labelsAre(LABELS.READY_FOR_REVIEW)(x) && hasMarker(x, "review-loop", "review_passed"), 2 * CI_WAIT);
        expectLabels(s, pr.number, LABELS.READY_FOR_REVIEW);
        expect(hasComment(s, "🔧 CI failing", `attempt 1 of ${CAP}`)).toBe(true);
        await expectLogged(
          pr.number,
          { event: "review_ci_failed", effect: LABELS.AUTO_REWORKING, run: "rework-loop" },
          { event: "review_fix_pushed", effect: LABELS.AI_REVIEWING },
          { event: "review_ci_passed", run: "review-loop" },
          { event: "review_passed", effect: LABELS.READY_FOR_REVIEW },
        );
      }),
  },
  {
    name: `review: findings every round -> ${LABELS.AI_STUCK} once past the cap`,
    timeoutMs: (CAP + 1) * CI_WAIT + 2 * MIN,
    run: () =>
      scoped(async (t) => {
        const pr = await trackedPr(t, { title: "review never passes", hint: "review_findings_always", files: { [`notes/${Date.now()}.txt`]: "draft\n" } });
        await addLabel(pr.number, LABELS.AI_REVIEWING);
        // A CI run per round: the first, then one after each fix.
        const s = await waitFor(pr.number, labelsAre(LABELS.AI_STUCK), (CAP + 1) * CI_WAIT);
        expectLabels(s, pr.number, LABELS.AI_STUCK);
        expect(hasComment(s, `asked for changes ${CAP} times`)).toBe(true);
        const rows = await expectLogged(pr.number, { event: "rework_cap_reached", effect: LABELS.AI_STUCK });
        expect(rows.filter((r) => r.event === "review_findings"), "a counted round per finding, up to the cap").toHaveLength(CAP);
        expect(rows.filter((r) => r.event === "review_fix_pushed"), `a push back to ${LABELS.AI_REVIEWING} per round`).toHaveLength(CAP);
      }),
  },
];
