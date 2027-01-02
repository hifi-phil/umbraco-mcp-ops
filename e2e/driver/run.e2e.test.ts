// Runs the scenarios against the sandbox, stub mode, several at a time (each
// uses its own issues and PRs), then audits every answer the orchestrator
// gave during the run. Needs the deployed Worker + stub (worker/terraform
// with e2e_repo set) and your `gh` login. E2E_ONLY=<text>[,<text>…] runs
// just the scenarios whose name contains one of them.

import { describe, expect, it } from "vitest";
import { deliveriesSince, deliveryDetail, listedForOtherRepo, RATE_LIMIT_CAP_MS, redeliver, REPO, repoId, sleep, transitions, workerHook, timedOutAtGitHub, type DeliveryDetail } from "./github";
import { inScenario, progress } from "./progress";
import { runItems, runLog, scenarios, type Scenario } from "./scenarios";

const only = process.env.E2E_ONLY?.toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
const runStart = new Date(Date.now() - 5_000).toISOString().replace(/\.\d+Z$/, "Z");

/**
 * Each scenario gets one retry: real GitHub has slow moments (05-10-2026:
 * Actions took 2 min on one PR, so the sandbox's 2-minute watchdog expired
 * as CI went green). A retry can't hide a real fault: every attempt's
 * issues and PRs stay in the audit (runItems), and a retry is announced.
 */
const RETRIES = 1;

