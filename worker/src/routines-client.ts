// Fires a repo's loop-dispatch routine exactly the way
// .github/workflows/loop-dispatch.yml does today: POST to that routine's
// Fire URL (Routines UI → Call via API) with its own token, the routines
// beta headers, and the same `route=… repo=… number=…` text. The
// loop-dispatch skill then dispatches to the named loop, so a fire from
// here is indistinguishable from one from the workflow.
//
// One routine per repo, so the config is a map: REPO_ROUTINES_JSON is a
// secret holding {"owner/repo": {"fireUrl": "...", "token": "..."}}. Keys
// match case-insensitively (GitHub names do).

import { FireRateLimited } from "./coordinate/types";

export type RoutineTarget = { fireUrl: string; token: string };

export type RoutinesEnv = {
  REPO_ROUTINES_JSON: string;
};

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;

// When the API asks for no wait we can read, wait this long: the limit seen
// so far lifted after about half an hour.
const DEFAULT_RATE_LIMIT_WAIT_MS = 30 * 60_000;
// A little past the time it gives, so the retry doesn't land a moment early.
const RATE_LIMIT_SLACK_MS = 60_000;

/** "Try again in 30m21s" (or "45s", "2h3m") -> milliseconds; null if absent. */
export function retryAfterMs(text: string): number | null {
  const m = /try again in\s+((?:\d+h)?(?:\d+m)?(?:\d+s)?)/i.exec(text);
  if (!m || !m[1]) return null;
  const spec = m[1];
  const part = (unit: string) => Number(new RegExp(`(\\d+)${unit}`).exec(spec)?.[1] ?? 0);
  const ms = (part("h") * 3600 + part("m") * 60 + part("s")) * 1000;
  return ms > 0 ? ms : null;
}

export function routineTargetFor(env: RoutinesEnv, owner: string, repo: string): RoutineTarget {
  let map: Record<string, Partial<RoutineTarget>>;
  try {
    map = JSON.parse(env.REPO_ROUTINES_JSON);
  } catch {
    throw new Error("REPO_ROUTINES_JSON is not valid JSON");
  }
  const want = `${owner}/${repo}`.toLowerCase();
  const entry = Object.entries(map).find(([key]) => key.toLowerCase() === want)?.[1];
  if (!entry?.fireUrl || !entry.token) {
    // A config error, not a quiet skip: in enforce mode an unfired routine
    // is exactly the stall this system exists to prevent.
    throw new Error(`No loop-dispatch routine (fireUrl + token) configured for "${owner}/${repo}" in REPO_ROUTINES_JSON`);
  }
  return { fireUrl: entry.fireUrl, token: entry.token };
}

/** The workflow's text, word for word, with route-event.sh's result line,
 * and the run's log_token when there is one (work-log.ts). A merge-flow fire
 * also names the head a person approved (`sha=`, #594): it merges only that. */
export function dispatchText(route: string, owner: string, repo: string, issueNumber: number, logToken?: string, sha?: string): string {
  const result = `route=${route} repo=${owner}/${repo} number=${issueNumber}${sha ? ` sha=${sha}` : ""}`;
  const log = logToken
    ? ` Record decisions and what was verified with the work-log skill: log_token=${logToken} (never post it anywhere).`
    : "";
  return (
    `loop-dispatch (cloud worker). A GitHub loop event was routed at the edge: ${result}. ` +
    `Run the loop-dispatch skill and dispatch this already-resolved route to its loop for that number, ` +
    `following loop-dispatch's guardrails (do all GitHub work via the GitHub MCP / github-ops). ` +
    `Re-check the entity still qualifies before acting; quiet no-op if not.` +
    log
  );
}

export async function fireRoutine(
  env: RoutinesEnv,
  owner: string,
  repo: string,
  issueNumber: number,
  route: string,
  logToken?: string,
  sha?: string,
): Promise<void> {
  await postFire(env, owner, repo, `route=${route}`, dispatchText(route, owner, repo, issueNumber, logToken, sha));
}

/**
 * The daily merge summary's fire (scheduler.ts): `scheduled=merge-summary`, the window and
 * the PRs triage sent to merge-flow in it. No `route= repo= number=` line, so the run's
 * outcome and early-end hooks, which key on one, leave it alone: it reports to Slack only.
 */
export function summaryText(since: string, prs: readonly string[]): string {
  return (
    `loop-dispatch (cloud worker, scheduled): scheduled=merge-summary since=${since} prs=${prs.join(",")}. ` +
    `Run the loop-dispatch skill and dispatch this to merge-summary. Read GitHub only; post the summary to Slack.`
  );
}

export async function fireSummary(env: RoutinesEnv, owner: string, repo: string, since: string, prs: readonly string[]): Promise<void> {
  await postFire(env, owner, repo, "scheduled=merge-summary", summaryText(since, prs));
}

async function postFire(env: RoutinesEnv, owner: string, repo: string, what: string, text: string): Promise<void> {
  const target = routineTargetFor(env, owner, repo);
  const body = JSON.stringify({ text });

  // Same retry policy as the workflow's curl (--retry 3 on any 5xx or
  // network error). A retried fire is safe: loop-dispatch re-checks the
  // entity still qualifies and no-ops if the first fire already handled it.
  let lastError = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(target.fireUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${target.token}`,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "experimental-cc-routine-2026-04-01",
          "Content-Type": "application/json",
        },
        body,
      });
      if (res.ok) return;
      const text = await res.text();
      lastError = `${res.status} ${text}`;
      if (res.status === 429) {
        const wait = (retryAfterMs(text) ?? DEFAULT_RATE_LIMIT_WAIT_MS) + RATE_LIMIT_SLACK_MS;
        throw new FireRateLimited(`Routine fire rate-limited for ${owner}/${repo} (${what}): ${lastError}`, Date.now() + wait);
      }
      if (res.status < 500) break; // a 4xx won't fix itself
    } catch (e) {
      if (e instanceof FireRateLimited) throw e; // not a network error: don't retry it here
      lastError = e instanceof Error ? e.message : String(e);
    }
    if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * attempt));
  }
  throw new Error(`Routine fire failed for ${owner}/${repo} (${what}): ${lastError}`);
}
