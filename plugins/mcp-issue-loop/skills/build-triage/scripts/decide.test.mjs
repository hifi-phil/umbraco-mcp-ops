import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decide } from "./decide.mjs";

const ok = { clear: true, one: true, reason: "Clear.", rests_on: [{ claim: "list-themes has no pageSize", status: "verified", where: "list-themes.ts:12" }] };

test("build only when everything it rests on is verified or sampled", () => {
  assert.equal(decide(ok).verdict, "build");
  assert.equal(decide({ ...ok, rests_on: [...ok.rests_on, { claim: "the API returns 404", status: "sample" }] }).verdict, "build");
});

test("anything unverified goes to discussion, naming it", () => {
  const d = decide({ ...ok, rests_on: [...ok.rests_on, { claim: "dev has no branch rules", status: "unverified" }] });
  assert.equal(d.verdict, "discuss");
  assert.match(d.reason, /Not yet verified: dev has no branch rules\./);
});

test("malformed or missing evidence never builds", () => {
  assert.equal(decide({ ...ok, rests_on: [] }).verdict, "discuss");
  assert.equal(decide({ clear: true, one: true }).verdict, "discuss");
  assert.equal(decide({ ...ok, rests_on: [{ claim: "x", status: /** @type {any} */ ("probably") }] }).verdict, "discuss");
  assert.equal(decide({ ...ok, rests_on: [{ claim: "", status: "verified" }] }).verdict, "discuss");
  assert.equal(decide({ ...ok, rests_on: [/** @type {any} */ (null)] }).verdict, "discuss");
  assert.equal(decide({ ...ok, clear: /** @type {any} */ ("yes") }).verdict, "discuss");
});

test("checked-first counts like verified, but only with a quote and never alongside unverified", () => {
  const cf = { claim: "the Location header is sent", status: /** @type {const} */ ("checked-first"), where: "Step 1: call the endpoint and check Location. If missing, stop and report." };
  assert.equal(decide({ ...ok, rests_on: [cf] }).verdict, "build");
  const mixed = decide({ ...ok, rests_on: [cf, { claim: "dev has no branch rules", status: "unverified" }] });
  assert.equal(mixed.verdict, "discuss");
  assert.match(mixed.reason, /Not yet verified: dev has no branch rules\./);
  assert.equal(decide({ ...ok, rests_on: [{ ...cf, where: "" }] }).verdict, "discuss");
  assert.equal(decide({ ...ok, rests_on: [{ ...cf, where: "  " }] }).verdict, "discuss");
  assert.equal(decide({ ...ok, rests_on: [{ claim: cf.claim, status: "checked-first" }] }).verdict, "discuss");
});

test("not clear or more than one problem: discuss", () => {
  assert.equal(decide({ ...ok, clear: false }).verdict, "discuss");
  assert.equal(decide({ ...ok, one: false }).verdict, "discuss");
});

test("a decision for a person comes first, then an overlap", () => {
  assert.deepEqual(decide({ ...ok, decision: "which plan names to use", overlap: "#130" }), { outcome: "build_triage_rated", verdict: "person", reason: "Clear.", decision: "which plan names to use" });
  assert.deepEqual(decide({ ...ok, overlap: "#130" }), { outcome: "build_triage_rated", verdict: "hold", reason: "Clear.", overlap: "#130" });
  assert.equal(decide({ ...ok, decision: "  ", overlap: "" }).verdict, "build");
});

test("the reason stays within the outcome's limit", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ claim: `claim number ${i} about the code`, status: /** @type {const} */ ("unverified") }));
  assert.ok(decide({ ...ok, rests_on: many }).reason.length <= 500);
});

test("the CLI prints the outcome, and an unreadable file never builds", () => {
  const dir = mkdtempSync(join(tmpdir(), "decide-"));
  const script = fileURLToPath(new URL("./decide.mjs", import.meta.url));
  writeFileSync(join(dir, "a.json"), JSON.stringify(ok));
  assert.equal(JSON.parse(execFileSync("node", [script, join(dir, "a.json")], { encoding: "utf8" })).verdict, "build");
  writeFileSync(join(dir, "bad.json"), "{not json");
  assert.equal(JSON.parse(execFileSync("node", [script, join(dir, "bad.json")], { encoding: "utf8" })).verdict, "discuss");
});