const suite = (those: Scenario[]) => () => {
  for (const s of those) {
    const run = !s.skip && (!only || only.some((o) => s.name.toLowerCase().includes(o))) ? it : it.skip;
    let attempt = 0;
    run(
      s.skip ? `${s.name} (skipped: ${s.skip})` : s.name,
      () =>
        inScenario(s.name, async () => {
          // Each attempt keeps its own number. A timed-out attempt isn't
          // cancelled (its promise runs on), so once a newer one has started
          // it says nothing more, rather than logging under the retry's number.
          const mine = ++attempt;
          const current = () => mine === attempt;
          const start = Date.now();
          progress(mine === 1 ? "start" : `RETRY ${mine}/${RETRIES + 1}`);
          try {
            await s.run();
            if (current()) progress(`PASSED in ${Math.round((Date.now() - start) / 1000)}s${mine > 1 ? ` (on attempt ${mine})` : ""}`);
          } catch (e) {
            if (current()) progress(`FAILED after ${Math.round((Date.now() - start) / 1000)}s: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
            throw e;
          }
        }),
      { timeout: s.timeoutMs, retry: RETRIES },
    );
  }
};

describe.concurrent("scenarios", suite(scenarios.filter((s) => !s.alone)));
describe.sequential("scenarios run alone, after the others", suite(scenarios.filter((s) => s.alone)));

/** Runs `fn` over `items`, `n` at a time. */
async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

describe("audit: every answer the orchestrator gave during the run", () => {
  it(
    "no delivery errored, the table had a rule for everything, a shared-head check_suite fanned out, and a redelivery is deduped",
    async () => {
      await sleep(15_000); // the last scenarios' echoes
      const hook = await workerHook();
      const sandboxId = await repoId();
      // The App's hook delivers for every repo it's installed on: keep the
      // sandbox's. And only what's about this run: a delivery only about
      // items it didn't create (another run's leftovers being closed just
      // before this one, say) isn't its to judge. One about no item at all
      // (a check_suite with no PR) still is.
      const ours = (d: DeliveryDetail) => d.numbers.length === 0 || d.numbers.some((n) => runItems.has(n));
      // GitHub's delivery list lags the Worker's own log by a few minutes, so
      // a row's delivery id can be missing from it for a while. Read both
      // until every logged id has appeared (or the wait is up), then assert:
      // an id still missing after that is a real gap and fails as before.
      const original = (id: string) => id.replace(/:#\d+$/, "");
      // A routine's explicit outcome signal (post-outcome.sh) is logged under a
      // routine-signal: id, not a GitHub delivery: it has no delivery to find.
      // Nor has an agent's daily fire (agent:<id>:<date>), the Scheduler's own.
      // Nor has an issue the Worker raised for an agent (agent-raised:#<n>), handed to its triage.
      const notDelivered = (id: string) => ["routine-signal:", "agent:", "agent-raised:"].some((p) => id.startsWith(p));
      // A delivery's detail never changes once it exists: fetch each once.
      const known = new Map<string, DeliveryDetail & { id: string }>();
      const read = async () => {
        const deliveries = await deliveriesSince(hook, runStart);
        progress(`audit: checking the orchestrator's answers to ${deliveries.length} deliveries`);
        // Skip what the list shows is another repo's (most of the App's traffic): its detail is never read.
        const fresh = deliveries.filter((d) => !known.has(d.id) && !listedForOtherRepo(d, sandboxId));
        for (const d of await pool(fresh, 6, async (d) => ({ id: d.id, ...(await deliveryDetail(hook, d.id)) }))) known.set(d.id, d);
        const details = deliveries.filter((d) => known.has(d.id)).map((d) => known.get(d.id)!).filter((d) => d.repo.toLowerCase() === REPO.toLowerCase() && ours(d));
        // The redelivery issue is always read: its label delivery is needed below even if
        // none of its deliveries has reached GitHub's list yet (so the wait covers it).
        const extra = runLog.redeliverIssue !== undefined ? [runLog.redeliverIssue] : [];
        const numbers = [...new Set([...details.flatMap((d) => d.numbers), ...extra])].filter((n) => runItems.has(n));
        progress(`audit: reading the D1 log for ${numbers.length} issues and PRs`);
        const logs = new Map(await pool(numbers, 6, async (n) => [n, await transitions(n)] as const));
        const guids = new Set(details.map((d) => d.guid));
        const missing = [...logs.values()].flat().filter((r) => r.delivery_id !== null && !notDelivered(r.delivery_id) && !guids.has(original(r.delivery_id)));
        return { details, logs, missing: missing.length };
      };
      const waitUntil = Date.now() + 120_000;
      let seen = await read();
      while (seen.missing > 0 && Date.now() < waitUntil) {
        progress(`audit: ${seen.missing} logged delivery id(s) not in GitHub's list yet, waiting`);
        await sleep(10_000);
        seen = await read();
      }
      const { details, logs } = seen;
      const line = (d: DeliveryDetail) => `${d.event}.${d.action} #${d.numbers.join(",")} -> ${d.statusCode} ${d.response}`;

      // The sweep scenario's refused fire is scripted; any other failure isn't.
      const sweeps = new Set(runLog.sweepIssues ?? []);
      const scripted = (d: DeliveryDetail) => d.numbers.some((n) => sweeps.has(n)) && d.response.includes("scripted fire failure");
      // A delivery GitHub gave up on (its 10 s ran out) has no HTTP answer, so
      // it is looked for among all deliveries, not just the failed ones. It is
      // told apart from one the Worker answered with an error: the first is
      // GitHub's clock (or the Worker's answer deadline being too close to it),
      // the second a Worker bug.
      const timedOut = details.filter((d) => timedOutAtGitHub(d) && !scripted(d));
      const workerErrors = details.filter(
        (d) => (d.statusCode >= 400 || d.response.includes('"outcome":"error"')) && !scripted(d) && !timedOutAtGitHub(d),
      );
      // One assertion, so a run with both reports both.
      expect(
        {
          timedOut: timedOut.map((d) => `${line(d)} [${d.status}, ${d.duration}s]`),
          workerErrors: workerErrors.map(line),
        },
        "deliveries GitHub timed out on (no answer within its 10 s) / answered by the Worker with an error",
      ).toEqual({ timedOut: [], workerErrors: [] });
      // Answered 202 (the Worker's answer deadline, under GitHub's 10 s):
      // not a failure, the work finished in the background, but worth seeing.
      const late = details.filter((d) => d.statusCode === 202);
      if (late.length > 0) progress(`audit: ${late.length} delivery(s) answered late (202): ${late.map(line).join("; ")}`);
      const noRule = details.filter((d) => d.response.includes('"outcome":"dropped_no_rule"'));
      expect(noRule.map(line), "events the table had no rule for").toEqual([]);

      // The D1 log agrees, delivery by delivery: every issue/PR in the run
      // logged only enforced, applied rows (the sandbox Worker enforces, and
      // nothing was dropped); every delivery the Worker applied has exactly
      // one row, carrying its delivery id and event (bar four cases, two rows
      // ending in the event it answered: build_triage_rated, then the step taken on it; agent_plan_agreed, then the
      // triage it asks for; LABELS.AI_REVIEWING added applies its
      // label rule, then the CI gate's; and release_approved, then the
      // Worker's own merge, release_merged); and the only rows no delivery caused are
      // the watchdog's own expiries.
      // Bar one: the sweep scenario's scripted refusal, which the Worker logs
      // as "fire refused: …" (#319) and must, so a refused fire isn't silent.
      const scriptedRow = (n: number, r: { dropped_reason: string | null }) =>
        sweeps.has(n) && (r.dropped_reason ?? "").startsWith("fire refused:") && (r.dropped_reason ?? "").includes("scripted fire failure");
      // And the review gate's skip (#421): a CI result that lands while a
      // review-loop fire is still out logs a log-only row and fires nothing.
      // Whether a run sees one depends on timing.
      const gateSkip = (r: { event: string; mode: string; dropped_reason: string | null }) =>
        r.event === "review_gate_skipped" && r.mode === "enforce" && r.dropped_reason === "a review-loop fire is already pending";
      const badRows = [...logs].flatMap(([n, rows]) =>
        rows
          .filter((r) => (r.mode !== "enforce" || r.dropped_reason !== null) && !scriptedRow(n, r) && !gateSkip(r))
          .map((r) => `#${n} ${r.event}: ${r.mode} ${r.dropped_reason ?? ""}`),
      );
      expect(badRows, "log rows not enforced-and-applied").toEqual([]);
      if (runLog.sweepIssue !== undefined && logs.has(runLog.sweepIssue)) {
        const refused = logs.get(runLog.sweepIssue)!.filter((r) => scriptedRow(runLog.sweepIssue!, r));
        expect(refused.length, `#${runLog.sweepIssue}'s refused fire is in the log`).toBeGreaterThan(0);
      }
      const unmatched = details
        .filter((d) => d.response.includes('"outcome":"applied"') && d.numbers.length === 1)
        .filter((d) => {
          const event = d.response.match(/"event":"([a-z_]+)"/)?.[1];
          const rows = logs.get(d.numbers[0]!)?.filter((r) => r.delivery_id === d.guid) ?? [];
          const labelThenGate = rows.length === 2 && rows[0]!.event === "labelled_ai_reviewing" && event !== "labelled_ai_reviewing";
          const approvedThenMerged = rows.length === 2 && rows[0]!.event === "release_approved" && event === "release_merged";
          const ratedThenStep = rows.length === 2 && rows[0]!.event === "build_triage_rated" && event !== "build_triage_rated";
          const agreedThenTriage = rows.length === 2 && rows[0]!.event === "agent_plan_agreed" && event === "build_triage_requested";
          if (labelThenGate || approvedThenMerged || ratedThenStep || agreedThenTriage) return rows[1]!.event !== event;
          return rows.length !== 1 || rows[0]!.event !== event;
        });
      expect(unmatched.map(line), "applied deliveries without exactly one matching row").toEqual([]);
      // Nothing but the manual-override scenario's own edit may log one: the
      // Worker's label changes (its App bot), the stub's actions and the
      // driver's trigger labels must never be mistaken for a person's edit.
      const overrides = [...logs].flatMap(([n, rows]) =>
        rows.filter((r) => r.event === "manual_override" && n !== runLog.manualOverrideIssue).map((r) => `#${n} ${r.to_effect}`),
      );
      expect(overrides, "manual_override rows outside the override scenario").toEqual([]);
      // And only the sweep scenario's issue was left behind: the sweep
      // re-firing anything else would mean it misread a live run.
      const refires = [...logs].flatMap(([n, rows]) =>
        rows.filter((r) => r.event === "reconcile_refire" && !sweeps.has(n)).map((r) => `#${n} ${r.from_state} ${r.run}`),
      );
      expect(refires, "reconcile_refire rows outside the sweep scenario").toEqual([]);
      const guids = new Set(details.map((d) => d.guid));
      // A hand-off between items (a merged PR to the issue it closes, a
      // release to the issues it ships) logs under the original delivery's
      // id plus ":#<item>" (see `original`).
      // The rows no delivery causes, and who may write each: the watchdog's
      // expiry and retry, the sweep's re-fire and its review-gate skip, and a
      // routine's "ended" signal, which is the expiry at once (actor
      // routine-signal). A "blocked" signal logs no row: it only comments, and
      // that comment's webhook is a delivery.
      const undelivered: Record<string, string[]> = {
        watchdog_expired: ["watchdog", "routine-signal"],
        watchdog_retried: ["watchdog"],
        reconcile_refire: ["sweep"],
        review_gate_skipped: ["sweep"],
      };
      const orphans = [...logs].flatMap(([n, rows]) =>
        rows
          .filter((r) =>
            r.delivery_id === null
              ? !(undelivered[r.event] ?? []).includes(r.actor ?? "")
              : !notDelivered(r.delivery_id) && !guids.has(original(r.delivery_id)),
          )
          .map((r) => `#${n} ${r.event} delivery=${r.delivery_id} actor=${r.actor}`),
      );
      expect(orphans, "log rows no delivery in the run explains").toEqual([]);

      if (runLog.sharedHead) {
        const [a, b] = runLog.sharedHead;
        // A late answer (202) says only "accepted", and neither PR here carries
        // a routing label, so the Worker logs no row to confirm it by. It is
        // accepted as "accepted, not verified" (a 5xx is still a failure above).
        const fanned = details.find(
          (d) =>
            d.event === "check_suite" &&
            d.numbers.includes(a!) &&
            d.numbers.includes(b!) &&
            (d.response.includes('"routed"') || d.statusCode === 202),
        );
        expect(fanned && line(fanned), `a check_suite routed to both #${a} and #${b}`).toBeTruthy();
      }

      if (runLog.redeliverIssue) {
        // An applied delivery answered late (202) says only "accepted", so
        // know it by the row the Worker logged under its id instead.
        const logged = new Set((logs.get(runLog.redeliverIssue) ?? []).map((r) => r.delivery_id));
        const original = details.find(
          (d) =>
            d.event === "issues" &&
            d.action === "labeled" &&
            d.numbers.includes(runLog.redeliverIssue!) &&
            (d.response.includes('"applied"') || (d.statusCode === 202 && logged.has(d.guid))),
        );
        expect(original, `#${runLog.redeliverIssue}'s applied label delivery`).toBeTruthy();
        // GitHub's delivery list lags by minutes (#358): look from just before
        // the redelivery was sent, for up to 2 minutes.
        const sentAt = new Date(Date.now() - 5_000).toISOString().replace(/\.\d+Z$/, "Z");
        await redeliver(hook, original!.id);
        let answer: string | undefined;
        for (let i = 0; i < 24 && !answer; i++) {
          await sleep(5000);
          const recent = await deliveriesSince(hook, sentAt);
          const again = recent.find((d) => d.redelivery && d.event === "issues" && d.guid === original!.guid);
          if (again) answer = (await deliveryDetail(hook, again.id)).response;
        }
        expect(answer, "the redelivery's answer").toBe('{"outcome":"deduped"}');
      }
    },
    8 * 60_000 + RATE_LIMIT_CAP_MS, // a rate limit waited out (github.ts) is on top of the audit's own time
  );
});
