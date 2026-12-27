// Spike: can Jev do review-loop's Step 2 triage of candidate findings? (README.md)
// 1. Triage: a Choice finding / note / out_of_scope per item, two Nouls (in scope, matters), and
//    the old evals/review/jev.mjs kind -> finding/minor rule, against the review's own placement.
// 2. Repeats: a Noul per (earlier, later) finding pair on the same PR, against hand labels.
// Data: data/items.json, data/issues.json, data/pairs.json from collect.mjs; data/repeat-labels.json
// by hand. Every Jev call is cached (lib.ask), so a re-run costs nothing.
// Usage: node spike.mjs [--per-label 150]
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ask, pool, auc, at, pct, save } from "../lib.mjs";
import { kindRequest, isInstructions, FINDING_KINDS } from "../../../plugins/mcp-issue-loop/evals/review/jev.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DATA = join(here, "data");
const read = (/** @type {string} */ f) => JSON.parse(readFileSync(join(DATA, f), "utf8"));
const PER_LABEL = Number(process.argv[process.argv.indexOf("--per-label") + 1]) || 150;
const LABELS = /** @type {const} */ (["finding", "note", "out_of_scope"]);

/** @typedef {{ id: string, repo: string, pr: number, issue: number|null, round: number, label: typeof LABELS[number], file: string, line: number|null, text: string }} Item */

// ---- Questions -------------------------------------------------------------------------------

const TRIAGE = {
  type: "choice",
  instructions:
    "A code reviewer raised `item` about `file` while reviewing a pull request. The pull request closes an issue whose agreed requirements are `issue_requirements`; `issue_out_of_scope` lists what the issue excludes and `issue_situations` the situations it must handle. `file_is_agent_instructions` says whether an AI agent reads that file as instructions. Sort the item the way the review's rules do.",
  criteria: {
    finding:
      "A real finding: the pull request's own change is wrong or unsafe (a logic bug, bad error handling, a regression, a security hole, a missing or hollow test for new behaviour), or text an AI agent follows as instructions is wrong, stale, ambiguous or contradictory, or the issue's requirements explicitly ask for it.",
    note:
      "A minor note: all it concerns is a code comment, README or other doc that no code or agent instruction depends on, or naming, wording or formatting with no effect on behaviour, or an optional nice-to-have such as an extra log line or an extra test of behaviour that already worked.",
    out_of_scope:
      "Out of scope: it asks for behaviour or a change the issue didn't ask for, or that `issue_out_of_scope` excludes, rather than saying the pull request's own change is wrong.",
  },
};

const IN_SCOPE = {
  type: "noul",
  instructions:
    "The `item` stays inside what the issue asked for: it either says the pull request's own change is wrong or unsafe, or asks for something `issue_requirements` covers. False when it asks for behaviour the issue didn't ask for or that `issue_out_of_scope` excludes.",
};

const MATTERS = {
  type: "noul",
  instructions:
    "The `item` concerns what runs or what an AI agent is told to do: a logic bug, error handling, security, a missing or hollow test for new behaviour, or wrong, stale or ambiguous text in a file an agent follows as instructions (see `file_is_agent_instructions`). False when all it concerns is a comment or doc nothing depends on, or naming, wording or formatting.",
};

const SAME_PROBLEM = {
  type: "noul",
  instructions:
    "Two findings from review rounds of the same pull request: `earlier_finding` (on `earlier_file`) from an earlier round, and `later_finding` (on `later_file`) from a later round, after the author tried to fix the earlier ones. The `later_finding` describes the same problem as `earlier_finding`: the same failure in the same behaviour, including saying the earlier fix doesn't work or the same failure still gets through another branch or place. False when it is a different problem, even in the same file, or a new problem the earlier fix introduced.",
};

/** @param {Item} it @param {Record<string, any>} issues */
const triageState = (it, issues) => {
  const iss = issues[`${it.repo}#${it.issue}`];
  return {
    item: it.text,
    file: it.line ? `${it.file}:${it.line}` : it.file || "(not named)",
    file_is_agent_instructions: isInstructions(it.file),
    issue_requirements: iss.requirements,
    issue_out_of_scope: iss.out_of_scope,
    issue_situations: iss.situations,
  };
};

// ---- Data ------------------------------------------------------------------------------------

/** @type {Item[]} */
const all = read("items.json");
const issues = read("issues.json");
let seed = 42;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
/** @type {Item[]} */
const items = LABELS.flatMap((l) =>
  all
    .filter((i) => i.label === l && i.issue && issues[`${i.repo}#${i.issue}`])
    .map((i) => /** @type {[number, Item]} */ ([rnd(), i]))
    .sort((a, b) => a[0] - b[0])
    .slice(0, PER_LABEL)
    .map((x) => x[1]),
);

// ---- Run -------------------------------------------------------------------------------------

