#!/usr/bin/env node
// jev-check: narrow Jev (TypeSafe System One) judgments inside the loops. The loop gathers the
// evidence, Jev judges one claim at a time, and the loop re-checks what Jev flags before acting
// on it. The questions and thresholds come from the spikes in PR #667
// (requirement-check, fix-verification, finding-triage).
//
//   requirements: each bullet under the closed issue's Requirements and How to verify headings,
//     against the PR's diff and description: met, not_met or cant_tell.
//   settle: each earlier review-loop thread (Step 1's rounds file), against the diff from the
//     commit it was raised on to the head: likely_fixed, unsure or likely_open. With --findings,
//     also each new finding against each earlier thread on the same file: repeat or not.
//
// Off switch: JEV_CHECK=off in the environment (the routine's) prints `off` and sends nothing,
// so runs with and without it can be compared.
// Fails open: no key, a repo that isn't public, a missing issue or a TypeSafe error prints
// `skipped: <reason>` and exits 0. It never blocks a run. Usage errors exit 2.
// Sends issue, PR and review text to api.typesafe.ai, so only for public repos (16-12-2026).
//
// Usage:
//   node jev-check.mjs requirements --repo <owner/repo> --pr <n> [--out <file>]
//   node jev-check.mjs settle --repo <owner/repo> --pr <n> --head <sha>
//        [--rounds /tmp/review-rounds.json] [--findings <file>] [--out <file>]
// --findings: a JSON array of the round's fresh findings, [{ "path", "line", "body" }].
// Run settle in the PR's checkout at its head (it reads diffs and files with git).
// Key: TYPESAFE_API (the routine environment's name) or TYPESAFE_API_KEY, else the repo's .env.
// Prints one summary line (with Jev's requests, input tokens and seconds) for the work log;
// writes the full result to --out
// (default /tmp/jev-check-<command>.json).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const DIFF_CAP = 60_000; // about 20k tokens of Jev's ~32k context
export const BODY_CAP = 6_000;
export const NOT_MET_BELOW = 0.5; // requirement-check: recall ~80%, false alarms 3–5%
export const FIXED_AT = 0.9; // fix-verification: ~64% of findings, 2–4% wrong
export const OPEN_BELOW = 0.5;
export const REPEAT_AT = 0.3; // finding-triage: 83% of repeats, 15% false alarms

/** @typedef {(state: object, questions: object) => Promise<Record<string, any>>} Judge */
/** @typedef {{ gh: (path: string, accept?: string) => string, git: (args: string[]) => string, judge: Judge }} IO */
/** @typedef {{ key: string, text: string, p_met: number | null, verdict: string | null, status: "met" | "not_met" | "cant_tell" | "error", error?: string }} RequirementResult */
/** @typedef {{ id: string, path: string, line: number | null, p_fixed: number | null, status: "likely_fixed" | "unsure" | "likely_open" | "error", diff_from: string, error?: string }} SettleResult */
/** @typedef {{ finding: number, thread: string, p_repeat: number | null, repeat: boolean, error?: string }} RepeatResult */

/** @param {string} s @param {number} n */
export const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n[... truncated ${s.length - n} chars]` : s);

/** @param {number | null} p */
const fmt = (p) => (p === null ? "?" : p.toFixed(2));

/**
 * The bullets under a `##`/`###` heading matching `heading`; nested bullets and continuation
 * lines join their parent bullet.
 * @param {string} body @param {RegExp} heading @returns {string[]}
 */
export function bulletsUnder(body, heading) {
  const lines = (body ?? "").replace(/\r/g, "").split("\n");
  const start = lines.findIndex((l) => /^#{2,3}\s/.test(l) && heading.test(l));
  if (start < 0) return [];
  /** @type {string[]} */
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,3}\s/.test(l)) break;
    if (/^[-*] /.test(l)) out.push(l.slice(2).trim());
    else if (l.trim() && out.length) out[out.length - 1] += ` ${l.trim()}`;
  }
  return out;
}

/** The issue's requirement items: R0.. from Requirements, V0.. from How to verify. @param {string} body */
export function parseRequirements(body) {
  return [
    ...bulletsUnder(body, /requirements/i).map((text, i) => ({ key: `R${i}`, text })),
    ...bulletsUnder(body, /how to verify/i).map((text, i) => ({ key: `V${i}`, text })),
  ];
}

