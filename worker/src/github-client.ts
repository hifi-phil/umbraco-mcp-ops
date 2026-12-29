// Thin wrapper over the GitHub REST API for the operations coordinate/types.ts's
// Deps interface needs. Retries are deliberately minimal: gh() repeats a GET
// once on a 502/503/504 (and a 403 once on a fresh token); anything beyond
// that is the DO's job (via the watchdog alarm noticing a stuck attempt), not
// this client's; keeping this dumb makes it easy to reason about and easy
// to fully replace with github-ops's actual dual-path mechanism later.

import type { IssueComment } from "./coordinate/types";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { appConfigured, forgetInstallationToken, installationToken, type GitHubAppEnv } from "./github-app";

export type GitHubEnv = GitHubAppEnv & {
  // A personal token, for local runs and tests without the GitHub App only.
  // A deployed Worker always has the App (GITHUB_APP_ID +
  // GITHUB_APP_PRIVATE_KEY; tofu sets no personal token), so every call goes
  // as the App's bot on an installation token (github-app.ts).
  GITHUB_APP_TOKEN?: string;
  // Overridable for local smoke-testing against a stub server instead of
  // the real API — see worker/README.md. Defaults to the real API in
  // every environment that doesn't set it, including production.
  GITHUB_API_BASE_URL?: string;
};

/** The token for a call on `path` (every call here is under /repos/{owner}/{repo}). */
async function tokenFor(env: GitHubEnv, path: string): Promise<string> {
  if (!appConfigured(env)) {
    if (env.GITHUB_APP_TOKEN) return env.GITHUB_APP_TOKEN;
    throw new Error("no GitHub access: set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY (or, locally, GITHUB_APP_TOKEN)");
  }
  const m = path.match(/^\/repos\/([^/]+)\/([^/]+)\//);
  if (!m) throw new Error(`no repo in GitHub path ${path}`);
  return installationToken(env, m[1] ?? "", m[2] ?? "");
}

/** Whether the Worker can call GitHub at all: the App, or (locally) a token. */
export function githubConfigured(env: GitHubEnv): boolean {
  return appConfigured(env) || !!env.GITHUB_APP_TOKEN;
}

const GET_RETRY_STATUSES = new Set([502, 503, 504]);
const GET_RETRY_DELAY_MS = 1000;

/**
 * A 403 on the App's token is retried once on a fresh one (see
 * forgetInstallationToken): a cached token can predate a permission the App
 * has since been granted. A second 403 is a real refusal, and throws.
 *
 * A 404 throws like any other failure. GitHub also answers 404 for a repo
 * the token can't see, so treating it as "nothing there" turned a missing
 * token grant into empty labels and silently skipped writes (found by the
 * first e2e run). Only removeLabel opts out, since there a 404 really does
 * mean the label was already gone.
 */
async function gh(
  env: GitHubEnv,
  method: string,
  path: string,
  body?: unknown,
  { allow404 = false, allow410 = false }: { allow404?: boolean; allow410?: boolean } = {},
): Promise<Response> {
  const base = env.GITHUB_API_BASE_URL ?? "https://api.github.com";
  const call = async () =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await tokenFor(env, path)}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "agent-orchestration-worker",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  let res = await call();
  // GitHub has brief outages (a 503 on a GET failed 2.3.6's e2e audit). A read
  // is safe to repeat, so a GET gets one more try after a short pause; a write
  // isn't retried on a 5xx, since GitHub may have applied it (a 403 refusal is
  // retried below, for any method: nothing was applied). One pause stays well
  // inside the Worker's answer deadline (index.ts).
  if (method === "GET" && GET_RETRY_STATUSES.has(res.status)) {
    await res.body?.cancel().catch(() => {}); // a body broken mid-outage mustn't stop the retry
    await new Promise((r) => setTimeout(r, GET_RETRY_DELAY_MS));
    res = await call();
  }
  const repo = path.match(/^\/repos\/([^/]+)\/([^/]+)\//);
  if (res.status === 403 && appConfigured(env) && repo) {
    forgetInstallationToken(repo[1] ?? "", repo[2] ?? "");
    res = await call();
  }
  if (!res.ok && !(allow404 && res.status === 404) && !(allow410 && res.status === 410)) {
    throw new Error(`GitHub API ${method} ${path} failed: ${res.status} ${await res.text()}`);
  }
  return res;
}

export async function getLabels(
  env: GitHubEnv,
  owner: string,
  repo: string,
  issueNumber: number,
): Promise<string[]> {
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/issues/${issueNumber}/labels`);
  const labels = (await res.json()) as Array<{ name: string }>;
  return labels.map((l) => l.name);
}

/**
 * When `label` was last added to the issue or PR: the newest `labeled` event
 * for it in the issue events API, as an ISO time; null if there is none. Reads
 * at most 1,000 events (10 pages of 100, oldest first): past that an older
 * `labeled` event may be the newest one seen, and a full last page is logged.
 * A failed read throws.
 */
export async function getLabelAddedAt(
  env: GitHubEnv,
  owner: string,
  repo: string,
  issueNumber: number,
  label: string,
): Promise<string | null> {
  let newest: string | null = null;
  for (let page = 1; page <= 10; page++) {
    const res = await gh(env, "GET", `/repos/${owner}/${repo}/issues/${issueNumber}/events?per_page=100&page=${page}`);
    const events = (await res.json()) as Array<{ event?: string; created_at?: string; label?: { name?: string } }>;
    for (const e of events) {
      if (e.event === "labeled" && e.label?.name === label && e.created_at && (newest === null || e.created_at > newest)) newest = e.created_at;
    }
    if (events.length < 100) break;
    if (page === 10) console.error(`reading when ${label} was added on ${owner}/${repo}#${issueNumber}: all 1,000 events read, a later one may be missing`);
  }
  return newest;
}