const triaged = await pool(items, 6, async (it) => {
  const r = await ask(triageState(it, issues), { triage: TRIAGE, in_scope: IN_SCOPE, matters: MATTERS });
  const kr = kindRequest(it.line ? `\`${it.file}:${it.line}\` ${it.text}` : it.text);
  const k = await ask(kr.state, kr.questions);
  return {
    id: it.id, label: it.label, file: it.file, text: it.text,
    choice: r.answers.triage.choice, probs: r.answers.triage.probabilities,
    inScope: r.answers.in_scope.noul, matters: r.answers.matters.noul,
    kind: k.answers.kind.choice, kindConf: k.answers.kind.confidence,
    tokens: r.tokens, kindTokens: k.tokens,
  };
});

const byId = Object.fromEntries(all.map((i) => [i.id, i]));
const byIdRound = (/** @type {string} */ id) => byId[id].round;
/** @type {{ key: string, stratum: string, settledEarlier: string|null, repeat: number }[]} */
const labels = read("repeat-labels.json");
const paired = await pool(labels, 6, async (p) => {
  const [l, e] = p.key.split("~");
  const a = byId[l], b = byId[e];
  const r = await ask(
    { earlier_finding: b.text, earlier_file: `${b.file}:${b.line ?? ""}`, later_finding: a.text, later_file: `${a.file}:${a.line ?? ""}` },
    { same_problem: SAME_PROBLEM },
  );
  return { ...p, p: r.answers.same_problem.noul, tokens: r.tokens, earlier: b.text.slice(0, 220), later: a.text.slice(0, 220) };
});

// ---- Score -----------------------------------------------------------------------------------

/** @param {string[]} truth @param {string[]} pred @param {readonly string[]} cls */
function confusion(truth, pred, cls) {
  /** @type {Record<string, Record<string, number>>} */
  const m = Object.fromEntries(cls.map((t) => [t, Object.fromEntries(cls.map((p) => [p, 0]))]));
  truth.forEach((t, i) => { if (m[t] && pred[i] in m[t]) m[t][pred[i]]++; });
  const acc = truth.filter((t, i) => t === pred[i]).length / truth.length;
  return { rows_truth_cols_pred: m, accuracy: +acc.toFixed(3), n: truth.length };
}

const T = triaged;
const choiceCM = confusion(T.map((t) => t.label), T.map((t) => t.choice), LABELS);
const choiceAuc = Object.fromEntries(LABELS.map((l) => [l, +auc(T.filter((t) => t.label === l).map((t) => t.probs[l]), T.filter((t) => t.label !== l).map((t) => t.probs[l])).toFixed(3)]));

// Two Nouls combined: out of scope below 0.5 in_scope, else finding when matters >= 0.5.
const nounPred = T.map((t) => (t.inScope < 0.5 ? "out_of_scope" : t.matters >= 0.5 ? "finding" : "note"));
const nounCM = confusion(T.map((t) => t.label), nounPred, LABELS);
const inScopeAuc = +auc(T.filter((t) => t.label !== "out_of_scope").map((t) => t.inScope), T.filter((t) => t.label === "out_of_scope").map((t) => t.inScope)).toFixed(3);
const mattersAuc = +auc(T.filter((t) => t.label === "finding").map((t) => t.matters), T.filter((t) => t.label === "note").map((t) => t.matters)).toFixed(3);
const choiceFindingVsNoteAuc = +auc(T.filter((t) => t.label === "finding").map((t) => t.probs.finding), T.filter((t) => t.label === "note").map((t) => t.probs.finding)).toFixed(3);

// Old kind rule: finding / minor. Compared on finding vs note items; out-of-scope items shown apart.
const kindPred = T.map((t) => (FINDING_KINDS.has(t.kind) ? "finding" : "note"));
const kindCM = confusion(T.filter((t) => t.label !== "out_of_scope").map((t) => t.label), kindPred.filter((_, i) => T[i].label !== "out_of_scope"), ["finding", "note"]);
const kindOnOos = T.filter((t) => t.label === "out_of_scope").reduce((m, t) => ({ ...m, [t.kind]: (m[t.kind] ?? 0) + 1 }), /** @type {Record<string, number>} */ ({}));
/** @type {Record<string, Record<string, number>>} */
const kindByLabel = {};
for (const t of T) (kindByLabel[t.label] ??= {})[t.kind] = (kindByLabel[t.label][t.kind] ?? 0) + 1;

// What share of the triage Jev could decide alone: top probability >= cut.
const confident = [0.8, 0.9, 0.95, 0.99].map((cut) => {
  const d = T.filter((t) => Math.max(...Object.values(t.probs)) >= cut);
  /** @type {Record<string, { decided: number, right: number }>} */
  const per = {};
  for (const t of d) { const p = (per[t.choice] ??= { decided: 0, right: 0 }); p.decided++; if (t.choice === t.label) p.right++; }
  return { cut, decided: d.length, share: +(d.length / T.length).toFixed(3), accuracy: +(d.filter((t) => t.choice === t.label).length / (d.length || 1)).toFixed(3), byPredicted: per };
});
// The safe one-way use: Jev only clears items it calls note/out_of_scope at high probability; everything else goes to the model.
const dropOnly = [0.9, 0.95, 0.99].map((cut) => {
  const d = T.filter((t) => t.choice !== "finding" && t.probs[t.choice] >= cut);
  return { cut, cleared: d.length, share: +(d.length / T.length).toFixed(3), findingsWronglyCleared: d.filter((t) => t.label === "finding").length, ofFindings: T.filter((t) => t.label === "finding").length };
});

