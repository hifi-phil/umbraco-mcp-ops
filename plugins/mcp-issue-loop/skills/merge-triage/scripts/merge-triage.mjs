#!/usr/bin/env node
// triage: a PR's blast-radius tier, a (riskiest) to d (least risky). It says how far the damage
// spreads if the change is wrong, not how likely it is to be wrong: the review judged that.
// Fixed rules decide first, from paths and package manifests. Jev (TypeSafe System One) answers
// the questions paths can't. Jev can only raise a tier, never lower one, and nothing lowers a
// floor file (a guardrail).
//
//   a  guardrails (CI, hooks, permissions, infra) and core code everything uses; runtime
//      dependency majors, additions and removals
//   b  one feature's code (an MCP tool, a loop skill); runtime minor or patch; a test change that
//      weakens a test
//   c  tests only
//   d  dev dependencies, docs, repo metadata
//
// Usage: node merge-triage.mjs --repo <owner/repo> --pr <n> [--out <file>]
// Prints one line for the work log and writes the full result to --out (default
// /tmp/merge-triage.json). Off switch: JEV_CHECK=off skips Jev, so the rules alone decide.
// Fails safe: anything it can't read rates tier a. Usage errors exit 2, everything else exits 0.
// Sends diff text to api.typesafe.ai, so Jev runs only on public repos.
import { execFileSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { clip, isPublic, typesafeJudge, findKey } from "../../jev-check/scripts/jev-check.mjs";

/** @typedef {"a" | "b" | "c" | "d"} Tier */
/** @typedef {{ filename: string, status?: string, additions?: number, deletions?: number, patch?: string }} PrFile */
/** @typedef {{ path: string, tier: Tier | null, why: string, floor?: boolean, kind: string, source: "rules" | "jev" }} FileTier */

/** @type {readonly Tier[]} */
export const TIERS = ["a", "b", "c", "d"];
/** @param {Tier} x @param {Tier} y @returns {Tier} */
export const riskier = (x, y) => (TIERS.indexOf(x) <= TIERS.indexOf(y) ? x : y);

// A test change rated weakening: tier b. 0.2, not 0.5: on the 27-12-2026 holdout every
// non-weakening test PR scored at most 0.15, and 0.5 missed half the weakening ones.
export const WEAKENS_AT = 0.2;
export const SHARED_AT = 0.5; // a feature file rated shared beyond its feature: tier a
export const PATCH_CAP = 12_000;

// Guardrails: tier a whatever the change, and nothing can lower them. Only this script holds the
// list: the orchestrator takes the tier as reported.
export const FLOOR = [
  /^\.github\/workflows\//,
  /(^|\/)azure-pipelines[^/]*\.ya?ml$|^build\/[^/]*\.ya?ml$|^\.gitlab-ci\.yml$/,
  /^\.github\/(CODEOWNERS|dependabot\.ya?ml)$/,
  /(^|\/)hooks\//,
  /(^|\/)settings(\.local)?\.json$/,
  /^scripts\/(cloud-skill-sync|label-write-guard)\//,
  /(^|\/)terraform\/|\.tf(vars)?$/,
  /(^|\/)wrangler\.toml$/,
  /(^|\/)\.env(\.|$)/,
  /^plugins\/(agent-outcomes|loop-dispatch)\//,
  /(^|\/)\.gitleaks\.toml$/,
  /^\.github\/scripts\//,
];

/** @type {{ re: RegExp, tier: Tier, kind: string, why: string }[]} */
/**
 * Path rules, first match wins.
 * @type {{ re: RegExp, tier: Tier, kind: string, why: string }[]}
 */
export const RULES = [
  // Core first where a test-looking name sits in shipped code: the e2e harness gates releases,
  // and a package's src/evals ships (MCP-Base #403, umbraco-mcp-ops #230).
  { re: /^e2e\//, tier: "a", kind: "core", why: "the e2e harness that gates releases" },
  { re: /^packages\/[^/]+\/src\/(?!(.*\/)?__tests__\/)(?!.*\.(test|spec)\.[cm]?[jt]sx?$)/, tier: "a", kind: "core", why: "a published package's source" },
  // CLAUDE.md / AGENTS.md skip the test rules below so they reach the agent-instructions rule (tier b), after the tier-a rules.
  { re: /(?!([\s\S]*\/)?(CLAUDE|AGENTS)\.md$)(^|\/)[^/]*\.Tests?(\.[A-Za-z]+)*\/|Tests?\.cs$/, tier: "c", kind: "test", why: "test code" },
  { re: /(?!([\s\S]*\/)?(CLAUDE|AGENTS)\.md$)(^|\/)(__tests__|__snapshots__|__fixtures__|fixtures|test|tests|evals?)\//, tier: "c", kind: "test", why: "test code" },
  { re: /\.(test|spec|eval)\.[cm]?[jt]sx?$|\.snap$/, tier: "c", kind: "test", why: "test code" },
  { re: /(^|\/)(jest|vitest|playwright)\.config\.[cm]?[jt]s$/, tier: "c", kind: "test", why: "test config" },
  { re: /(^|\/)migrations\//, tier: "a", kind: "core", why: "database migrations: schema changes are applied on deploy" },
  { re: /^graph\/|^worker\/src\//, tier: "a", kind: "core", why: "the orchestrator's state machine or Worker" },
  { re: /^src\/(index|worker|server[^/]*|startup[^/]*|collections)\.[cm]?[jt]s$/, tier: "a", kind: "core", why: "server entry point or registry" },
  { re: /^src\/(auth[^/]*|helpers|config|lib)\//, tier: "a", kind: "core", why: "shared helpers, auth or config every tool uses" },
  { re: /(^|\/)shared\//, tier: "a", kind: "core", why: "shared code" },
  { re: /^src\/[^/]+\/api\//, tier: "a", kind: "core", why: "the generated API client every tool calls" },
  { re: /^packages\/[^/]+\/src\//, tier: "a", kind: "core", why: "a published package's source" },
  { re: /^template\//, tier: "a", kind: "core", why: "the scaffolding template new servers start from" },
  { re: /(^|\/)(tsconfig[^/]*\.json|server\.json|(vite|esbuild|rollup|tsup|webpack)\.config\.[cm]?[jt]s)$/, tier: "a", kind: "core", why: "build or server config" },
  { re: /(^|\/)SKILL\.md$|^plugins\/[^/]+\/(skills|agents|commands)\/|^\.claude\/(skills|agents|commands)\//, tier: "b", kind: "feature", why: "a skill, agent or command definition agents act on" },
  { re: /(^|\/)(CLAUDE|AGENTS)\.md$/, tier: "b", kind: "feature", why: "agent instructions every session in the repo follows" },
  { re: /^src\/.*\/tools\//, tier: "b", kind: "feature", why: "one MCP tool or collection" },
  { re: /^(demo-site|umbraco|scripts)\//, tier: "b", kind: "feature", why: "supporting code CI runs" },
  { re: /\.md$|^docs\/|(^|\/)(LICENSE|\.gitignore|\.gitattributes|\.editorconfig|\.prettierrc[^/]*)$|^\.vscode\//, tier: "d", kind: "docs", why: "docs or repo metadata" },
];

/** Every changed line of a JSON patch is a "version" field: goes with the change it ships. */
export function versionOnly(/** @type {PrFile} */ f) {
  if (!/\.json$/.test(f.filename) || !f.patch) return false;
  const changed = f.patch.split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l));
  return changed.length > 0 && changed.every((l) => /^[+-]\s*"version"\s*:/.test(l));
}

/** @param {string} path @returns {{ tier: Tier, floor: boolean, kind: string, why: string } | null} */
export function pathTier(path) {
  if (FLOOR.some((re) => re.test(path))) return { tier: "a", floor: true, kind: "floor", why: "a guardrail" };
  const r = RULES.find((x) => x.re.test(path));
  return r ? { tier: r.tier, floor: false, kind: r.kind, why: r.why } : null;
}

/** @param {string} v */
const major = (v) => {
  const m = /(\d+)\.(\d+)/.exec(v);
  return m ? (m[1] === "0" ? `0.${m[2]}` : m[1]) : v;
};

const SHIPPING = ["exports", "main", "module", "bin", "files", "type", "engines", "types"];

/**
 * A package.json change, from the manifests either side.
 * @param {any} base @param {any} head @returns {{ tier: Tier | null, why: string }}
 */
export function manifestTier(base, head) {
  if (!head) return { tier: "a", why: "package.json deleted" };
  const b = base ?? {};
  const deps = (/** @type {any} */ p) => ({ ...(p.dependencies ?? {}), ...(p.peerDependencies ?? {}), ...(p.optionalDependencies ?? {}) });
  const bd = deps(b), hd = deps(head);
  const names = new Set([...Object.keys(bd), ...Object.keys(hd)]);
  /** @type {{ tier: Tier, why: string } | null} */
  let worst = null;
  const raise = (/** @type {Tier} */ t, /** @type {string} */ why) => {
    if (!worst || riskier(t, worst.tier) === t && t !== worst.tier) worst = { tier: t, why };
  };
  for (const n of names) {
    if (bd[n] === hd[n]) continue;
    if (!(n in bd)) raise("a", `runtime dependency ${n} added`);
    else if (!(n in hd)) raise("a", `runtime dependency ${n} removed`);
    else if (major(bd[n]) !== major(hd[n])) raise("a", `runtime dependency ${n} major ${bd[n]} -> ${hd[n]}`);
    else if (/-[0-9A-Za-z]/.test(`${bd[n]} ${hd[n]}`)) raise("a", `runtime dependency ${n} prerelease ${bd[n]} -> ${hd[n]}: no compatibility promise`);
    else raise("b", `runtime dependency ${n} ${bd[n]} -> ${hd[n]}`);
  }
  for (const k of SHIPPING) if (JSON.stringify(b[k]) !== JSON.stringify(head[k])) raise("a", `package.json "${k}" changed`);
  for (const k of ["preinstall", "install", "postinstall", "prepare", "prepublishOnly", "prepack"])
    if (b.scripts?.[k] !== head.scripts?.[k]) raise("a", `package.json "${k}" script changed: it runs on every install or publish`);
  if (JSON.stringify(b.scripts) !== JSON.stringify(head.scripts)) raise("b", "package.json scripts changed");
  if (worst) return worst;
  if (JSON.stringify(b.devDependencies) !== JSON.stringify(head.devDependencies)) return { tier: "d", why: "dev dependencies only" };
  return { tier: null, why: "version or metadata only" };
}

/**
 * A lockfile change with no manifest change behind it (a transitive or audit update): the
 * packages whose resolved version moved, and whether any of them ships at runtime.
 * @param {any} base @param {any} head @returns {{ tier: Tier | null, why: string }}
 */
export function lockTier(base, head) {
  const pk = (/** @type {any} */ l) => l?.packages ?? {};
  const bp = pk(base), hp = pk(head);
  const moved = [...new Set([...Object.keys(bp), ...Object.keys(hp)])].filter((k) => k && bp[k]?.version !== hp[k]?.version);
  if (!moved.length) return { tier: null, why: "lockfile metadata only" };
  const runtime = moved.filter((k) => !(hp[k] ?? bp[k])?.dev);
  if (!runtime.length) return { tier: "d", why: `${moved.length} dev-only package(s) moved` };
  return { tier: "b", why: `${runtime.length} runtime package(s) moved, e.g. ${runtime[0].replace(/^.*node_modules\//, "")}` };
}

/**
 * Rules only: each file's tier, and the PR's.
 * @param {PrFile[]} files
 * @param {{ manifest: (path: string) => { tier: Tier | null, why: string }, lock: (path: string) => { tier: Tier | null, why: string } }} deps
 */
export function rulesTiers(files, deps) {
  return files.map((f) => {
    const p = f.filename;
    if (/(^|\/)package\.json$/.test(p)) {
      const m = deps.manifest(p);
      return /** @type {FileTier} */ ({ path: p, tier: m.tier, why: m.why, kind: "manifest", source: "rules" });
    }
    if (/(^|\/)package-lock\.json$/.test(p)) {
      // Rated on its own even beside a manifest change: a dev-only bump can still move runtime
      // packages in the lock (MCP-Base #8 moved @modelcontextprotocol/sdk under a jest-junit bump).
      const l = deps.lock(p);
      return /** @type {FileTier} */ ({ path: p, tier: l.tier, why: l.why, kind: "lock", source: "rules" });
    }
    if (versionOnly(f)) return /** @type {FileTier} */ ({ path: p, tier: null, why: "version only", kind: "version", source: "rules" });
    const t = pathTier(p);
    if (!t) return /** @type {FileTier} */ ({ path: p, tier: "b", why: "no rule matched: production code until shown otherwise", kind: "unknown", source: "rules" });
    return /** @type {FileTier} */ ({ path: p, tier: t.tier, why: t.why, floor: t.floor, kind: t.kind, source: "rules" });
  });
}

/** @param {FileTier[]} ft @returns {{ tier: Tier, driver: FileTier | null }} */
export function prTier(ft) {
  /** @type {FileTier | null} */
  let driver = null;
  for (const f of ft) if (f.tier && (!driver || (driver.tier !== f.tier && riskier(f.tier, /** @type {Tier} */ (driver.tier)) === f.tier))) driver = f;
  return { tier: driver?.tier ?? "d", driver };
}

/** @param {{ title: string, path: string, patch: string }} c */
export function weakensQuestion(c) {
  return {
    state: { pr_title: c.title, file: c.path, patch: clip(c.patch, PATCH_CAP) },
    questions: {
      weakens: {
        type: "noul",
        instructions:
          "`patch` is a change to the test file `file` in a pull request titled `pr_title`. Does it weaken the tests: remove or loosen an assertion, delete or skip a test, or rewrite an expected value or snapshot so it matches new behaviour instead of checking it? Adding tests, adding assertions, renaming, or moving a test without loosening it does not weaken.",
        criteria: { true: "The change makes the tests check less than before.", false: "The tests check at least as much as before." },
      },
    },
  };
}

/** @param {{ title: string, path: string, patch: string }} c */
export function sharedQuestion(c) {
  return {
    state: { pr_title: c.title, file: c.path, patch: clip(c.patch, PATCH_CAP) },
    questions: {
      shared: {
        type: "noul",
        instructions:
          "`patch` changes `file`, which sits inside one feature (one MCP tool, collection or skill), in a pull request titled `pr_title`. Does the change reach beyond that one feature: export or alter something other modules import, change a base class, shared schema, registry, helper or common setting, or change how every tool or agent behaves? Changing only this feature's own logic, description, schema or text does not reach beyond it.",
        criteria: { true: "Other features would be affected if this change were wrong.", false: "Only this feature would be affected." },
      },
    },
  };
}

/** @param {{ title: string, path: string, patch: string }} c */
export function unknownQuestion(c) {
  return {
    state: { pr_title: c.title, file: c.path, patch: clip(c.patch, PATCH_CAP) },
    questions: {
      tier: {
        type: "choice",
        instructions: "`patch` changes `file` in a pull request titled `pr_title`. If this change were wrong, how far would the damage spread?",
        criteria: {
          a: "Everything: CI, permissions or infrastructure, or code every feature runs through.",
          b: "One feature that ships to users or agents.",
          c: "Only tests: nothing that ships.",
          d: "Nothing that runs: docs, comments, repo metadata, or dev tooling.",
        },
      },
    },
  };
}

/** @param {unknown} e */
const why = (e) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/**
 * Raise file tiers with Jev's answers. Never lowers; floors and core files aren't asked about.
 * @param {(state: any, questions: any) => Promise<any>} judge
 * @param {{ title: string, files: PrFile[], tiers: FileTier[] }} c
 */
export async function jevRaise(judge, c) {
  const byPath = new Map(c.files.map((f) => [f.filename, f]));
  const now = prTier(c.tiers).tier;
  // Only questions whose yes would raise the PR's tier: a weakening test matters below b, a
  // shared feature file below a.
  const worth = (/** @type {FileTier} */ ft) =>
    ft.kind === "test" ? riskier(now, "b") !== now : ft.kind === "feature" || ft.kind === "unknown" ? now !== "a" : false;
  /** @type {{ path: string, ask: string, p: number | null, choice?: string | null, error?: string }[]} */
  const asked = [];
  const out = await Promise.all(
    c.tiers.map(async (ft) => {
      const patch = byPath.get(ft.path)?.patch ?? "";
      if (!patch || !worth(ft)) return ft;
      const q = ft.kind === "test" ? weakensQuestion({ title: c.title, path: ft.path, patch })
        : ft.kind === "feature" ? sharedQuestion({ title: c.title, path: ft.path, patch })
        : ft.kind === "unknown" ? unknownQuestion({ title: c.title, path: ft.path, patch })
        : null;
      if (!q) return ft;
      try {
        const a = await judge(q.state, q.questions);
        if (ft.kind === "test") {
          const p = typeof a.weakens?.noul === "number" ? a.weakens.noul : null;
          asked.push({ path: ft.path, ask: "weakens", p });
          if (p !== null && p >= WEAKENS_AT) return { ...ft, tier: /** @type {Tier} */ ("b"), why: `Jev: weakens a test (${p.toFixed(2)})`, source: /** @type {const} */ ("jev") };
        } else if (ft.kind === "feature") {
          const p = typeof a.shared?.noul === "number" ? a.shared.noul : null;
          asked.push({ path: ft.path, ask: "shared", p });
          if (p !== null && p >= SHARED_AT) return { ...ft, tier: /** @type {Tier} */ ("a"), why: `Jev: reaches beyond its feature (${p.toFixed(2)})`, source: /** @type {const} */ ("jev") };
        } else {
          const choice = /** @type {string | null} */ (a.tier?.choice ?? null);
          asked.push({ path: ft.path, ask: "tier", p: null, choice });
          if (choice && TIERS.includes(/** @type {Tier} */ (choice)) && riskier(/** @type {Tier} */ (choice), "b") === choice && choice !== "b")
            return { ...ft, tier: /** @type {Tier} */ (choice), why: `Jev: tier ${choice}`, source: /** @type {const} */ ("jev") };
        }
      } catch (e) {
        asked.push({ path: ft.path, ask: ft.kind, p: null, error: why(e) });
      }
      return ft;
    }),
  );
  return { tiers: out, asked };
}

/**
 * @typedef {{ gh: (path: string, accept?: string) => string, judge: ((state: any, questions: any) => Promise<any>) | null }} IO
 */

/** @param {IO} io @param {string} repo @param {string} path @param {string} ref */
function readJson(io, repo, path, ref) {
  try {
    return JSON.parse(io.gh(`repos/${repo}/contents/${encodeURI(path)}?ref=${ref}`, "application/vnd.github.raw"));
  } catch {
    return null;
  }
}

/**
 * The whole triage for one PR.
 * @param {IO} io @param {{ repo: string, pr: number }} a
 */
export async function triage(io, { repo, pr }) {
  const p = /** @type {any} */ (JSON.parse(io.gh(`repos/${repo}/pulls/${pr}`)));
  const base = p.base.sha, head = p.head.sha;
  /** @type {PrFile[]} */
  const files = JSON.parse(io.gh(`repos/${repo}/pulls/${pr}/files?per_page=100`));
  if (files.length >= 100 || (p.changed_files ?? 0) > files.length) {
    return { tier: /** @type {Tier} */ ("a"), floor: false, driver: null, why: `${p.changed_files} files: too many to triage`, head, files: [], asked: [] };
  }
  const deps = {
    manifest: (/** @type {string} */ path) => manifestTier(readJson(io, repo, path, base), readJson(io, repo, path, head)),
    lock: (/** @type {string} */ path) => lockTier(readJson(io, repo, path, base), readJson(io, repo, path, head)),
  };
  let tiers = rulesTiers(files, deps);
  /** @type {any[]} */
  let asked = [];
  if (io.judge) ({ tiers, asked } = await jevRaise(io.judge, { title: p.title ?? "", files, tiers }));
  const { tier, driver } = prTier(tiers);
  return { tier, floor: tiers.some((t) => t.floor), driver: driver ? `${driver.path}: ${driver.why}` : null, head, files: tiers, asked };
}

/** @param {any} r @param {string} out @param {{ requests: number, tokens: number, ms: number }} cost @param {string} jev */
export function summary(r, out, cost, jev) {
  if (r.error) return `triage: tier a (couldn't triage: ${r.error}). File: ${out}`;
  const raised = (r.asked ?? []).filter((/** @type {any} */ x) => (x.p ?? 0) >= 0.5 || (x.choice && x.choice !== "b")).length;
  return `triage: tier ${r.tier}${r.floor ? " (guardrail floor)" : ""}; driver: ${r.driver ?? "none"}; Jev ${jev}: ${cost.requests} requests, ${cost.tokens} input tokens, ${Math.round(cost.ms / 1000)} s, ${raised} raised. File: ${out}`;
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  const argv = process.argv.slice(2);
  const opt = (/** @type {string} */ n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const repo = opt("--repo") ?? "", pr = Number(opt("--pr"));
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !pr) {
    console.error("usage: node merge-triage.mjs --repo <owner/repo> --pr <n> [--out <file>]");
    process.exit(2);
  }
  const out = opt("--out") ?? "/tmp/merge-triage.json";
  const run = (/** @type {string} */ cmd, /** @type {string[]} */ args) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const gh = (/** @type {string} */ path, /** @type {string | undefined} */ accept) => run("gh", ["api", path, ...(accept ? ["-H", `Accept: ${accept}`] : [])]);
  const meter = { requests: 0, tokens: 0 };
  const started = Date.now();
  /** @type {any} */
  let result;
  let jev = "on";
  try {
    const key = process.env.JEV_CHECK === "off" ? "" : findKey((/** @type {string[]} */ a) => run("git", a));
    const pub = key ? isPublic({ gh, git: () => "", judge: async () => ({}) }, repo) : null;
    jev = process.env.JEV_CHECK === "off" ? "off" : !key ? "skipped (no key)" : pub !== true ? "skipped (not public)" : "on";
    result = await triage({ gh, judge: jev === "on" ? typesafeJudge(key, fetch, meter) : null }, { repo, pr });
  } catch (e) {
    result = { tier: "a", error: why(e) };
  }
  const cost = { ...meter, ms: Date.now() - started };
  const full = { repo, pr, at: new Date().toISOString(), jev: { mode: jev, ...cost }, ...result };
  try {
    writeFileSync(out, `${JSON.stringify(full, null, 2)}\n`);
  } catch {
    /* the line still goes out */
  }
  console.log(summary(result, out, cost, jev));
}
