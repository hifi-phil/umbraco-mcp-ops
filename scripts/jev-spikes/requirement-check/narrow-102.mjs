// The narrow-question follow-up in README.md: an agent quotes the statement and its evidence,
// and Jev judges only that claim. Forms #102's round-1 head vs its reworked head.
//
//   node scripts/jev-spikes/requirement-check/narrow-102.mjs
import { ask, gh } from "../lib.mjs";

const R = "hifi-phil/Ops-Test-Umbraco-Forms-MCP-Dev";
const heads = gh(`repos/${R}/issues/102/comments?per_page=100`)
  .filter((/** @type {any} */ c) => c.body.includes("agent-outcome:review-loop"))
  .map((/** @type {any} */ c) => c.body.match(/"head":"([0-9a-f]{40})"/)[1]);
/** @param {string} f @param {string} ref */
const at = (f, ref) => Buffer.from(gh(`repos/${R}/contents/${f}?ref=${ref}`).content, "base64").toString("utf8");

for (const sha of heads) {
  const md = at("CLAUDE.md", sha).split("\n");
  const i = md.findIndex((x) => /test:all/.test(x));
  const lines = md.slice(Math.max(0, i - 1), i + 2).join("\n");
  const r = await ask(
    {
      doc_lines: lines,
      package_json_scripts: JSON.parse(at("package.json", sha)).scripts,
      fact: "`npm run test` runs the jest suite: integration tests that need the demo site running, or mocks with USE_MOCK_API=true. There are no separate unit tests.",
    },
    { accurate: { type: "noul", instructions: "Every statement in `doc_lines` about what the `test:all` script runs is accurate, given `package_json_scripts` and `fact`." } },
  );
  console.log(`${sha.slice(0, 7)} P(accurate) ${r.answers.accurate.noul} | ${lines.replace(/\n/g, " / ")}`);
}
