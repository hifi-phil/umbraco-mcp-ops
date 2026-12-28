import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  pathTier, versionOnly, manifestTier, lockTier, rulesTiers, prTier, jevRaise, triage, summary, riskier, WEAKENS_AT,
} from "./merge-triage.mjs";

const none = { manifest: () => ({ tier: null, why: "" }), lock: () => ({ tier: null, why: "" }) };
const f = (filename, patch = "+x") => ({ filename, patch });

test("paths: guardrails, core, tests, features, docs", () => {
  assert.deepEqual(pathTier(".github/workflows/ci.yml"), { tier: "a", floor: true, kind: "floor", why: "a guardrail" });
  assert.equal(pathTier("worker/terraform/main.tf")?.floor, true);
  assert.equal(pathTier("plugins/agent-outcomes/skills/agent-outcomes/scripts/post-outcome.sh")?.floor, true);
  assert.equal(pathTier("src/helpers/config/env.ts")?.tier, "a");
  assert.equal(pathTier("src/umb-management-api/api/client.ts")?.tier, "a");
  assert.equal(pathTier("e2e/driver/scenarios.ts")?.tier, "a");
  assert.equal(pathTier("packages/mcp-server-sdk/src/evals/agent-runner.ts")?.tier, "a");
  assert.equal(pathTier("packages/mcp-server-sdk/src/__tests__/x.test.ts")?.tier, "c");
  assert.equal(pathTier("src/umbraco-api/tools/form/__tests__/get-form.test.ts")?.tier, "c");
  assert.equal(pathTier("tests/Umbraco.Tests.Integration/FooTests.cs")?.tier, "c");
  assert.equal(pathTier("src/umbraco-api/tools/form/get/get-form.ts")?.tier, "b");
  assert.equal(pathTier("plugins/mcp-issue-loop/skills/review-loop/SKILL.md")?.tier, "b");
  assert.equal(pathTier("docs/agent-orchestration/20-x.md")?.tier, "d");
  assert.equal(pathTier("README.md")?.tier, "d");
  for (const p of ["plugins/release-flow/agents/release-reviewer.md", "plugins/mcp-issue-loop/agents/security-reviewer.md", "plugins/skill-tighten/agents/lossless-reviewer.md", "plugins/skill-tighten/agents/skill-creator-validator.md", "plugins/skill-tighten/agents/skill-tightener-reviewer.md", "plugins/branch-housekeeping/commands/clean-branches.md"]) assert.equal(pathTier(p)?.tier, "b", p);
  for (const p of [".gitleaks.toml", "sub/.gitleaks.toml", ".github/scripts/wait-for-sqlserver.sh"]) assert.deepEqual(pathTier(p), { tier: "a", floor: true, kind: "floor", why: "a guardrail" }, p);
  for (const p of ["worker/migrations/0001_init.sql", "src/db/migrations/x.sql"]) assert.equal(pathTier(p)?.tier, "a", p);
  assert.equal(pathTier("tests/migrations/x.sql")?.tier, "c");
  for (const p of ["CLAUDE.md", "worker/CLAUDE.md", "AGENTS.md"]) assert.equal(pathTier(p)?.tier, "b", p);
  for (const p of ["tests/CLAUDE.md", "evals/AGENTS.md", "src/foo/__tests__/CLAUDE.md"]) assert.equal(pathTier(p)?.tier, "b", p);
  assert.equal(pathTier("tests/a\nb/CLAUDE.md")?.tier, "b");
  assert.equal(pathTier("e2e/CLAUDE.md")?.tier, "a");
  assert.equal(pathTier("tests/foo.test.ts")?.tier, "c");
  for (const p of ["CONTRIBUTING.md", "docs/x.md", "NOTCLAUDE.md"]) assert.equal(pathTier(p)?.tier, "d", p);
  assert.equal(pathTier("something/odd.bin"), null);
});

test("a JSON change to version fields only goes with what it ships", () => {
  assert.equal(versionOnly({ filename: "package.json", patch: '-  "version": "1.0.0",\n+  "version": "1.0.1",' }), true);
  assert.equal(versionOnly({ filename: "package.json", patch: '+  "version": "1.0.1",\n+  "x": 1' }), false);
  assert.equal(versionOnly({ filename: "a.ts", patch: '+  "version": 1' }), false);
});

test("manifests: dev only d, runtime minor b, major/added/removed/prerelease a", () => {
  const p = (deps = {}, dev = {}, extra = {}) => ({ dependencies: deps, devDependencies: dev, ...extra });
  assert.equal(manifestTier(p({ x: "^1.0.0" }, { j: "^29.0.0" }), p({ x: "^1.0.0" }, { j: "^30.0.0" })).tier, "d");
  assert.equal(manifestTier(p({ x: "^1.0.0" }), p({ x: "^1.2.0" })).tier, "b");
  assert.equal(manifestTier(p({ x: "^1.0.0" }), p({ x: "^2.0.0" })).tier, "a");
  assert.equal(manifestTier(p({ x: "^0.8.1" }), p({ x: "^0.10.6" })).tier, "a");
  assert.equal(manifestTier(p({ x: "1.0.0-beta.46" }), p({ x: "1.0.0-beta.47" })).tier, "a");
  assert.equal(manifestTier(p({}), p({ y: "^1.0.0" })).tier, "a");
  assert.equal(manifestTier(p({ y: "^1.0.0" }), p({})).tier, "a");
  assert.equal(manifestTier(p({}, {}, { scripts: { postinstall: "a" } }), p({}, {}, { scripts: { prepare: "a" } })).tier, "a");
  assert.equal(manifestTier(p({}, {}, { scripts: { test: "a" } }), p({}, {}, { scripts: { test: "b" } })).tier, "b");
  assert.equal(manifestTier(p({}, {}, { exports: "./a.js" }), p({}, {}, { exports: "./b.js" })).tier, "a");
  assert.equal(manifestTier(p({}, {}, { version: "1" }), p({}, {}, { version: "2" })).tier, null);
  assert.equal(manifestTier(p(), null).tier, "a");
});