/** An issue or PR (GitHub's issues API covers both), or null if it's gone. */
export async function getIssue(env: GitHubEnv, owner: string, repo: string, issueNumber: number): Promise<Record<string, unknown> | null> {
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/issues/${issueNumber}`, undefined, { allow404: true, allow410: true });
  if (res.status === 404 || res.status === 410) return null; // 410: deleted
  return (await res.json()) as Record<string, unknown>;
}

/** Creates an issue, with its labels already on it; its number. Not safe to
 * repeat after a failure: GitHub may have made it (findRaisedIssue looks). */
export async function createIssue(
  env: GitHubEnv,
  owner: string,
  repo: string,
  issue: { title: string; body: string; labels?: string[] },
): Promise<number> {
  const res = await gh(env, "POST", `/repos/${owner}/${repo}/issues`, issue);
  return ((await res.json()) as { number: number }).number;
}

/** The newest open issue with exactly this title and `marker` in its body,
 * among the 100 last opened; null if there is none. `author` (the App's bot)
 * must have opened it: anyone can copy a title and a marker. A home issue
 * (LABELS.AI_AGENT) carries the same marker and never counts. */
export async function findRaisedIssue(
  env: GitHubEnv,
  owner: string,
  repo: string,
  want: { title: string; marker: string; author: string | null },
): Promise<number | null> {
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/issues?state=open&sort=created&direction=desc&per_page=100`);
  const issues = (await res.json()) as (ListedIssue & { user?: { login?: string } | null })[];
  const found = issues.find(
    (i) =>
      !i.pull_request &&
      i.title === want.title &&
      i.body?.includes(want.marker) &&
      !i.labels.some((l) => l.name === LABELS.AI_AGENT) &&
      (want.author === null || i.user?.login === want.author),
  );
  return found?.number ?? null;
}

export async function addLabel(
  env: GitHubEnv,
  owner: string,
  repo: string,
  issueNumber: number,
  label: string,
): Promise<void> {
  await gh(env, "POST", `/repos/${owner}/${repo}/issues/${issueNumber}/labels`, { labels: [label] });
}

