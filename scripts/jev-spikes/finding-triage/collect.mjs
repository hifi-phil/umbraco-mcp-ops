// Builds the finding-triage dataset (README.md) from GitHub, read-only, through lib.gh (cached).
// Items: review-loop's inline findings (label `finding`), the bullets under *Notes* (`note`) and
// *Out of scope* (`out_of_scope`) in its review bodies and outcome comments. Each carries the
// closing issue's Requirements, Out of scope and Situations text. Pairs: every later-round inline
// finding against every earlier-round inline finding on the same PR.
// Usage: node collect.mjs   (reads data/metrics-*.json from scripts/review-metrics/metrics.mjs --json)
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { gh, clip, save } from "../lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DATA = join(here, "data");
const MARKER = "<!-- agent-outcome:review-loop -->";
const OUR_REVIEW = /^(?:review-loop @ |Review of head )`?([0-9a-f]{7,40})/;

/** @typedef {{ id: string, repo: string, pr: number, issue: number|null, round: number, label: "finding"|"note"|"out_of_scope", file: string, line: number|null, text: string, commentId?: number }} Item */

/** Every page of a GitHub list, through the cache. @param {string} path @returns {any[]} */
const list = (path) => gh(path, ["--paginate", "--slurp"]).flat();

const HEADING = /^\s*(?:#{2,4}\s*)?(?:\*\*|\*|_)?\s*(Findings?|Notes?|Out of scope|Pre-existing|Settled|Earlier findings|Earlier rounds?|Decisions to check|Reviewers?)\b[^\n]*?$/i;

/** The bullets under each recognised heading of a review body or comment. @param {string} body */
function sections(body) {
  /** @type {Record<string, string[]>} */
  const out = {};
  let cur = "";
  for (const raw of body.replace(/\r/g, "").split("\n")) {
    const l = raw.trimEnd();
    const h = HEADING.exec(l);
    // A heading line is short and not itself a bullet ("**Notes**", "### Out of scope", "*Out of scope:*").
    if (h && !/^\s*([-*]|\d+\.)\s/.test(l) && l.length < 60) {
      const name = h[1].toLowerCase();
      cur = name.startsWith("note") ? "note" : name === "out of scope" ? "out_of_scope" : name.startsWith("finding") ? "finding" : "other";
      continue;
    }
    if (/^#{1,4}\s|^---/.test(l)) { cur = ""; continue; }
    if (!cur) continue;
    const b = /^\s{0,1}(?:[-*]|\d+\.)\s+(.*)$/.exec(l);
    if (b) (out[cur] ??= []).push(b[1].trim());
    else if (/^\s{2,}\S/.test(l) && out[cur]?.length) out[cur][out[cur].length - 1] += ` ${l.trim()}`;
    else if (l.trim() && !b) cur = cur; // prose inside a section: ignored
  }
  return out;
}

/** The first path-like token (`a/b.c:12`) in an item. @param {string} t */
function fileOf(t) {
  const m = /`?((?:[\w.-]+\/)*[\w.-]+\.(?:mjs|cjs|js|ts|tsx|sh|md|json|yml|yaml|toml|py|cs|txt|sql|tf))(?::(\d+))?/.exec(t);
  return { file: m?.[1] ?? "", line: m?.[2] ? Number(m[2]) : null };
}

