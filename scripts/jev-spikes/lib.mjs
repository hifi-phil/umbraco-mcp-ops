// Shared helpers for the Jev-in-the-loops spikes (README.md): a cached Jev client, GitHub reads
// through `gh api`, diff parsing and scoring. Spikes send public-repo text (issues, PR diffs,
// review comments) to api.typesafe.ai, under the 16-12-2026 decision for public repos only.
//
// The key: TYPESAFE_API_KEY, or TYPESAFE_API (the routine environment's name), from the
// environment or the gitignored `.env` at the root of this checkout or of the main repo.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const MODEL = process.env.JEV_MODEL || "jev-latest";

const git = (/** @type {string[]} */ ...a) => execFileSync("git", ["-C", here, ...a], { encoding: "utf8" }).trim();
export const ROOT = git("rev-parse", "--show-toplevel");
const CACHE = join(ROOT, ".eval-cache", "jev-spikes");

/** The API key, from the environment or a `.env`; exits with a message when there's none. */
export function key() {
  const pick = () => process.env.TYPESAFE_API_KEY || process.env.TYPESAFE_API;
  if (!pick()) {
    const roots = [ROOT, dirname(git("rev-parse", "--path-format=absolute", "--git-common-dir"))];
    const env = roots.map((r) => join(r, ".env")).find(existsSync);
    if (env) process.loadEnvFile(env);
  }
  const k = pick();
  if (!k) {
    console.error("No TypeSafe key: set TYPESAFE_API_KEY (or TYPESAFE_API), or put it in the repo's .env.");
    process.exit(2);
  }
  return k;
}

/**
 * One Jev request, cached on disk by its exact body, retried on 429 and 5xx.
 * @param {object} state @param {object} questions @param {{ longContext?: boolean }} [opts]
 * @returns {Promise<{ answers: Record<string, any>, tokens: number, cached: boolean }>}
 */
export async function ask(state, questions, opts = {}) {
  const body = JSON.stringify({ model: MODEL, state, questions });
  const file = join(CACHE, `${createHash("sha256").update(body).digest("hex").slice(0, 24)}.json`);
  if (existsSync(file)) return { ...JSON.parse(readFileSync(file, "utf8")), cached: true };
  /** @type {Record<string, string>} */
  const headers = { Authorization: `Bearer ${key()}`, "Content-Type": "application/json" };
  if (opts.longContext) headers["TypeSafe-Danger-Zone-Long-Context"] = "true";
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(ENDPOINT, { method: "POST", headers, body });
    if (res.ok) {
      const json = await res.json();
      const out = { answers: json.answers, tokens: json.usage?.input_tokens ?? 0 };
      mkdirSync(CACHE, { recursive: true });
      writeFileSync(file, JSON.stringify(out));
      return { ...out, cached: false };
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt + Math.random() * 250));
      continue;
    }
    throw new Error(`Jev ${res.status}: ${(await res.text()).slice(0, 400)}`);
  }
}

/**
 * Runs `fn` over `items`, `n` at a time, keeping order.
 * @template T, U @param {T[]} items @param {number} n @param {(item: T, i: number) => Promise<U>} fn
 * @returns {Promise<U[]>}
 */
export async function pool(items, n, fn) {
  /** @type {U[]} */
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(/** @type {T} */ (items[k]), k);
      }
    }),
  );
  return out;
}

/** `gh api` JSON, cached on disk (GitHub history doesn't change). @param {string} path @param {string[]} [extra] */
export function gh(path, extra = []) {
  const file = join(CACHE, "gh", `${createHash("sha256").update(path + extra.join(" ")).digest("hex").slice(0, 24)}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const out = execFileSync("gh", ["api", path, ...extra], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out);
  return JSON.parse(out);
}

/** A raw diff between two commits of a repo, cached. @param {string} repo @param {string} base @param {string} head */
export function diff(repo, base, head) {
  const file = join(CACHE, "gh", `diff-${createHash("sha256").update(`${repo}${base}${head}`).digest("hex").slice(0, 24)}.diff`);
  if (existsSync(file)) return readFileSync(file, "utf8");
  const out = execFileSync("gh", ["api", `repos/${repo}/compare/${base}...${head}`, "-H", "Accept: application/vnd.github.diff"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out);
  return out;
}

/** @param {string} s @param {number} n */
export const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n[... truncated ${s.length - n} chars]` : s);

const SKIP = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$|\.(png|jpe?g|gif|svg|ico|zip|snap)$/;

/** @typedef {{ id: string, file: string, diff: string, start: number, count: number }} Hunk */
/** The hunks of a unified diff. @param {string} text @param {number} [cap] @returns {Hunk[]} */
export function parseHunks(text, cap = 12_000) {
  /** @type {Hunk[]} */
  const hunks = [];
  for (const section of text.split(/^diff --git /m).slice(1)) {
    const file = section.match(/^\+\+\+ b\/(.+)$/m)?.[1] ?? section.match(/^--- a\/(.+)$/m)?.[1];
    if (!file || SKIP.test(file) || /^Binary files/m.test(section)) continue;
    section
      .split(/^(?=@@ )/m)
      .slice(1)
      .forEach((d, i) => {
        const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(d);
        hunks.push({ id: `${file}#${i + 1}`, file, diff: clip(d.trimEnd(), cap), start: Number(m?.[1] ?? 0), count: m?.[2] === undefined ? 1 : Number(m[2]) });
      });
  }
  return hunks;
}

/** The bullet lines under a markdown heading (`## <name>`), nested bullets joined to their parent. @param {string} body @param {RegExp} heading */
export function bulletsUnder(body, heading) {
  const lines = body.replace(/\r/g, "").split("\n");
  const start = lines.findIndex((l) => /^#{2,3}\s/.test(l) && heading.test(l));
  if (start < 0) return [];
  /** @type {string[]} */
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,3}\s/.test(l)) break;
    if (/^- /.test(l)) out.push(l.slice(2).trim());
    else if (/^\s+- /.test(l) && out.length) out[out.length - 1] += ` ${l.trim()}`;
    else if (l.trim() && out.length && !/^\s*$/.test(l)) out[out.length - 1] += ` ${l.trim()}`;
  }
  return out;
}

/**
 * Area under the ROC curve: the chance a random positive scores above a random negative.
 * @param {number[]} pos @param {number[]} neg
 */
export function auc(pos, neg) {
  if (!pos.length || !neg.length) return NaN;
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

/** Recall and false-positive rate at threshold `t` (score >= t flags). @param {number[]} pos @param {number[]} neg @param {number} t */
export const at = (pos, neg, t) => ({
  t,
  recall: pos.filter((p) => p >= t).length / (pos.length || 1),
  fpr: neg.filter((n) => n >= t).length / (neg.length || 1),
});

/** @param {number} x */
export const pct = (x) => `${Math.round(x * 100)}%`;

/** Writes a spike's results next to it. @param {string} dir @param {string} name @param {unknown} data */
export function save(dir, name, data) {
  writeFileSync(join(dir, name), typeof data === "string" ? data : `${JSON.stringify(data, null, 2)}\n`);
}