// Clearing by a low finding probability instead of the arg-max (the Choice leans to `finding`).
const clearByFindingProb = [0.05, 0.1, 0.2, 0.3, 0.4, 0.5].map((t) => {
  const d = T.filter((x) => x.probs.finding <= t);
  return { t, cleared: d.length, share: +(d.length / T.length).toFixed(3), notesOrOos: d.filter((x) => x.label !== "finding").length, findingsLost: d.filter((x) => x.label === "finding").length };
});
const byRound = [1, 2].map((r) => {
  const pick = (/** @type {string} */ l) => T.filter((x) => x.label === l && (r === 1 ? byIdRound(x.id) === 1 : byIdRound(x.id) > 1)).map((x) => x.probs.finding);
  return { round: r === 1 ? "1" : "2+", findingVsNoteAuc: +auc(pick("finding"), pick("note")).toFixed(3) };
});

const P = paired.map((p) => ({ ...p, laterFull: byId[p.key.split("~")[0]].text }));
// Re-raises the reviewer itself marks ("Still open", "Earlier finding still open") are allowed by
// the rules; the repeats that matter are the unmarked ones.
const marked = (/** @type {string} */ t) => /^(earlier finding )?still open/i.test(t.trim());
const unmarked = P.filter((p) => !marked(p.laterFull));
const unmarkedAuc = +auc(unmarked.filter((p) => p.repeat).map((p) => p.p), unmarked.filter((p) => !p.repeat).map((p) => p.p)).toFixed(3);
const pos = P.filter((p) => p.repeat).map((p) => p.p), neg = P.filter((p) => !p.repeat).map((p) => p.p);
const randomSet = P.filter((p) => p.stratum !== "similar");
const repeats = {
  n: P.length, positives: pos.length,
  auc_all: +auc(pos, neg).toFixed(3),
  auc_random_same_file: +auc(randomSet.filter((p) => p.repeat).map((p) => p.p), randomSet.filter((p) => !p.repeat).map((p) => p.p)).toFixed(3),
  auc_unmarked: unmarkedAuc, unmarked_positives: unmarked.filter((p) => p.repeat).length,
  auc_similar_only: +auc(P.filter((p) => p.stratum === "similar" && p.repeat).map((p) => p.p), P.filter((p) => p.stratum === "similar" && !p.repeat).map((p) => p.p)).toFixed(3),
  thresholds: [0.3, 0.5, 0.7, 0.9].map((t) => at(pos, neg, t)),
  confident: { below_0_1: P.filter((p) => p.p <= 0.1).length, above_0_9: P.filter((p) => p.p >= 0.9).length, wrong_below_0_1: P.filter((p) => p.p <= 0.1 && p.repeat).length, wrong_above_0_9: P.filter((p) => p.p >= 0.9 && !p.repeat).length },
};

const mean = (/** @type {number[]} */ a) => Math.round(a.reduce((s, x) => s + x, 0) / (a.length || 1));
const results = {
  date: new Date().toISOString().slice(0, 10),
  data: {
    items: T.length, byLabel: Object.fromEntries(LABELS.map((l) => [l, T.filter((t) => t.label === l).length])),
    poolBeforeSampling: Object.fromEntries(LABELS.map((l) => [l, all.filter((i) => i.label === l).length])),
    pairsLabelled: P.length,
  },
  triage: {
    choice: { confusion: choiceCM, aucOneVsRest: choiceAuc, findingVsNoteAuc: choiceFindingVsNoteAuc },
    nouls: { inScopeAuc, mattersAuc, combined: nounCM },
    oldKindRule: { confusion: kindCM, kindsOnOutOfScope: kindOnOos, kindByLabel },
    confident, dropOnly, clearByFindingProb, byRound,
  },
  repeats,
  tokens: { triagePerItem: mean(T.map((t) => t.tokens)), kindPerItem: mean(T.map((t) => t.kindTokens)), pairPerPair: mean(P.map((p) => p.tokens)) },
};
save(here, "results.json", results);
save(DATA, "predictions.json", { triaged: T, paired: P.map(({ laterFull, ...p }) => p) });

console.log(JSON.stringify({ ...results, triage: { ...results.triage, oldKindRule: { confusion: kindCM, kindsOnOutOfScope: kindOnOos } } }, null, 1));
for (const p of [...P].sort((a, b) => Math.abs(b.p - b.repeat) - Math.abs(a.p - a.repeat)).slice(0, 6)) console.log(`pair miss repeat=${p.repeat} p=${p.p}\n  E: ${p.earlier}\n  L: ${p.later}`);
console.log(`(${pct(choiceCM.accuracy)} triage accuracy)`);
