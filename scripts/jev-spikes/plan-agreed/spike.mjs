// Spike: can Jev tell when an issue-discuss-loop round has reached an agreed plan, so the
// discussion can hand off to a build without a person deciding? See README.md.
//
//   node scripts/jev-spikes/plan-agreed/spike.mjs
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ask, at, auc, clip, gh, pct, pool, save } from "../lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ISSUES = {
  "hifi-phil/umbraco-mcp-ops": [661, 612, 648, 649, 636, 610, 498, 608, 499, 345, 316, 94, 101, 135, 317, 116, 113, 655, 114, 137, 328, 125, 55, 48, 50],
  "hifi-phil/Ops-Test-Umbraco-Forms-MCP-Dev": [81, 74, 52],
};
const SIGN = "<!-- issue-discuss-loop -->";

/**
 * Labels each discuss round:
 * - `agreed`: the issue's last round, when `ai-ready` was added after it or the issue was later
 *   built (a PR closing it exists) — the person moved on to a build;
 * - `open`: a round a person answered and that was followed by another round.
 * Last rounds with no build after them are left out (abandoned or still going).
 */
function rounds() {
  /** @type {any[]} */
  const out = [];
  for (const [repo, nums] of Object.entries(ISSUES)) {
    for (const n of nums) {
      const issue = gh(`repos/${repo}/issues/${n}`);
      const comments = gh(`repos/${repo}/issues/${n}/comments?per_page=100`);
      const events = gh(`repos/${repo}/issues/${n}/events?per_page=100`);
      const signed = comments.filter((/** @type {any} */ c) => c.body.includes(SIGN) && !c.body.includes("issue-discuss-loop:capped"));
      if (!signed.length) continue;
      const last = signed[signed.length - 1];
      const readyAfter = events.some((/** @type {any} */ e) => e.event === "labeled" && e.label?.name === "ai-ready" && e.created_at > last.created_at);
      const builtAfter = events.some((/** @type {any} */ e) => (e.event === "cross-referenced" || e.event === "referenced" || e.event === "connected") && e.created_at > last.created_at);
      signed.forEach((/** @type {any} */ c, /** @type {number} */ i) => {
        const isLast = i === signed.length - 1;
        const humanAfter = comments.some((/** @type {any} */ h) => !h.body.includes(SIGN) && h.created_at > c.created_at && (isLast || h.created_at < signed[i + 1].created_at));
        let label = null;
        if (!isLast && humanAfter) label = "open";
        if (isLast && (readyAfter || builtAfter)) label = "agreed";
        if (label) out.push({ repo, issue: n, title: issue.title, round: i + 1, of: signed.length, label, why: isLast ? (readyAfter ? "ai-ready after" : "referenced after") : "answered, then another round", body: c.body });
      });
    }
  }
  return out;
}

async function main() {
  const rs = rounds();
  const results = await pool(rs, 6, async (r) => {
    const res = await ask(
      { issue_title: r.title, agent_comment: clip(r.body.replace(SIGN, ""), 20_000) },
      {
        agreed: {
          type: "noul",
          instructions:
            "`agent_comment` is an AI agent's latest message in a discussion with a person about the GitHub issue `issue_title`, aimed at agreeing a plan before the work is built. Does the message show the plan is agreed and ready to build: it asks the person nothing that needs an answer first, and it doesn't propose changes the person hasn't accepted yet?",
          criteria: {
            true: "No open question or unaccepted proposal; the work can start.",
            false: "The message asks the person something, or proposes something they still need to accept.",
          },
        },
        asks: { type: "noul", instructions: "`agent_comment` asks the person at least one question they need to answer." },
      },
    );
    return { repo: r.repo.split("/")[1], issue: r.issue, round: `${r.round}/${r.of}`, label: r.label, why: r.why, agreed: res.answers.agreed.noul, asks: res.answers.asks.noul, tokens: res.tokens, start: r.body.slice(0, 120).replace(/\s+/g, " ") };
  });
  save(here, "results.json", results);
  const pos = results.filter((r) => r.label === "agreed");
  const neg = results.filter((r) => r.label === "open");
  const lines = [
    `${pos.length} agreed rounds vs ${neg.length} open rounds, from ${new Set(results.map((r) => r.repo + r.issue)).size} issues`,
    `agreed: AUC ${auc(pos.map((r) => r.agreed), neg.map((r) => r.agreed)).toFixed(2)}; ${[0.5, 0.7, 0.85].map((t) => at(pos.map((r) => r.agreed), neg.map((r) => r.agreed), t)).map((x) => `≥${x.t}: ${pct(x.recall)} of agreed, ${pct(x.fpr)} of open`).join("; ")}`,
    `1 - asks: AUC ${auc(pos.map((r) => 1 - r.asks), neg.map((r) => 1 - r.asks)).toFixed(2)}`,
    "",
    "Agreed rounds Jev scored lowest:",
    ...pos.sort((a, b) => a.agreed - b.agreed).slice(0, 4).map((r) => `  ${r.repo}#${r.issue} ${r.round} ${r.agreed.toFixed(2)} (${r.why}): ${r.start}`),
    "Open rounds Jev scored highest:",
    ...neg.sort((a, b) => b.agreed - a.agreed).slice(0, 4).map((r) => `  ${r.repo}#${r.issue} ${r.round} ${r.agreed.toFixed(2)}: ${r.start}`),
  ];
  save(here, "summary.txt", `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
}

await main();
