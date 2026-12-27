// Spike: can Jev check a PR's diff against each requirement of the issue it closes?
// The gap it targets: Forms #102, ops #656 and ops #663 passed loop review in round 1 with an
// issue requirement missing, and a local review caught each one. See README.md.
//
//   node scripts/jev-spikes/requirement-check/spike.mjs
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ask, auc, at, bulletsUnder, clip, diff, gh, parseHunks, pct, pool, save } from "../lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FORMS = "hifi-phil/Ops-Test-Umbraco-Forms-MCP-Dev";
const OPS = "hifi-phil/umbraco-mcp-ops";
const DIFF_CAP = 60_000; // about 20k tokens, leaving room for the issue and questions

// The PRs, at the head round 1 of loop review saw. Misses are the requirement items a local review
// found missing at that head (labelled by hand from the local-review comments, 26–27-12-2026).
// Keys: "R<i>" = the i-th Requirements bullet, "V<i>" = the i-th How-to-verify bullet.
/** @type {{ repo: string, pr: number, missed: string[] }[]} */
const PRS = [
  ...[98, 99, 100, 101, 103, 104, 105, 106, 107, 109].map((pr) => ({ repo: FORMS, pr, missed: [] })),
  { repo: FORMS, pr: 102, missed: ["R1"] }, // test:all's comment still said "Both unit and eval tests"
  { repo: OPS, pr: 656, missed: ["R3", "V0"] }, // no real payload shape; no fallback/other-events tests, no e2e case
  { repo: OPS, pr: 663, missed: ["R4", "V0"] }, // mutation survivors (the issue asked for none)
];