/** The issue number a PR body closes (`Closes #12`, `Fixes #12`, `Resolves #12`), or null. @param {string} body */
export function linkedIssue(body) {
  const m = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/i.exec(body ?? "");
  return m ? Number(m[1]) : null;
}

/** @param {{ issueTitle: string, requirement: string, diff: string, prBody: string }} c */
export function requirementQuestion(c) {
  return {
    state: {
      issue_title: c.issueTitle,
      requirement: c.requirement,
      pr_diff: clip(c.diff, DIFF_CAP),
      pr_description: clip(c.prBody ?? "", BODY_CAP),
    },
    questions: {
      met: {
        type: "noul",
        instructions:
          "`requirement` is one requirement from a GitHub issue titled `issue_title`. `pr_diff` is the pull request meant to close it. `pr_description` is the pull request's own description; if it says this requirement was not done, it is not met. Does the diff meet this requirement? A requirement that something stays unchanged is met when the diff leaves it alone. A requirement for a test is met only by a test in the diff that checks what the requirement names. A partial change, a change in a different place, or a comment that only promises it, is not met.",
        criteria: {
          true: "The diff does what the requirement asks.",
          false: "Something the requirement asks for is missing from the diff, or the diff contradicts it.",
        },
      },
      verdict: {
        type: "choice",
        instructions: "Judge `requirement` (from the issue `issue_title`) against the pull request `pr_diff`. Pick how the diff stands against it.",
        criteria: {
          met: "The diff clearly does what the requirement asks.",
          not_met: "Something the requirement asks for is visibly missing or contradicted in the diff.",
          cant_tell_from_diff: "A diff can't settle it: it depends on CI results, a person's check, running the code, or something after merge.",
        },
      },
    },
  };
}

/**
 * cant_tell when the verdict says a diff can't settle it; otherwise not_met below the threshold.
 * @param {number | null} pMet @param {string | null} verdict @returns {RequirementResult["status"]}
 */
export function requirementStatus(pMet, verdict) {
  if (pMet === null) return "error";
  if (verdict === "cant_tell_from_diff") return "cant_tell";
  return pMet < NOT_MET_BELOW ? "not_met" : "met";
}

/** @param {{ body: string, path: string, line: number | null, code: string, diff: string }} c */
export function fixedQuestion(c) {
  return {
    state: { finding: { body: c.body, path: c.path, line: c.line, code: c.code }, diff: clip(c.diff, DIFF_CAP) },
    questions: {
      fixes_finding: {
        type: "noul",
        instructions:
          "`finding.body` is a code-review comment on file `finding.path` near line `finding.line`; `finding.code` shows the code it was made on. `diff` is a later change to the project (lines starting with + are added, - removed). The change in `diff` fixes the problem `finding.body` describes: it changes the code or text the finding points at, or the place the finding says the fix belongs, so that the problem is gone.",
        criteria: {
          true: "After this change the problem in `finding.body` is resolved. A different fix than the one the finding suggests still counts, as long as the problem is gone.",
          false:
            "The problem is still there: the diff changes unrelated things, changes a different place than the problem, only adds a comment or note when the finding is about what the code does, fixes only part of what the finding asks, or adds the very code the finding complains about.",
        },
      },
    },
  };
}

/** @param {number | null} p @returns {SettleResult["status"]} */
export function settleStatus(p) {
  if (p === null) return "error";
  if (p >= FIXED_AT) return "likely_fixed";
  return p < OPEN_BELOW ? "likely_open" : "unsure";
}

/** @param {{ earlier: string, earlierFile: string, later: string, laterFile: string }} c */
export function repeatQuestion(c) {
  return {
    state: { earlier_finding: c.earlier, earlier_file: c.earlierFile, later_finding: c.later, later_file: c.laterFile },
    questions: {
      same_problem: {
        type: "noul",
        instructions:
          "Two findings from review rounds of the same pull request: `earlier_finding` (on `earlier_file`) from an earlier round, and `later_finding` (on `later_file`) from a later round, after the author tried to fix the earlier ones. The `later_finding` describes the same problem as `earlier_finding`: the same failure in the same behaviour, including saying the earlier fix doesn't work or the same failure still gets through another branch or place. False when it is a different problem, even in the same file, or a new problem the earlier fix introduced.",
      },
    },
  };
}