/** The Requirements / Out of scope / Situations of an issue body. @param {string} body */
function issueParts(body) {
  const b = (body ?? "").replace(/\r/g, "");
  /** @param {RegExp} re */
  const section = (re) => {
    const lines = b.split("\n");
    const i = lines.findIndex((l) => /^#{2,4}\s/.test(l) && re.test(l));
    if (i < 0) return "";
    const end = lines.findIndex((l, k) => k > i && /^#{1,4}\s/.test(l));
    return lines.slice(i + 1, end < 0 ? undefined : end).join("\n").trim();
  };
  let req = section(/requirement|acceptance|what to (do|change)/i);
  let oos = section(/out of scope|non-goals?/i);
  // `**Out of scope:** ...` as a paragraph, often inside Requirements.
  const para = /\*\*Out of scope:?\*\*:?\s*([\s\S]*?)(?:\n\s*\n|$)/i.exec(b);
  if (para) {
    if (!oos) oos = para[1].trim();
    req = req.replace(para[0], "").trim();
  }
  const sit = section(/situations?/i);
  return {
    requirements: clip(req || section(/goal|problem|what/i) || b.slice(0, 2000), 3000),
    out_of_scope: clip(oos || "(none listed)", 1500),
    situations: clip(sit || "(none listed)", 1500),
  };
}

/** @param {string} t */
const norm = (t) => t.toLowerCase().replace(/[`*_]/g, "").replace(/\s+/g, " ").trim();
/** @param {string} t */
const tidy = (t) => t.replace(/\n---\n_Generated[\s\S]*$/, "").replace(/<!--[\s\S]*?-->/g, "").trim();

/** @type {Item[]} */
const items = [];
/** @type {Record<string, any>} */
const issues = {};
/** @type {{ repo: string, pr: number, later: string, earlier: string, settledEarlier: string|null }[]} */
const pairs = [];

for (const f of readdirSync(DATA).filter((n) => /^metrics-.*\.json$/.test(n))) {
  const { prs } = JSON.parse(readFileSync(join(DATA, f), "utf8"));
  for (const p of prs) {
    const repo = p.repo;
    const pr = gh(`repos/${repo}/pulls/${p.pr}`);
    const issue = Number(/(?:closes|fixes|resolves)\s+#(\d+)/i.exec(pr.body ?? "")?.[1]) || null;
    if (issue && !issues[`${repo}#${issue}`]) issues[`${repo}#${issue}`] = { repo, number: issue, ...issueParts(gh(`repos/${repo}/issues/${issue}`).body) };
    const reviews = list(`repos/${repo}/pulls/${p.pr}/reviews?per_page=100`)
      .filter((r) => typeof r.body === "string" && OUR_REVIEW.test(r.body));
    /** @type {string[]} */
    const heads = [];
    for (const r of reviews) {
      const sha = OUR_REVIEW.exec(r.body)?.[1] ?? "";
      if (!heads.some((h) => h.startsWith(sha) || sha.startsWith(h))) heads.push(sha);
    }
    const roundOf = (/** @type {string} */ sha) => heads.findIndex((h) => sha.startsWith(h) || h.startsWith(sha)) + 1;
    const comments = list(`repos/${repo}/pulls/${p.pr}/comments?per_page=100`).filter((c) => !c.in_reply_to_id);
    /** @type {Map<string, Item[]>} */
    const byRound = new Map();
    const seen = new Set();
    for (const c of comments) {
      const round = roundOf(c.original_commit_id ?? "");
      if (!round) continue;
      const it = /** @type {Item} */ ({
        id: `${repo.split("/")[1]}#${p.pr}/c${c.id}`, repo, pr: p.pr, issue, round, label: "finding",
        file: c.path, line: c.line ?? c.original_line ?? null, text: clip(tidy(c.body), 1500), commentId: c.id,
      });
      items.push(it);
      seen.add(norm(it.text).slice(0, 120));
      if (!byRound.has(String(round))) byRound.set(String(round), []);
      byRound.get(String(round))?.push(it);
    }
    // Notes and out-of-scope bullets: review bodies and the outcome comments.
    const outcomes = list(`repos/${repo}/issues/${p.pr}/comments?per_page=100`).filter((c) => typeof c.body === "string" && c.body.includes(MARKER));
    const bodies = [
      ...reviews.map((r) => ({ id: `r${r.id}`, round: roundOf(OUR_REVIEW.exec(r.body)?.[1] ?? ""), body: r.body })),
      ...outcomes.map((c, k) => ({ id: `o${c.id}`, round: k + 1, body: c.body })),
    ];
    for (const b of bodies) {
      const s = sections(b.body);
      for (const label of /** @type {const} */ (["note", "out_of_scope"])) {
        (s[label] ?? []).forEach((t, k) => {
          const key = norm(t).slice(0, 120);
          if (seen.has(key) || t.length < 25) return;
          seen.add(key);
          const { file, line } = fileOf(t);
          items.push({ id: `${repo.split("/")[1]}#${p.pr}/${b.id}.${label}${k}`, repo, pr: p.pr, issue, round: b.round, label, file, line, text: clip(t, 1500) });
        });
      }
    }
    // Settled statuses: the latest map from any outcome on this PR.
    /** @type {Record<string, string>} */
    const settled = {};
    for (const o of p.rounds) Object.assign(settled, o.rounds?.settled ?? {});
    const rounds = [...byRound.keys()].map(Number).sort((a, b) => a - b);
    for (const r of rounds) for (const later of byRound.get(String(r)) ?? []) for (const e of rounds.filter((x) => x < r)) for (const earlier of byRound.get(String(e)) ?? [])
      pairs.push({ repo, pr: p.pr, later: later.id, earlier: earlier.id, settledEarlier: settled[String(earlier.commentId)] ?? null });
  }
}

save(DATA, "items.json", items);
save(DATA, "issues.json", issues);
save(DATA, "pairs.json", pairs);
const count = (/** @type {string} */ l) => items.filter((i) => i.label === l).length;
console.log(`items ${items.length}: finding ${count("finding")}, note ${count("note")}, out_of_scope ${count("out_of_scope")}; issues ${Object.keys(issues).length}; pairs ${pairs.length}`);
console.log(`items with no issue: ${items.filter((i) => !i.issue).length}`);
const same = pairs.filter((p) => {
  const a = items.find((i) => i.id === p.later), b = items.find((i) => i.id === p.earlier);
  return a && b && basename(a.file) === basename(b.file);
});
console.log(`same-file pairs: ${same.length}`);
