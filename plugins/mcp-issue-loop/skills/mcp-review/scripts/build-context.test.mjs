// node --test plugins/mcp-issue-loop/skills/mcp-review/scripts/build-context.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildContext } from "./build-context.mjs";

/** A throwaway repo: b.ts exports a function a.ts calls; the second commit changes b.ts. */
function fixture(withTs) {
  const dir = mkdtempSync(join(tmpdir(), "build-context-"));
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(join(dir, "b.ts"), "export function limit(n: number): number {\n  return n;\n}\n");
  writeFileSync(join(dir, "a.ts"), 'import { limit } from "./b";\n\nexport function caller(): number {\n  return limit(3);\n}\n');
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  writeFileSync(join(dir, "b.ts"), "export function limit(n: number): number {\n  return Math.min(n, 10);\n}\n");
  git("commit", "-qam", "change");
  const head = git("rev-parse", "HEAD").trim();
  if (withTs) {
    // The repo under review supplies TypeScript; borrow this repo's install for the test.
    const tsDir = dirname(createRequire(import.meta.url).resolve("typescript/package.json"));
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(tsDir, join(dir, "node_modules", "typescript"));
  }
  return { dir, base, head };
}

test("with TypeScript, the context holds the changed function and its caller", () => {
  const { dir, base, head } = fixture(true);
  try {
    const r = buildContext(dir, base, head, "cap the limit");
    assert.equal(r.mode, "language service");
    assert.match(r.context, /<file path="b\.ts \(changed\)">/);
    assert.match(r.context, /<file path="a\.ts \(calls or uses what changed\)">[\s\S]*limit\(3\)/);
    assert.match(r.context, /Math\.min\(n, 10\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without TypeScript (and no install), the context is the diff and the touched files, whole", () => {
  const { dir, base, head } = fixture(false);
  process.env.REVIEW_CONTEXT_NO_INSTALL = "1";
  try {
    const r = buildContext(dir, base, head, "cap the limit");
    assert.equal(r.mode, "touched files");
    assert.match(r.context, /<file path="b\.ts \(changed, whole file\)">/);
    assert.doesNotMatch(r.context, /a\.ts/);
  } finally {
    delete process.env.REVIEW_CONTEXT_NO_INSTALL;
    rmSync(dir, { recursive: true, force: true });
  }
});