/** @typedef {{ requests: number, tokens: number }} Meter */

/**
 * Jev over HTTP. Retries 429 and 5xx; one request at most 60 s. Counts answered requests and
 * their input tokens in `meter`.
 * @param {string} key @param {typeof fetch} [fetchImpl] @param {Meter} [meter] @returns {Judge}
 */
export function typesafeJudge(key, fetchImpl = fetch, meter = { requests: 0, tokens: 0 }) {
  return async (state, questions) => {
    const body = JSON.stringify({ model: process.env.JEV_MODEL || "jev-latest", state, questions });
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) {
        const json = /** @type {any} */ (await res.json());
        meter.requests++;
        meter.tokens += Number(json.usage?.input_tokens) || 0;
        return json.answers ?? {};
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      throw new Error(`TypeSafe ${res.status}`);
    }
  };
}

/**
 * Runs `fn` over `items`, `n` at a time, keeping order.
 * @template T, U @param {T[]} items @param {number} n @param {(item: T) => Promise<U>} fn @returns {Promise<U[]>}
 */
async function pool(items, n, fn) {
  /** @type {U[]} */
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(/** @type {T} */ (items[k]));
      }
    }),
  );
  return out;
}

/** A commit SHA, so git never reads it as an option. @param {string} s */
export const isSha = (s) => /^[0-9a-f]{7,40}$/.test(s);

/** @param {unknown} e */
const why = (e) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/** Whether `repo` is public; null when GitHub can't say. @param {IO} io @param {string} repo */
export function isPublic(io, repo) {
  try {
    return /** @type {any} */ (JSON.parse(io.gh(`repos/${repo}`))).private === false;
  } catch {
    return null;
  }
}

/**
 * @param {IO} io @param {{ repo: string, pr: number }} a
 * @returns {Promise<{ skipped: string } | { issue: number, items: RequirementResult[] }>}
 */
export async function requirements(io, { repo, pr }) {
  const prJson = /** @type {any} */ (JSON.parse(io.gh(`repos/${repo}/pulls/${pr}`)));
  const issueNo = linkedIssue(prJson.body ?? "");
  if (!issueNo) return { skipped: "the PR body names no closed issue" };
  const issue = /** @type {any} */ (JSON.parse(io.gh(`repos/${repo}/issues/${issueNo}`)));
  const reqs = parseRequirements(issue.body ?? "");
  if (!reqs.length) return { skipped: `issue #${issueNo} has no Requirements or How to verify bullets` };
  const diff = io.gh(`repos/${repo}/pulls/${pr}`, "application/vnd.github.diff");
  const items = await pool(reqs, 4, async (r) => {
    const q = requirementQuestion({ issueTitle: issue.title ?? "", requirement: r.text, diff, prBody: prJson.body ?? "" });
    try {
      const a = await io.judge(q.state, q.questions);
      const pMet = typeof a.met?.noul === "number" ? a.met.noul : null;
      const verdict = a.verdict?.choice ?? null;
      return { key: r.key, text: r.text, p_met: pMet, verdict, status: requirementStatus(pMet, verdict) };
    } catch (e) {
      return { key: r.key, text: r.text, p_met: null, verdict: null, status: /** @type {const} */ ("error"), error: why(e) };
    }
  });
  if (items.every((i) => i.status === "error")) return { skipped: `TypeSafe failed on every item (${items[0]?.error})` };
  return { issue: issueNo, items };
}

/**
 * The lines a review comment sat on (the 12 up to `line`) in `path` at `sha`; "" when unreadable.
 * @param {IO} io @param {string} sha @param {string} path @param {number | null} line
 */
function codeAt(io, sha, path, line) {
  if (!isSha(sha) || !path || !line) return "";
  try {
    return io.git(["show", `${sha}:${path}`]).split("\n").slice(Math.max(0, line - 12), line).join("\n");
  } catch {
    return "";
  }
}

