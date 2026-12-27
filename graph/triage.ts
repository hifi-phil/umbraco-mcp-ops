// Triage (21-triage-auto-merge.md): a reviewed PR's blast-radius tier, and
// whether it merges itself. triage-loop rates the tier (its own rules, then
// Jev on what paths can't settle) and reports triage_tiered; the Worker
// decides here, from three facts it holds itself:
//
//   - the paths: the same path rules the script uses give a lower bound,
//     so a session can't rate code as docs.
//   - the floor: a guardrail file (CI, hooks, permissions, infra, the outcome
//     and dispatch plugins) makes the PR tier a, whatever the session said.
//     The same list is in triage-loop's script (worker/test keeps the two in
//     step), but this copy is the one that counts: a session can't lower it.
//   - the repo's policy: which tiers may merge themselves (repo controls,
//     off unless a person switches them on). Tier a never does.
//   - the head: the PR still at the commit the triage rated.
//
//   a  guardrails, and core code everything uses
//   b  one feature's code
//   c  tests only
//   d  dev dependencies, docs, repo metadata

export const TIERS = ["a", "b", "c", "d"] as const;
export type Tier = (typeof TIERS)[number];

export const isTier = (v: unknown): v is Tier => typeof v === "string" && (TIERS as readonly string[]).includes(v);

/** The riskier of two tiers (a is the riskiest). */
export const riskier = (x: Tier, y: Tier): Tier => (TIERS.indexOf(x) <= TIERS.indexOf(y) ? x : y);

/** Guardrail paths: tier a whatever the change. Kept in step with triage-loop's FLOOR. */
export const FLOOR: readonly RegExp[] = [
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
];

/** Path rules, first match wins: the same list as triage-loop's script (worker/test keeps them in step). */
export const RULES: readonly { re: RegExp; tier: Tier; kind: string; why: string }[] = [
  // Core first where a test-looking name sits in shipped code: the e2e harness gates releases,
  // and a package's src/evals ships (MCP-Base #403, umbraco-mcp-ops #230).
  { re: /^e2e\//, tier: "a", kind: "core", why: "the e2e harness that gates releases" },
  { re: /^packages\/[^/]+\/src\/(?!(.*\/)?__tests__\/)(?!.*\.(test|spec)\.[cm]?[jt]sx?$)/, tier: "a", kind: "core", why: "a published package's source" },
  { re: /(^|\/)[^/]*\.Tests?(\.[A-Za-z]+)*\/|Tests?\.cs$/, tier: "c", kind: "test", why: "test code" },
  { re: /(^|\/)(__tests__|__snapshots__|__fixtures__|fixtures|test|tests|evals?)\//, tier: "c", kind: "test", why: "test code" },
  { re: /\.(test|spec|eval)\.[cm]?[jt]sx?$|\.snap$/, tier: "c", kind: "test", why: "test code" },
  { re: /(^|\/)(jest|vitest|playwright)\.config\.[cm]?[jt]s$/, tier: "c", kind: "test", why: "test config" },
  { re: /^graph\/|^worker\/src\//, tier: "a", kind: "core", why: "the orchestrator's state machine or Worker" },
  { re: /^src\/(index|worker|server[^/]*|startup[^/]*|collections)\.[cm]?[jt]s$/, tier: "a", kind: "core", why: "server entry point or registry" },
  { re: /^src\/(auth[^/]*|helpers|config|lib)\//, tier: "a", kind: "core", why: "shared helpers, auth or config every tool uses" },
  { re: /(^|\/)shared\//, tier: "a", kind: "core", why: "shared code" },
  { re: /^src\/[^/]+\/api\//, tier: "a", kind: "core", why: "the generated API client every tool calls" },
  { re: /^packages\/[^/]+\/src\//, tier: "a", kind: "core", why: "a published package's source" },
  { re: /^template\//, tier: "a", kind: "core", why: "the scaffolding template new servers start from" },
  { re: /(^|\/)(tsconfig[^/]*\.json|server\.json|(vite|esbuild|rollup|tsup|webpack)\.config\.[cm]?[jt]s)$/, tier: "a", kind: "core", why: "build or server config" },
  { re: /(^|\/)SKILL\.md$|^plugins\/[^/]+\/skills\/|^\.claude\/(skills|agents|commands)\//, tier: "b", kind: "feature", why: "a skill agents act on" },
  { re: /^src\/.*\/tools\//, tier: "b", kind: "feature", why: "one MCP tool or collection" },
  { re: /^(demo-site|umbraco|scripts)\//, tier: "b", kind: "feature", why: "supporting code CI runs" },
  { re: /\.md$|^docs\/|(^|\/)(LICENSE|\.gitignore|\.gitattributes|\.editorconfig|\.prettierrc[^/]*)$|^\.vscode\//, tier: "d", kind: "docs", why: "docs or repo metadata" },
];

/** Manifests and lockfiles: rated from their contents, which only the session reads. */
const CONTENT_RATED = /(^|\/)package(-lock)?\.json$/;

/**
 * The tier the Worker can see from paths alone: the riskiest file's, by the rules above, with
 * any unmatched file tier b. Manifests and lockfiles are left to the session. A lower bound: a
 * session that reports less (wrongly, or a version-only JSON change the Worker can't tell from
 * a real one) is held at this tier.
 */
export function pathBound(paths: readonly string[]): { tier: Tier; driver: string | null } {
  let tier: Tier = "d";
  let driver: string | null = null;
  for (const p of paths) {
    if (CONTENT_RATED.test(p)) continue;
    const t = FLOOR.some((re) => re.test(p)) ? "a" : (RULES.find((r) => r.re.test(p))?.tier ?? "b");
    if (t !== tier && riskier(t, tier) === t) { tier = t; driver = p; }
  }
  return { tier, driver };
}

/** The guardrail files among `paths`. */
export const floorFiles = (paths: readonly string[]): string[] => paths.filter((p) => FLOOR.some((re) => re.test(p)));

/** Tiers that may merge themselves, from the repo's switches. Never a. */
export type MergePolicy = ReadonlySet<Exclude<Tier, "a">>;

export type TriageDecision =
  | { merge: true; tier: Tier }
  | { merge: false; tier: Tier; why: string };

/**
 * Whether a triaged PR merges itself. `reported` is the session's tier;
 * `paths` the PR's files as the Worker read them; `ratedHead` the commit the
 * triage rated and `head` the PR's head now. The merge gate (conflicts,
 * requested changes, CI) is checked after this, as for a person's approval.
 */
export function decideTriage(a: { reported: Tier; paths: readonly string[]; policy: MergePolicy; ratedHead: string; head: string | null }): TriageDecision {
  const floor = floorFiles(a.paths);
  if (floor.length) return { merge: false, tier: "a", why: `it changes a guardrail (${floor.slice(0, 3).join(", ")}${floor.length > 3 ? ", …" : ""}), so it's tier a` };
  const bound = pathBound(a.paths);
  const raised = riskier(bound.tier, a.reported) !== a.reported;
  const tier = raised ? bound.tier : a.reported;
  if (raised) return { merge: false, tier, why: `the triage said tier ${a.reported}, but ${bound.driver} is tier ${tier} by path, so a person decides` };
  if (tier === "a") return { merge: false, tier, why: "tier a never merges itself" };
  if (!a.policy.has(tier)) return { merge: false, tier, why: `this repo doesn't let tier ${tier} merge itself` };
  if (!a.head || a.head !== a.ratedHead) return { merge: false, tier, why: "the PR has moved on since the triage rated it" };
  return { merge: true, tier };
}