test("lockfiles: dev-only moves d, any runtime move b", () => {
  const lock = (pk) => ({ packages: pk });
  assert.equal(lockTier(lock({ "node_modules/j": { version: "1", dev: true } }), lock({ "node_modules/j": { version: "2", dev: true } })).tier, "d");
  assert.equal(lockTier(lock({ "node_modules/r": { version: "1" } }), lock({ "node_modules/r": { version: "2" } })).tier, "b");
  assert.equal(lockTier(lock({ "": { version: "1" } }), lock({ "": { version: "1" } })).tier, null);
});

test("the PR's tier is its riskiest file's; a lock is rated even beside a dev-only manifest", () => {
  const deps = { manifest: () => ({ tier: "d", why: "dev" }), lock: () => ({ tier: "b", why: "runtime moved" }) };
  const t = rulesTiers([f("package.json"), f("package-lock.json"), f("README.md")], deps);
  assert.deepEqual(prTier(t).tier, "b");
  assert.equal(prTier(rulesTiers([f("README.md"), f("docs/x.md")], none)).tier, "d");
  assert.equal(prTier(rulesTiers([f("unknown.bin")], none)).tier, "b");
  assert.equal(riskier("c", "b"), "b");
});

test("Jev only raises, and is asked only what could raise the PR", async () => {
  const asked = [];
  const judge = async (state, q) => {
    asked.push(Object.keys(q)[0]);
    return { weakens: { noul: 0.9 }, shared: { noul: 0.9 }, tier: { choice: "d" } };
  };
  // A test-only PR: the weakening question, raised to b.
  let files = [f("src/x/__tests__/a.test.ts")];
  let r = await jevRaise(judge, { title: "t", files, tiers: rulesTiers(files, none) });
  assert.equal(prTier(r.tiers).tier, "b");
  assert.deepEqual(asked, ["weakens"]);
  // Already tier a: nothing is worth asking.
  asked.length = 0;
  files = [f("src/helpers/x.ts"), f("src/umbraco-api/tools/f/a.ts"), f("src/x/__tests__/a.test.ts")];
  r = await jevRaise(judge, { title: "t", files, tiers: rulesTiers(files, none) });
  assert.deepEqual(asked, []);
  // An unmatched file rated d by Jev stays b: Jev never lowers.
  files = [f("odd.bin")];
  r = await jevRaise(judge, { title: "t", files, tiers: rulesTiers(files, none) });
  assert.equal(prTier(r.tiers).tier, "b");
  // Below the threshold: no raise. An error is recorded, not thrown.
  files = [f("src/x/__tests__/a.test.ts")];
  r = await jevRaise(async () => ({ weakens: { noul: WEAKENS_AT - 0.01 } }), { title: "t", files, tiers: rulesTiers(files, none) });
  assert.equal(prTier(r.tiers).tier, "c");
  r = await jevRaise(async () => { throw new Error("TypeSafe 500"); }, { title: "t", files, tiers: rulesTiers(files, none) });
  assert.equal(prTier(r.tiers).tier, "c");
  assert.equal(r.asked[0].error, "TypeSafe 500");
});

test("triage: a PR too big to list is tier a; a normal one reads manifests at base and head", async () => {
  const gh = (files, changed = files.length) => (path) => {
    if (/\/pulls\/\d+$/.test(path)) return JSON.stringify({ title: "t", base: { sha: "b" }, head: { sha: "h".repeat(40) }, changed_files: changed });
    if (path.includes("/files")) return JSON.stringify(files);
    if (path.includes("ref=b")) return JSON.stringify({ devDependencies: { j: "1" } });
    return JSON.stringify({ devDependencies: { j: "2" } });
  };
  let r = await triage({ gh: gh([f("a.ts")], 500), judge: null }, { repo: "o/r", pr: 1 });
  assert.equal(r.tier, "a");
  r = await triage({ gh: gh([f("package.json")]), judge: null }, { repo: "o/r", pr: 1 });
  assert.equal(r.tier, "d");
  assert.equal(r.head, "h".repeat(40));
  assert.match(summary(r, "/tmp/x", { requests: 0, tokens: 0, ms: 1000 }, "off"), /^triage: tier d; driver: package\.json: dev dependencies only; Jev off/);
});

test("triage: CLAUDE.md with only d files is tier b, driven by CLAUDE.md", async () => {
  const gh = (path) => {
    if (/\/pulls\/\d+$/.test(path)) return JSON.stringify({ title: "t", base: { sha: "b" }, head: { sha: "h".repeat(40) }, changed_files: 2 });
    return JSON.stringify([f("README.md"), f("CLAUDE.md")]);
  };
  const r = await triage({ gh, judge: null }, { repo: "o/r", pr: 1 });
  assert.equal(r.tier, "b");
  assert.match(summary(r, "/tmp/x", { requests: 0, tokens: 0, ms: 1000 }, "off"), /^triage: tier b; driver: CLAUDE\.md/);
});

test("CLI: usage errors exit 2", () => {
  const script = fileURLToPath(new URL("./merge-triage.mjs", import.meta.url));
  assert.throws(() => execFileSync("node", [script, "--repo", "bad"], { stdio: "pipe" }), (e) => e.status === 2);
});