/**
 * @param {IO} io
 * @param {{ head: string, rounds: any, findings?: { path: string, line?: number | null, body: string }[] }} a
 * @returns {Promise<{ skipped: string } | { threads: SettleResult[], repeats: RepeatResult[] }>}
 */
export async function settle(io, { head, rounds, findings = [] }) {
  /** @type {any[]} */
  const threads = Array.isArray(rounds?.threads) ? rounds.threads : [];
  if (!isSha(head)) return { skipped: `--head isn't a commit SHA` };
  if (!threads.length) return { skipped: "no earlier review-loop threads" };
  /** @type {Map<string, string>} */
  const diffs = new Map();
  /** @param {string} from */
  const diffFrom = (from) => {
    if (!diffs.has(from)) diffs.set(from, io.git(["diff", from, head]));
    return /** @type {string} */ (diffs.get(from));
  };
  /** @type {SettleResult[]} */
  const settled = await pool(threads, 4, async (t) => {
    const from = t.review_sha || rounds.base || "";
    const base = { id: String(t.id), path: t.path ?? "", line: t.line ?? null, diff_from: from };
    try {
      if (!isSha(from)) throw new Error("no commit SHA to diff from");
      const q = fixedQuestion({ body: t.body ?? "", path: base.path, line: base.line, code: codeAt(io, from, base.path, base.line), diff: diffFrom(from) });
      const a = await io.judge(q.state, q.questions);
      const p = typeof a.fixes_finding?.noul === "number" ? a.fixes_finding.noul : null;
      return /** @type {SettleResult} */ ({ ...base, p_fixed: p, status: settleStatus(p) });
    } catch (e) {
      return /** @type {SettleResult} */ ({ ...base, p_fixed: null, status: "error", error: why(e) });
    }
  });
  const pairs = findings.flatMap((f, fi) => threads.filter((t) => t.path && t.path === f.path).map((t) => ({ f, fi, t })));
  /** @type {RepeatResult[]} */
  const repeats = await pool(pairs, 4, async ({ f, fi, t }) => {
    const q = repeatQuestion({ earlier: t.body ?? "", earlierFile: `${t.path}:${t.line ?? ""}`, later: f.body ?? "", laterFile: `${f.path}:${f.line ?? ""}` });
    try {
      const a = await io.judge(q.state, q.questions);
      const p = typeof a.same_problem?.noul === "number" ? a.same_problem.noul : null;
      return { finding: fi, thread: String(t.id), p_repeat: p, repeat: p !== null && p >= REPEAT_AT };
    } catch (e) {
      return { finding: fi, thread: String(t.id), p_repeat: null, repeat: false, error: why(e) };
    }
  });
  if (settled.every((s) => s.status === "error") && repeats.every((r) => r.error)) return { skipped: `TypeSafe failed on every item (${settled[0]?.error})` };
  return { threads: settled, repeats };
}

/**
 * One line for the work log's build entry, with what Jev cost when it ran.
 * @param {string} cmd @param {any} r @param {string} out @param {Meter & { ms: number }} [cost]
 */
export function summary(cmd, r, out, cost) {
  if (r.off) return `jev-check ${cmd}: off (JEV_CHECK=off)`;
  const tail = cost && cost.requests ? ` Jev: ${cost.requests} requests, ${cost.tokens} input tokens, ${Math.round(cost.ms / 1000)} s.` : "";
  return line(cmd, r, out) + tail;
}

/** @param {string} cmd @param {any} r @param {string} out */
function line(cmd, r, out) {
  if (r.skipped) return `jev-check ${cmd}: skipped: ${r.skipped}`;
  if (cmd === "requirements") {
    /** @type {RequirementResult[]} */
    const items = r.items;
    const list = (/** @type {string} */ s) => items.filter((i) => i.status === s).map((i) => `${i.key} ${fmt(i.p_met)}`).join(", ") || "none";
    return `jev-check requirements, issue #${r.issue}: not met: ${list("not_met")}; can't tell: ${list("cant_tell")}; met: ${items.filter((i) => i.status === "met").length}; errors: ${items.filter((i) => i.status === "error").length}. File: ${out}`;
  }
  /** @type {SettleResult[]} */
  const t = r.threads;
  /** @type {RepeatResult[]} */
  const rep = r.repeats;
  const list = (/** @type {string} */ s) => t.filter((x) => x.status === s).map((x) => `${x.id} ${fmt(x.p_fixed)}`).join(", ") || "none";
  const flagged = rep.filter((x) => x.repeat).map((x) => `finding ${x.finding} ~ ${x.thread} ${fmt(x.p_repeat)}`).join(", ") || "none";
  return `jev-check settle: likely fixed: ${list("likely_fixed")}; unsure: ${list("unsure")}; likely open: ${list("likely_open")}; errors: ${t.filter((x) => x.status === "error").length}; repeats: ${flagged}. File: ${out}`;
}

