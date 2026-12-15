#!/usr/bin/env node
// Triages mine.mjs's bug candidates with Jev before any become cases. Keeps candidates
// whose blame points mostly at one reviewable PR, drops backports of the same fix, then
// asks two questions over the fix's diff and the introducing PR's diff (same files):
// what kind of fix it is, and could a reviewer have seen the problem in the introducing
// PR. Sends PR titles, bodies and diffs (all repos mined are public) to api.typesafe.ai.
// Writes .eval-cache/mine/triaged.json, and for each candidate that passes a packet in
// .eval-cache/mine/packets/ (both PRs' bodies and diffs, the reviewed head and base) for
// whoever reads it and writes its answer key into mined.json.
// Usage: node triage.mjs
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadKey, MODEL } from "./jev.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cache = join(here, "../../../../.eval-cache/mine");
const ENDPOINT = "https://api.typesafe.ai/v1/systemone";

// A candidate is worth checking when a good share of the fix's changed lines came from one
// PR small enough to review in one sitting.
const MIN_SHARE = 0.3;
const MIN_LINES = 2;
const MAX_INTRO_SIZE = 5000;
const DIFF_CHARS = 8000;
// Jev's "could review see it" is a rough cut; the reader makes the real call.
const MIN_VISIBLE = 0.4;

export const FIX_KINDS = {
  bug: "The fix corrects code, a script, config or agent instructions that did the wrong thing as written: wrong logic, a missed case, a crash, a race, a leak, a broken command.",
  follow_up: "The earlier work did what it set out to do; the fix adds a missing feature, handles a new requirement or environment, or changes behaviour by choice.",
  text_only: "The fix only changes documentation, comments or wording that nothing runs or follows.",
  refactor_or_port: "The fix restructures, ports or backports code without correcting a defect.",
};

/** @typedef {import("./mine.mjs").BugCandidate} BugCandidate */

/** @param {string} dir @param {string[]} args */
const git = (dir, args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

/** @param {string} repo @returns {Map<number, any>} */
const prsOf = (repo) => new Map(JSON.parse(readFileSync(join(cache, `${repo.split("/")[1]}.prs.json`), "utf8")).map((/** @type {any} */ p) => [p.number, p]));

/**
 * What review saw: a squash commit against its parent, or a merge's branch side against
 * the merge-base. @param {string} dir @param {string} sha
 */
function reviewed(dir, sha) {
  const ps = git(dir, ["rev-list", "--parents", "-n1", sha]).trim().split(" ").slice(1);
  return ps.length === 2 ? { head: ps[1], base: git(dir, ["merge-base", ps[0], ps[1]]).trim() } : { head: sha, base: ps[0] };
}

/** The PR's diff, limited to `files` when given. @param {string} dir @param {string} sha @param {string[]} [files] @param {number} [max] */
function diffOf(dir, sha, files = [], max = DIFF_CHARS) {
  const { head, base } = reviewed(dir, sha);
  const d = git(dir, ["diff", "--no-renames", base, head, "--", ...files]);
  return d.length > max ? d.slice(0, max) + "\n[... diff truncated]" : d;
}

/** The introducing change: a PR, or a commit (`introCommit`) no PR owns. @param {BugCandidate} c @param {Map<number, any>} prs */
function introOf(c, prs) {
  if (!c.introCommit) return prs.get(c.intro);
  const dir = join(cache, c.repo.split("/")[1]);
  return { title: git(dir, ["log", "-1", "--format=%s", c.introCommit]).trim(), body: git(dir, ["log", "-1", "--format=%b", c.introCommit]).slice(0, 3000), mergeCommit: { oid: c.introCommit } };
}

/** @param {string} repo @param {number} n */
function bodyOf(repo, n) {
  const f = join(cache, `${repo.split("/")[1]}.body-${n}.txt`);
  if (!existsSync(f)) writeFileSync(f, execFileSync("gh", ["pr", "view", String(n), "-R", repo, "--json", "body", "-q", ".body"], { encoding: "utf8" }));
  return readFileSync(f, "utf8").slice(0, 3000);
}

/** Backports and re-landings share a title once PR refs and branch tags are stripped. @param {string} t */
const titleKey = (t) => t.toLowerCase().replace(/\(#\d+\)|#\d+|\[v?\d+[^\]]*\]|\bv\d+\b|backport:?|port\b/g, "").replace(/\W+/g, " ").trim();

/** @param {BugCandidate} c */
async function ask(c) {
  const prs = prsOf(c.repo);
  const dir = join(cache, c.repo.split("/")[1]);
  const fix = prs.get(c.fix), intro = introOf(c, prs);
  const state = {
    introducing_pr: { title: intro.title, diff: diffOf(dir, intro.mergeCommit.oid, c.files) },
    fix_pr: { title: fix.title, body: bodyOf(c.repo, c.fix), diff: diffOf(dir, fix.mergeCommit.oid, c.files) },
  };
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      state,
      questions: {
        kind: {
          type: "choice",
          instructions: "`fix_pr` later changed lines that `introducing_pr` wrote. What kind of change is `fix_pr`, judged by its diff and body rather than its title?",
          criteria: FIX_KINDS,
        },
        visible: {
          type: "noul",
          instructions: "Could a careful code reviewer reading `introducing_pr.diff` (and the files it touches) have spotted the problem that `fix_pr` corrects, before it was merged?",
          criteria: {
            true: "The problem is in the introducing diff and recognisable from the code there: a reviewer could have named it.",
            false: "The problem only showed up later: it needed production use, an outside change, a new requirement, or knowledge the diff doesn't give.",
          },
        },
      },
    }),
  });
  if (!res.ok) throw new Error(`Jev ${res.status}: ${await res.text()}`);
  const out = await res.json();
  return { ...c, kind: out.answers.kind.choice, kindConfidence: out.answers.kind.confidence, visible: Math.round(out.answers.visible.noul * 100) / 100 };
}