// Items a diff can't settle: CI results, a person's check, anything after merge.
const PROCESS = /tests? pass|CI is green|reviewer checks|^After merge|mutation (check|run)|typecheck/i;
const INVARIANT = /\b(stays|unchanged|no (other )?(handler |tool's |behaviour )?change|keep (their|its) current|behaves as now|no tool's inputs)/i;

/** @param {string} item */
const kindOf = (item) => (/^After merge/i.test(item) ? "after_merge" : INVARIANT.test(item) ? "invariant" : PROCESS.test(item) && !/\bShow\b|asserts|a test (of|that)/i.test(item) ? "process" : "change");

/** One request: the requirement against the diff. @param {{ requirement: string, issueTitle: string, diff: string, body?: string }} c */
function questions(c) {
  /** @type {Record<string, unknown>} */
  const state = {
    issue_title: c.issueTitle,
    requirement: c.requirement,
    pr_diff: clip(c.diff, DIFF_CAP),
  };
  if (c.body !== undefined) state.pr_description = clip(c.body, 6_000);
  const q = {
    met: {
      type: "noul",
      instructions:
        "`requirement` is one requirement from a GitHub issue titled `issue_title`. `pr_diff` is the pull request meant to close it." +
        (c.body !== undefined ? " `pr_description` is the pull request's own description; if it says this requirement was not done, it is not met." : "") +
        " Does the diff meet this requirement? A requirement that something stays unchanged is met when the diff leaves it alone. A requirement for a test is met only by a test in the diff that checks what the requirement names. A partial change, a change in a different place, or a comment that only promises it, is not met.",
      criteria: {
        true: "The diff does what the requirement asks.",
        false: "Something the requirement asks for is missing from the diff, or the diff contradicts it.",
      },
    },
    verdict: {
      type: "choice",
      instructions:
        "Judge `requirement` (from the issue `issue_title`) against the pull request `pr_diff`. Pick how the diff stands against it.",
      criteria: {
        met: "The diff clearly does what the requirement asks.",
        not_met: "Something the requirement asks for is visibly missing or contradicted in the diff.",
        cant_tell_from_diff:
          "A diff can't settle it: it depends on CI results, a person's check, running the code, or something after merge.",
      },
    },
  };
  return { state, q };
}

/** The changed files' text at `head`, clipped, as { path: text }. @param {string} repo @param {string} head @param {string} d */
function filesAt(repo, head, d) {
  /** @type {Record<string, string>} */
  const out = {};
  let budget = 45_000;
  const paths = [...new Set(parseHunks(d).map((h) => h.file))].filter((f) => !TESTFILE.test(f));
  for (const f of paths) {
    if (budget <= 0) break;
    try {
      const j = gh(`repos/${repo}/contents/${f}?ref=${head}`);
      const text = Buffer.from(j.content ?? "", "base64").toString("utf8");
      out[f] = clip(text, Math.min(15_000, budget));
      budget -= out[f].length;
    } catch {
      /* deleted or too big: skip */
    }
  }
  return out;
}
const TESTFILE = /(__tests__|\.test\.|\.spec\.|(^|\/)tests?\/|e2e\/|\.snap$)/;

async function main() {
  /** @type {any[]} */
  const items = [];
  /** @type {Record<string, string>} */
  const diffs = {};
  /** @type {Record<string, string>} */
  const heads = {};
  for (const { repo, pr, missed } of PRS) {
    const p = gh(`repos/${repo}/pulls/${pr}`);
    const issueNo = Number((p.body || "").match(/(?:Closes|Fixes|Resolves) #(\d+)/i)?.[1]);
    const issue = gh(`repos/${repo}/issues/${issueNo}`);
    const outcomes = gh(`repos/${repo}/issues/${pr}/comments?per_page=100`).filter((/** @type {any} */ c) => c.body.includes("agent-outcome:review-loop"));
    const head = outcomes[0].body.match(/"head":"([0-9a-f]{40})"/)[1];
    const base = gh(`repos/${repo}/compare/${p.base.ref}...${head}`).merge_base_commit.sha;
    const d = diff(repo, base, head);
    diffs[`${repo}#${pr}`] = d;
    heads[`${repo}#${pr}`] = head;
    // The PR description at round 1 isn't kept; the final one is a stand-in (README.md says so).
    const reqs = bulletsUnder(issue.body, /Requirements/i).map((t, i) => ({ key: `R${i}`, text: t }));
    const ver = bulletsUnder(issue.body, /How to verify/i).map((t, i) => ({ key: `V${i}`, text: t }));
    for (const { key, text } of [...reqs, ...ver]) {
      const kind = kindOf(text);
      items.push({ repo, pr, issue: issueNo, issueTitle: issue.title, key, text, kind, label: missed.includes(key) ? "not_met" : kind === "process" || kind === "after_merge" ? "cant_tell" : "met", source: "real", body: p.body || "" });
    }
  }

  // Synthetic misses, to get enough of them:
  // 1. cross: a "change" requirement against another PR's diff from the same repo (plainly not met);
  // 2. no-tests: a requirement asking for a test, against its own diff with the test files removed.
  const keys = Object.keys(diffs);
  const synth = [];
  for (const it of items.filter((i) => i.source === "real" && i.kind === "change" && i.label === "met")) {
    const same = keys.filter((k) => k.startsWith(it.repo) && k !== `${it.repo}#${it.pr}`);
    const other = same[(it.pr + it.key.length) % same.length];
    if (other) synth.push({ ...it, source: "cross", label: "not_met", diffKey: other });
    if (/\btests?\b/i.test(it.text)) synth.push({ ...it, source: "no-tests", label: "not_met" });
  }
  const all = [...items, ...synth];

  const TEST = /(__tests__|\.test\.|\.spec\.|(^|\/)tests?\/|e2e\/)/;
  /** @param {any} it */
  const diffFor = (it) => {
    const d = diffs[it.diffKey ?? `${it.repo}#${it.pr}`] ?? "";
    if (it.source !== "no-tests") return d;
    return d
      .split(/^(?=diff --git )/m)
      .filter((s) => !TEST.test(s.split("\n")[0]))
      .join("");
  };

  const results = await pool(all, 6, async (it) => {
    const d = diffFor(it);
    const a = questions({ requirement: it.text, issueTitle: it.issueTitle, diff: d });
    const ra = await ask(a.state, a.q);
    const b = questions({ requirement: it.text, issueTitle: it.issueTitle, diff: d, body: it.source === "real" ? it.body : "" });
    const rb = await ask(b.state, { met: b.q.met });
    let metWithFiles = null;
    if (it.source === "real") {
      const c = questions({ requirement: it.text, issueTitle: it.issueTitle, diff: d, body: it.body });
      c.state.pr_diff = clip(d, 30_000);
      c.state.changed_files_at_head = filesAt(it.repo, heads[`${it.repo}#${it.pr}`], d);
      const q = { ...c.q.met, instructions: `${c.q.met.instructions} \`changed_files_at_head\` holds the full text of the changed files after the change: use it to check statements the requirement asks to stay accurate, even on lines the diff doesn't touch.` };
      metWithFiles = (await ask(c.state, { met: q })).answers.met.noul;
    }
    return {
      metWithFiles,
      repo: it.repo.split("/")[1],
      pr: it.pr,
      key: it.key,
      kind: it.kind,
      source: it.source,
      label: it.label,
      text: it.text.slice(0, 160),
      hunks: parseHunks(d).length,
      met: ra.answers.met.noul,
      verdict: ra.answers.verdict.choice,
      verdictP: ra.answers.verdict.probabilities,
      metWithBody: rb.answers.met.noul,
      tokens: ra.tokens,
    };
  });
  save(here, "results.json", results);

  // Scores: "not met" is the positive class, so the score is 1 - P(met).
  const judgeable = results.filter((r) => r.label !== "cant_tell");
  /** @param {(r: any) => boolean} f @param {"met" | "metWithBody"} field */
  const sets = (f, field) => {
    const rs = judgeable.filter(f);
    return { pos: rs.filter((r) => r.label === "not_met").map((r) => 1 - r[field]), neg: rs.filter((r) => r.label === "met").map((r) => 1 - r[field]) };
  };
  const lines = [];
  for (const [name, f] of /** @type {[string, (r: any) => boolean][]} */ ([
    ["all (real + synthetic)", () => true],
    ["real only", (r) => r.source === "real"],
    ["real misses + cross", (r) => r.source !== "no-tests"],
    ["real misses + no-tests", (r) => r.source !== "cross"],
  ])) {
    for (const field of /** @type {const} */ (["met", "metWithBody"])) {
      const { pos, neg } = sets(f, field);
      const ts = [0.5, 0.7, 0.85].map((t) => at(pos, neg, t)).map((x) => `≥${x.t}: recall ${pct(x.recall)}, false alarms ${pct(x.fpr)}`);
      lines.push(`${name} [${field}]: ${pos.length} not met vs ${neg.length} met, AUC ${auc(pos, neg).toFixed(2)}; ${ts.join("; ")}`);
    }
  }
  const real = results.filter((r) => r.source === "real");
  lines.push("", "Real items, by kind and label (verdict counts):");
  for (const kind of ["change", "invariant", "process", "after_merge"]) {
    for (const label of ["met", "not_met", "cant_tell"]) {
      const rs = real.filter((r) => r.kind === kind && r.label === label);
      if (!rs.length) continue;
      /** @type {Record<string, number>} */
      const v = {};
      for (const r of rs) v[r.verdict] = (v[r.verdict] ?? 0) + 1;
      lines.push(`  ${kind} / ${label}: ${rs.length} → ${JSON.stringify(v)}`);
    }
  }
  {
    const rs = judgeable.filter((r) => r.source === "real");
    const pos = rs.filter((r) => r.label === "not_met").map((r) => 1 - r.metWithFiles);
    const neg = rs.filter((r) => r.label === "met").map((r) => 1 - r.metWithFiles);
    const ts = [0.5, 0.7].map((t) => at(pos, neg, t)).map((x) => `≥${x.t}: recall ${pct(x.recall)}, false alarms ${pct(x.fpr)}`);
    lines.push(`real only [metWithFiles]: ${pos.length} not met vs ${neg.length} met, AUC ${auc(pos, neg).toFixed(2)}; ${ts.join("; ")}`);
  }
  lines.push("", "Real misses:");
  for (const r of real.filter((x) => x.label === "not_met")) lines.push(`  ${r.repo}#${r.pr} ${r.key}: P(met) ${r.met.toFixed(2)}, with body ${r.metWithBody.toFixed(2)}, with files ${r.metWithFiles?.toFixed(2)}, verdict ${r.verdict} — ${r.text.slice(0, 90)}`);
  lines.push("", "Lowest P(met) among real met items:");
  for (const r of real.filter((x) => x.label === "met").sort((x, y) => x.met - y.met).slice(0, 5)) lines.push(`  ${r.repo}#${r.pr} ${r.key}: ${r.met.toFixed(2)}, with files ${r.metWithFiles?.toFixed(2)} (${r.verdict}) — ${r.text.slice(0, 90)}`);
  const toks = results.map((r) => r.tokens).filter(Boolean);
  lines.push("", `Requests: ${results.length * 2}; median input tokens per request ${toks.sort((a, b) => a - b)[Math.floor(toks.length / 2)] ?? "cached"}`);
  save(here, "summary.txt", `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
}

await main();