/** The key from the environment, else the repo's .env. @param {(args: string[]) => string} git */
export function findKey(git) {
  const pick = () => process.env.TYPESAFE_API || process.env.TYPESAFE_API_KEY || "";
  if (!pick()) {
    try {
      const env = join(git(["rev-parse", "--show-toplevel"]).trim(), ".env");
      if (existsSync(env)) process.loadEnvFile(env);
    } catch {
      /* not a checkout: no .env */
    }
  }
  return pick();
}

/** Run as a script (not imported), whatever spaces or symlinks are in its path. */
const isMain = () => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

const USAGE = `usage: node jev-check.mjs requirements --repo <owner/repo> --pr <n> [--out <file>]
       node jev-check.mjs settle --repo <owner/repo> --pr <n> --head <sha> [--rounds <file>] [--findings <file>] [--out <file>]`;

if (isMain()) {
  const [cmd, ...argv] = process.argv.slice(2);
  const opt = (/** @type {string} */ n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const repo = opt("--repo") ?? "", pr = Number(opt("--pr")), head = opt("--head") ?? "";
  if ((cmd !== "requirements" && cmd !== "settle") || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !pr || (cmd === "settle" && !head)) {
    console.error(USAGE);
    process.exit(2);
  }
  const out = opt("--out") ?? `/tmp/jev-check-${cmd}.json`;
  const git = (/** @type {string[]} */ args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const gh = (/** @type {string} */ path, /** @type {string | undefined} */ accept) =>
    execFileSync("gh", ["api", path, ...(accept ? ["-H", `Accept: ${accept}`] : [])], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  /** @type {any} */
  let result;
  const meter = { requests: 0, tokens: 0 };
  const started = Date.now();
  if (process.env.JEV_CHECK === "off") result = { off: true };
  else try {
    const key = findKey(git);
    const pub = key ? isPublic({ gh, git, judge: async () => ({}) }, repo) : null;
    if (!key) result = { skipped: "no TypeSafe key (TYPESAFE_API)" };
    else if (pub !== true) result = { skipped: pub === false ? `${repo} isn't public: nothing sent to TypeSafe` : `couldn't read ${repo}'s visibility` };
    else {
      const io = { gh, git, judge: typesafeJudge(key, fetch, meter) };
      if (cmd === "requirements") result = await requirements(io, { repo, pr });
      else {
        const roundsFile = opt("--rounds") ?? "/tmp/review-rounds.json";
        const findingsFile = opt("--findings");
        const rounds = existsSync(roundsFile) ? JSON.parse(readFileSync(roundsFile, "utf8")) : null;
        const findings = findingsFile ? JSON.parse(readFileSync(findingsFile, "utf8")) : [];
        result = rounds ? await settle(io, { head, rounds, findings: Array.isArray(findings) ? findings : [] }) : { skipped: `no rounds file at ${roundsFile}` };
      }
    }
  } catch (e) {
    result = { skipped: `error: ${why(e)}` };
  }
  // Written in every case, off and skipped included: post-outcome.sh checks it exists for the PR.
  const full = { command: cmd, repo, pr, head: head || null, at: new Date().toISOString(), jev: { ...meter, ms: Date.now() - started }, ...result };
  try {
    writeFileSync(out, `${JSON.stringify(full, null, 2)}\n`);
  } catch {
    /* the summary line still goes out */
  }
  console.log(summary(cmd, result, out, { ...meter, ms: Date.now() - started }));
}