loadKey();
/** @type {{ bugs: BugCandidate[] }} */
const { bugs } = JSON.parse(readFileSync(join(cache, "candidates.json"), "utf8"));
const seen = new Set();
const picked = bugs
  .filter((b) => b.share >= MIN_SHARE && b.lines >= MIN_LINES && b.introSize <= MAX_INTRO_SIZE)
  .sort((a, b) => a.fix - b.fix)
  .filter((b) => {
    const k = `${b.repo} ${titleKey(b.fixTitle)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
const triaged = [];
for (const c of picked) {
  try { triaged.push(await ask(c)); } catch (e) { console.error(`${c.repo}#${c.fix}: ${/** @type {Error} */ (e).message}`); }
}
writeFileSync(join(cache, "triaged.json"), JSON.stringify(triaged, null, 2) + "\n");
const keep = triaged.filter((t) => t.kind === "bug" && t.visible >= MIN_VISIBLE);
mkdirSync(join(cache, "packets"), { recursive: true });
for (const c of keep) {
  const prs = prsOf(c.repo);
  const dir = join(cache, c.repo.split("/")[1]);
  const fix = prs.get(c.fix), intro = introOf(c, prs);
  const { head, base } = reviewed(dir, intro.mergeCommit.oid);
  const fence = "\n````\n";
  writeFileSync(
    join(cache, "packets", `${c.repo.split("/")[1]}-${c.fix}.md`),
    `# ${c.repo} ${c.introCommit ? `commit ${c.introCommit.slice(0, 7)}` : `#${c.intro}`} <- fixed by #${c.fix}\n\nrepo: ${c.repo}\n` +
      (c.introCommit
        ? `introducing change: commit ${c.introCommit} ${intro.title} (no PR in this repo wrote these lines; the commit is the change)\ncase name: ${c.repo.split("/")[1].toLowerCase()}-c${c.introCommit.slice(0, 7)}\ncommit: ${c.introCommit}\n`
        : `introducing PR: #${c.intro} ${intro.title}\ncase name: ${c.repo.split("/")[1].toLowerCase()}-pr${c.intro}\n`) +
      `head: ${head}\nbase: ${base}\n` +
      `blamed files: ${c.files.join(", ")}\nJev: kind=${c.kind} visible=${c.visible}\n\n` +
      `## Fix #${c.fix}: ${fix.title}\n\n${bodyOf(c.repo, c.fix)}\n\n### Fix diff (blamed files)${fence}${diffOf(dir, fix.mergeCommit.oid, c.files, 40000)}${fence}\n` +
      `## Introducing ${c.introCommit ? "commit" : `#${c.intro}`}: ${intro.title}\n\n${c.introCommit ? intro.body : bodyOf(c.repo, c.intro)}\n\n### Introducing diff (whole PR)${fence}${diffOf(dir, intro.mergeCommit.oid, [], 250000)}${fence}`,
  );
}
console.error(`${picked.length} after filter and dedupe; ${keep.length} are bugs review could have seen -> .eval-cache/mine/triaged.json`);
