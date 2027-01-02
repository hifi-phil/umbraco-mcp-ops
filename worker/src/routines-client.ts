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
 * also names the head a person approved (`sha=`, #594): it merges only that. An agent's fire names the agent (`agent=<id>`, after the route).
 * An event-triggered agent fire also names the merged PR (`pr=<n>`, after the number).
 * With no issue number (null) it is an agent's raise run, and says so; the words after the repo keep a script from reading
 * the sentence's full stop into its name.
 * A review-loop fire names the specialist agent that also reviews the PR the same way (`agent=<id>`, #705). */
export function dispatchText(route: string, owner: string, repo: string, issueNumber: number | null, logToken?: string, sha?: string, agent?: string, trigger?: { pr: number }): string {
  const result = `route=${route}${agent ? ` agent=${agent}` : ""} repo=${owner}/${repo}${issueNumber === null ? "" : ` number=${issueNumber}`}${sha ? ` sha=${sha}` : ""}${trigger ? ` pr=${trigger.pr}` : ""}${issueNumber === null ? " (no issue number: raise mode)" : ""}`;
  const log = logToken
    ? ` Record decisions and what was verified with the work-log skill: log_token=${logToken} (never post it anywhere).`
    : "";
  return (
    `loop-dispatch (cloud worker). A GitHub loop event was routed at the edge: ${result}. ` +
    `Run the loop-dispatch skill and dispatch this already-resolved route to its loop${issueNumber === null ? "" : " for that number"}, ` +
    `following loop-dispatch's guardrails (do all GitHub work via the GitHub MCP / github-ops).` +
    (issueNumber === null ? "" : ` Re-check the entity still qualifies before acting; quiet no-op if not.`) +
    log
  );
}

/** The Claude Code session a fire started. Both fields are '' when the API's
 * answer didn't carry them. */
export type RoutineSession = { sessionId: string; sessionUrl: string };

const NO_SESSION: RoutineSession = { sessionId: "", sessionUrl: "" };

/** The session in a successful fire's body ({"type":"routine_fire",
 * "claude_code_session_id":…, "claude_code_session_url":…}). Never throws: each
 * fire starts a new session and the API has no idempotency key, so a body that
 * is empty, isn't JSON or lacks the fields must not reach the retry loop, which
 * would fire a second run. Such a fire is a success with no session. */
async function sessionOf(res: Response): Promise<RoutineSession> {
  try {
    const body: unknown = JSON.parse(await res.text());
    if (typeof body !== "object" || body === null) return NO_SESSION;
    const { claude_code_session_id: id, claude_code_session_url: url } = body as Record<string, unknown>;
    return { sessionId: typeof id === "string" ? id : "", sessionUrl: typeof url === "string" ? url : "" };
  } catch {
    return NO_SESSION;
  }
}

export async function fireRoutine(
  env: RoutinesEnv,
  owner: string,
  repo: string,
  issueNumber: number | null,
  route: string,
  logToken?: string,
  sha?: string,
  agent?: string,
  trigger?: { pr: number },
): Promise<RoutineSession> {
  const target = routineTargetFor(env, owner, repo);
  const body = JSON.stringify({ text: dispatchText(route, owner, repo, issueNumber, logToken, sha, agent, trigger) });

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
      if (res.ok) return await sessionOf(res);
      const text = await res.text();
      lastError = `${res.status} ${text}`;
      if (res.status === 429) {
        const wait = (retryAfterMs(text) ?? DEFAULT_RATE_LIMIT_WAIT_MS) + RATE_LIMIT_SLACK_MS;
        throw new FireRateLimited(`Routine fire rate-limited for ${owner}/${repo} (route=${route}): ${lastError}`, Date.now() + wait);
      }
      if (res.status < 500) break; // a 4xx won't fix itself
    } catch (e) {
      if (e instanceof FireRateLimited) throw e; // not a network error: don't retry it here
      lastError = e instanceof Error ? e.message : String(e);
    }
    if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * attempt));
  }
  throw new Error(`Routine fire failed for ${owner}/${repo} (route=${route}): ${lastError}`);
}