export async function removeLabel(
  env: GitHubEnv,
  owner: string,
  repo: string,
  issueNumber: number,
  label: string,
): Promise<void> {
  // A 404 here means the label was already gone (e.g. a human beat us to it).
  await gh(
    env,
    "DELETE",
    `/repos/${owner}/${repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
    undefined,
    { allow404: true },
  );
}

export async function closeIssue(
  env: GitHubEnv,
  owner: string,
  repo: string,
  issueNumber: number,
): Promise<void> {
  await gh(env, "PATCH", `/repos/${owner}/${repo}/issues/${issueNumber}`, { state: "closed" });
}

export async function commentOnIssue(
  env: GitHubEnv,
  owner: string,
  repo: string,
  issueNumber: number,
  body: string,
): Promise<void> {
  await gh(env, "POST", `/repos/${owner}/${repo}/issues/${issueNumber}/comments`, { body });
}

/** The comments updated on an issue or PR since `sinceIso` (GitHub's `since`
 * filters on last update, so callers filter on `createdAt` themselves), oldest
 * first, one page of 100. */
export async function commentsSince(
  env: GitHubEnv,
  owner: string,
  repo: string,
  issueNumber: number,
  sinceIso: string,
): Promise<IssueComment[]> {
  type Raw = { body?: string | null; created_at: string; author_association?: string; user?: { login?: string; type?: string } | null };
  const comments: Raw[] = [];
  // Every page: the newest comments are on the last. At most 1,000, as getLabelAddedAt.
  for (let page = 1; page <= 10; page++) {
    const res = await gh(env, "GET", `/repos/${owner}/${repo}/issues/${issueNumber}/comments?since=${encodeURIComponent(sinceIso)}&per_page=100&page=${page}`);
    const batch = (await res.json()) as Raw[];
    comments.push(...batch);
    if (batch.length < 100) break;
    if (page === 10) console.error(`reading the comments on ${owner}/${repo}#${issueNumber}: all 1,000 read, later ones may be missing`);
  }
  return comments.map((c) => ({
    body: c.body ?? "",
    createdAt: c.created_at,
    login: c.user?.login ?? "",
    authorAssociation: c.author_association ?? "NONE",
    userType: c.user?.type === "Bot" ? "Bot" : "User",
  }));
}

// --- The three real facts merge-gate.ts's deriveMergeGateOutcome() needs
// (see that file's header for why this is I/O and can't live in
// translate()) ---

