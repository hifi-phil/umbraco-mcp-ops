// Jev (TypeSafe System One) triage of a change, hunk by hunk: which hunks deserve a full review
// by a reasoning model. Phase 4 of docs/agent-orchestration/20-review-pipeline.md, built from the
// prototype on feat/jev-pr-review-prototype. Tier 0 fixed questions on every hunk (with the
// speculative follow-ups in the same request), Tier 1 follow-ups chosen by policy.mjs, then
// policy.mjs's judge() says which hunks to escalate. Sends diff hunks (and, for re-asks, the
// file after the change) to api.typesafe.ai: only for public repos.
import { TIER0, TIER0_SPECULATIVE, testsCoverContract, reaskWithFile, whichGoal } from "./questions.mjs";
import { planFollowups, judge } from "./policy.mjs";

export const MODEL = process.env.JEV_MODEL || "jev-latest";
const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
// Jev takes about 32k tokens of state plus question; chars/3 is a safe estimate for code.
const CAP = { hunk: 40_000, file: 40_000, tests: 30_000, body: 6_000 };
const SKIP = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$|\.(png|jpe?g|gif|svg|ico|zip)$/;
export const TEST = /(__tests__|\.test\.|\.spec\.|(^|\/)tests?\/|(^|\/)evals?\/)/;

/** @typedef {{ id: string, file: string, diff: string, start: number, count: number }} Hunk */
/** @typedef {{ title: string, body: string, diff: string, fileAt?: (path: string) => string | null }} Change */

/** @param {string} s @param {number} n */
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n[... truncated ${s.length - n} chars]` : s);

/** The hunks of a unified diff, with each one's new-file line range. @param {string} text @returns {Hunk[]} */
export function parseHunks(text) {
  /** @type {Hunk[]} */
  const hunks = [];
  for (const section of text.split(/^diff --git /m).slice(1)) {
    const file = section.match(/^\+\+\+ b\/(.+)$/m)?.[1] ?? section.match(/^--- a\/(.+)$/m)?.[1];
    if (!file || SKIP.test(file) || /^Binary files/m.test(section)) continue;
    section.split(/^(?=@@ )/m).slice(1).forEach((d, i) => {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(d);
      hunks.push({ id: `${file}#${i + 1}`, file, diff: clip(d.trimEnd(), CAP.hunk), start: Number(m?.[1] ?? 0), count: m?.[2] === undefined ? 1 : Number(m[2]) });
    });
  }
  return hunks;
}

/** One Jev request, retried on 429 and 5xx. @param {object} state @param {object} questions */
export async function ask(state, questions) {
  const body = JSON.stringify({ model: MODEL, state, questions });
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "Content-Type": "application/json" },
      body,
    });
    if (res.ok) {
      const json = await res.json();
      return { answers: json.answers, tokens: json.usage?.input_tokens ?? 0 };
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt + Math.random() * 250));
      continue;
    }
    throw new Error(`Jev ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

/**
 * @template T, U
 * @param {T[]} items @param {number} n @param {(item: T) => Promise<U>} fn @returns {Promise<U[]>}
 */
export async function pool(items, n, fn) {
  /** @type {U[]} */
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(/** @type {T} */ (items[k]));
      }
    }),
  );
  return out;
}

/**
 * Jev's answers for every hunk of a change: Tier 0, the speculative follow-ups, and the Tier 1
 * rounds policy.mjs plans. Judging is separate (judgeAll), so thresholds can be tuned on saved
 * answers without asking Jev again.
 * @param {Change} change
 */
export async function askAll(change) {
  const hunks = parseHunks(change.diff);
  /** @type {Hunk[]} */
  const testHunks = [];
  let testChars = 0;
  for (const h of hunks.filter((h) => TEST.test(h.file))) {
    if ((testChars += h.diff.length) > CAP.tests) break;
    testHunks.push(h);
  }
  const bullets = (change.body || "")
    .split("\n")
    .map((l) => l.match(/^\s*(?:[-*]|\d+[.)])\s+(.{8,})$/)?.[1]?.trim())
    .filter(/** @returns {b is string} */ (b) => Boolean(b))
    .slice(0, 20);
  const pr = { title: change.title, body: clip(change.body || "", CAP.body) };
  let tokens = 0;
  let requests = 0;

  const results = await pool(hunks, 6, async (h) => {
    const base = { pr, hunk: { file: h.file, diff: h.diff } };
    const t0 = await ask(base, { ...TIER0, ...TIER0_SPECULATIVE });
    tokens += t0.tokens;
    requests++;
    const a = t0.answers;
    const ctx = { testHunks: testHunks.filter((t) => t.id !== h.id), bullets, canFetchFile: Boolean(change.fileAt) };
    const plan = planFollowups(a, ctx);
    /** @type {Record<string, any>} */
    const followups = {};
    for (const p of plan) {
      /** @type {{ state: object, questions: object } | undefined} */
      let req;
      if (p.kind === "tests_cover") req = testsCoverContract(base, ctx.testHunks);
      if (p.kind === "which_goal") req = whichGoal(base, bullets);
      if (p.kind === "reask_with_file") {
        const text = change.fileAt?.(h.file);
        if (text) req = reaskWithFile(base, clip(text, CAP.file), p.ids);
      }
      if (!req) continue;
      const r = await ask(req.state, req.questions);
      tokens += r.tokens;
      requests++;
      // Re-asked Tier 0 answers replace the originals; the rest are Tier 1 answers.
      for (const [id, v] of Object.entries(r.answers)) (/** @type {Record<string, unknown>} */ (TIER0)[id] ? a : followups)[id] = v;
    }
    return { hunk: h.id, file: h.file, start: h.start, count: h.count, test: TEST.test(h.file), answers: a, followups, plan: plan.map((p) => p.kind) };
  });
  return { hunks: results, testHunkIds: testHunks.map((t) => t.id), bullets: bullets.length, tokens, requests };
}

/**
 * Which hunks to escalate, from saved answers. @param {Awaited<ReturnType<typeof askAll>>} asked
 */
export function judgeAll(asked) {
  return asked.hunks.map((r) => {
    const ctx = { testHunks: asked.testHunkIds.filter((id) => id !== r.hunk), bullets: [], canFetchFile: false };
    return { ...r, ...judge(r.answers, r.followups, ctx) };
  });
}