export async function getPull(
  env: GitHubEnv,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<{ headSha: string; mergeable: boolean | null }> {
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/pulls/${prNumber}`);
  const pr = (await res.json()) as { head: { sha: string }; mergeable: boolean | null };
  return { headSha: pr.head.sha, mergeable: pr.mergeable };
}

/** A commit's parent SHAs in merge order (first parent first), or null when the
 * commit can't be read. A failed lookup is logged, so "GitHub couldn't say"
 * doesn't look like "not a merge". */
export async function getCommitParents(env: GitHubEnv, owner: string, repo: string, sha: string): Promise<string[] | null> {
  try {
    const res = await gh(env, "GET", `/repos/${owner}/${repo}/commits/${sha}`);
    const commit = (await res.json()) as { parents?: { sha?: string }[] };
    return Array.isArray(commit.parents) ? commit.parents.flatMap((p) => (p.sha ? [p.sha] : [])) : null;
  } catch (err) {
    console.error(`getCommitParents ${owner}/${repo}@${sha} failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Whether `sha` is already in the base branch of PR `pr`: the compare from the
 * base to the commit is "behind" or "identical". Null when GitHub can't say (logged). */
export async function isInPrBase(env: GitHubEnv, owner: string, repo: string, pr: number, sha: string): Promise<boolean | null> {
  try {
    const prRes = await gh(env, "GET", `/repos/${owner}/${repo}/pulls/${pr}`);
    const base = ((await prRes.json()) as { base?: { ref?: string } }).base?.ref;
    if (!base) {
      console.error(`isInPrBase ${owner}/${repo}#${pr}@${sha}: the PR has no base.ref`);
      return null;
    }
    const res = await gh(env, "GET", `/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${sha}`);
    const { status } = (await res.json()) as { status?: string };
    return status === "behind" || status === "identical";
  } catch (err) {
    console.error(`isInPrBase ${owner}/${repo}#${pr}@${sha} failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

type CompareFile = { filename: string; status?: string; sha?: string };

const COMPARE_PAGE_SIZE = 100;

/** The files one compare lists, or null (logged) when the list can't be trusted:
 * only page 1 is read, so a full page may be cut short. */
async function compareFiles(env: GitHubEnv, owner: string, repo: string, from: string, to: string): Promise<CompareFile[] | null> {
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/compare/${from}...${to}?per_page=${COMPARE_PAGE_SIZE}`);
  const body = (await res.json()) as { files?: CompareFile[] };
  if (!Array.isArray(body.files)) {
    console.error(`compareFiles ${owner}/${repo} ${from}...${to}: no file list in the answer`);
    return null;
  }
  if (body.files.length >= COMPARE_PAGE_SIZE) {
    console.error(`compareFiles ${owner}/${repo} ${from}...${to}: a full page of ${COMPARE_PAGE_SIZE} files, the list may be cut short`);
    return null;
  }
  return body.files;
}

/**
 * Whether the merge commit `head` (first parent `approved`, second parent
 * `baseParent`, already in the base) adds nothing but what `baseParent` has: every
 * file it changes against `approved` is, at `head`, the same blob (same status) as
 * at `baseParent`. A tree built by hand with other content fails. Null when GitHub
 * can't say (logged), or the lists are too long to compare.
 */
export async function mergeAddsOnlyBase(
  env: GitHubEnv,
  owner: string,
  repo: string,
  approved: string,
  head: string,
  baseParent: string,
): Promise<boolean | null> {
  try {
    const [merged, fromBase] = await Promise.all([
      compareFiles(env, owner, repo, approved, head),
      compareFiles(env, owner, repo, approved, baseParent),
    ]);
    if (!merged || !fromBase) return null;
    const baseByName = new Map(fromBase.map((f) => [f.filename, f]));
    return merged.every((f) => {
      const b = baseByName.get(f.filename);
      return !!b && !!f.sha && f.sha === b.sha && f.status === b.status;
    });
  } catch (err) {
    console.error(`mergeAddsOnlyBase ${owner}/${repo}@${head} failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export async function getCheckRuns(
  env: GitHubEnv,
  owner: string,
  repo: string,
  ref: string,
): Promise<Array<{ status: string; conclusion: string | null; name?: string }>> {
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/commits/${ref}/check-runs`);
  const body = (await res.json()) as {
    check_runs: Array<{ status: string; conclusion: string | null; name?: string }>;
  };
  return body.check_runs;
}

/** Simplified vs. github-ops's real review-state operation — see
 * merge-gate.ts's LatestReviewState doc comment for what's approximated. */
export async function getLatestReviewState(
  env: GitHubEnv,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<"approved" | "changes_requested" | "commented" | "none"> {
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/pulls/${prNumber}/reviews`);
  const reviews = (await res.json()) as Array<{ state: string }>;
  const last = reviews.at(-1);
  if (!last) return "none";
  const state = last.state.toLowerCase();
  if (state === "approved" || state === "changes_requested" || state === "commented") return state;
  return "none"; // e.g. "pending" or "dismissed" — not a live blocking or approving state
}

/** The open PRs whose head is `sha`: how a check_suite GitHub sent without
 * its pull_requests is routed (index.ts). */
export async function openPullsForCommit(env: GitHubEnv, owner: string, repo: string, sha: string): Promise<number[]> {
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/commits/${sha}/pulls`);
  const pulls = (await res.json()) as Array<{ number: number; state: string }>;
  return pulls.filter((p) => p.state === "open").map((p) => p.number);
}

export async function getPullDetails(
  env: GitHubEnv,
  owner: string,
  repo: string,
  pr: number,
): Promise<{ headRef: string; headSha: string; baseRef: string; defaultBranch: string; merged: boolean; open: boolean }> {
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/pulls/${pr}`);
  const p = (await res.json()) as {
    head: { ref: string; sha: string };
    base: { ref: string; repo: { default_branch: string } };
    merged: boolean;
    state: string;
  };
  return { headRef: p.head.ref, headSha: p.head.sha, baseRef: p.base.ref, defaultBranch: p.base.repo.default_branch, merged: p.merged, open: p.state === "open" };
}

/** The paths a PR changes, a renamed file's old one included. GitHub lists at
 * most 3,000 files (30 pages of 100); a 30th page that comes back full may be cut short, so that throws:
 * a specialist could be skipped past the cut-off, and a failed read fails closed like the others. */
export async function getChangedFiles(env: GitHubEnv, owner: string, repo: string, pr: number): Promise<string[]> {
  const paths: string[] = [];
  for (let page = 1; page <= 30; page++) {
    const res = await gh(env, "GET", `/repos/${owner}/${repo}/pulls/${pr}/files?per_page=100&page=${page}`);
    const files = (await res.json()) as Array<{ filename: string; previous_filename?: string }>;
    paths.push(...files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename])));
    if (files.length < 100) return paths;
  }
  throw new Error(`changed files of ${owner}/${repo}#${pr}: 3,000 read, GitHub's limit; the rest can't be listed`);
}

/** Merges a PR the way the project says (merge, squash or rebase), only if
 * its head is still `sha`. GitHub's refusal (head moved, not mergeable)
 * throws with its message. */
export async function mergePull(env: GitHubEnv, owner: string, repo: string, pr: number, sha: string, method: "merge" | "squash" | "rebase"): Promise<void> {
  await gh(env, "PUT", `/repos/${owner}/${repo}/pulls/${pr}/merge`, { merge_method: method, sha });
}

/** Whether `ref` (a tag or branch) contains commit `sha`: the compare
 * from the commit to the ref is "ahead" or "identical". A missing ref or
 * commit (404) reads as not contained. */
export async function commitInTag(env: GitHubEnv, owner: string, repo: string, sha: string, tag: string): Promise<boolean> {
  // A tag, not a branch: the name comes from an agent's report, and a
  // branch (dev) would "contain" merges nothing has shipped.
  const exists = await gh(env, "GET", `/repos/${owner}/${repo}/git/ref/tags/${tag.split("/").map(encodeURIComponent).join("/")}`, undefined, { allow404: true });
  if (exists.status === 404) return false;
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/compare/${sha}...${encodeURIComponent(tag)}`, undefined, { allow404: true });
  if (res.status === 404) return false;
  const { status } = (await res.json()) as { status: string };
  return status === "ahead" || status === "identical";
}

type ListedIssue = { number: number; updated_at: string; title: string; state: "open" | "closed"; body: string | null; labels: { name: string }[]; pull_request?: unknown };

/** Every issue and PR carrying `label`, open ones only or closed too. */
async function listWithLabel(env: GitHubEnv, owner: string, repo: string, label: string, state: "open" | "all"): Promise<ListedIssue[]> {
  const found: ListedIssue[] = [];
  for (let page = 1; ; page++) {
    const res = await gh(
      env,
      "GET",
      `/repos/${owner}/${repo}/issues?state=${state}&per_page=100&page=${page}&labels=${encodeURIComponent(label)}`,
    );
    const issues = (await res.json()) as ListedIssue[];
    found.push(...issues);
    if (issues.length < 100) return found;
  }
}

/** Open issues and PRs carrying `label` (the sweep's candidates). */
export async function openWithLabel(
  env: GitHubEnv,
  owner: string,
  repo: string,
  label: string,
): Promise<{ number: number; updatedAt: string; title: string }[]> {
  return (await listWithLabel(env, owner, repo, label, "open")).map((i) => ({ number: i.number, updatedAt: i.updated_at, title: i.title }));
}

/** The issues (not PRs), open or closed, carrying `label` with `marker` in
 * their body, oldest first: a specialist agent's home issue. */
export async function issuesWithMarker(
  env: GitHubEnv,
  owner: string,
  repo: string,
  label: string,
  marker: string,
): Promise<{ number: number; open: boolean; labels: string[] }[]> {
  return (await listWithLabel(env, owner, repo, label, "all"))
    .filter((i) => !i.pull_request && i.body?.includes(marker))
    .map((i) => ({ number: i.number, open: i.state === "open", labels: i.labels.map((l) => l.name) }))
    .sort((a, b) => a.number - b.number);
}

/** A text file's content on `ref` through the contents API; null if it isn't there (404). Throws if GitHub answers with anything else than a file (a directory, `encoding: "none"` for a file over 1 MB). */
export async function getFile(env: GitHubEnv, owner: string, repo: string, path: string, ref: string): Promise<string | null> {
  const res = await gh(env, "GET", `/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, undefined, { allow404: true });
  if (res.status === 404) return null;
  const file = (await res.json()) as { type?: string; content?: string; encoding?: string };
  if (file.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") {
    throw new Error(`${owner}/${repo}:${path}@${ref} is not a readable file (type ${file.type ?? "?"}, encoding ${file.encoding ?? "?"})`);
  }
  return new TextDecoder().decode(Uint8Array.from(atob(file.content.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
}
