import { describe, expect, it } from "vitest";
import { parseOutcomeShape } from "./outcomes";

describe("parseOutcomeShape — build outcomes", () => {
  it("accepts a valid build_succeeded shape", () => {
    expect(parseOutcomeShape({ outcome: "build_succeeded", pr: 123 })).toEqual({
      outcome: "build_succeeded",
      pr: 123,
    });
  });

  it("accepts a valid build_blocked shape", () => {
    expect(parseOutcomeShape({ outcome: "build_blocked", reason: "CI cap tripped" })).toEqual({
      outcome: "build_blocked",
      reason: "CI cap tripped",
    });
  });

  it("rejects build_succeeded with a non-number pr", () => {
    expect(parseOutcomeShape({ outcome: "build_succeeded", pr: "123" })).toBeNull();
  });

  it("rejects build_blocked with a non-string reason", () => {
    expect(parseOutcomeShape({ outcome: "build_blocked", reason: 42 })).toBeNull();
  });
});

describe("parseOutcomeShape — release outcomes", () => {
  it("accepts a valid release_blocked shape", () => {
    expect(parseOutcomeShape({ outcome: "release_blocked", reason: "BLOCK: missing changelog" })).toEqual(
      { outcome: "release_blocked", reason: "BLOCK: missing changelog" },
    );
  });

  it("accepts a valid release_published shape", () => {
    expect(parseOutcomeShape({ outcome: "release_published", version: "18.0.0-beta3" })).toEqual({
      outcome: "release_published",
      version: "18.0.0-beta3",
    });
  });

  it("rejects release_blocked with a non-string reason", () => {
    expect(parseOutcomeShape({ outcome: "release_blocked", reason: 42 })).toBeNull();
  });

  it("rejects release_published with a non-string version", () => {
    expect(parseOutcomeShape({ outcome: "release_published", version: 18 })).toBeNull();
  });
});

describe("parseOutcomeShape — release_approved (the release split)", () => {
  it("accepts the PR, the reviewed commit, the version and a merge method; rejects any missing", () => {
    const ok = { outcome: "release_approved", pr: 220, sha: "abc", version: "2.1.0", merge_method: "merge" };
    expect(parseOutcomeShape(ok)).toEqual(ok);
    for (const key of ["pr", "sha", "version", "merge_method"]) {
      const { [key]: _, ...missing } = ok as Record<string, unknown>;
      expect(parseOutcomeShape(missing), key).toBeNull();
    }
  });

  it("the merge method is GitHub's: merge, squash or rebase, nothing else", () => {
    for (const m of ["merge", "squash", "rebase"]) {
      expect(parseOutcomeShape({ outcome: "release_approved", pr: 1, sha: "a", version: "1", merge_method: m }), m).not.toBeNull();
    }
    expect(parseOutcomeShape({ outcome: "release_approved", pr: 1, sha: "a", version: "1", merge_method: "fast-forward" })).toBeNull();
  });

  it("release_published may carry the tag the project made", () => {
    expect(parseOutcomeShape({ outcome: "release_published", version: "2.1.0", tag: "v2.1.0" })).toEqual({
      outcome: "release_published",
      version: "2.1.0",
      tag: "v2.1.0",
    });
  });
});

describe("parseOutcomeShape — review outcomes", () => {
  it("accepts review_passed, review_findings and review_blocked", () => {
    expect(parseOutcomeShape({ outcome: "review_passed" })).toEqual({ outcome: "review_passed" });
    expect(parseOutcomeShape({ outcome: "review_findings", findings: 3 })).toEqual({ outcome: "review_findings", findings: 3 });
    expect(parseOutcomeShape({ outcome: "review_blocked", reason: "wrong approach" })).toEqual({
      outcome: "review_blocked",
      reason: "wrong approach",
    });
  });

  it("rejects review_findings without a numeric count, and review_blocked without a reason", () => {
    expect(parseOutcomeShape({ outcome: "review_findings", findings: "3" })).toBeNull();
    expect(parseOutcomeShape({ outcome: "review_blocked" })).toBeNull();
  });
});

describe("parseOutcomeShape — outcomes that replace a session's label write", () => {
  it("accepts rework_no_change and merge_blocked with a reason, and discussion_capped and discussion_agreed bare", () => {
    expect(parseOutcomeShape({ outcome: "rework_no_change", reason: "nothing to push" })).toEqual({ outcome: "rework_no_change", reason: "nothing to push" });
    expect(parseOutcomeShape({ outcome: "merge_blocked", reason: "needs a code owner" })).toEqual({ outcome: "merge_blocked", reason: "needs a code owner" });
    expect(parseOutcomeShape({ outcome: "discussion_capped" })).toEqual({ outcome: "discussion_capped" });
    expect(parseOutcomeShape({ outcome: "discussion_agreed" })).toEqual({ outcome: "discussion_agreed" });
  });

  it("rejects rework_no_change and merge_blocked without a reason", () => {
    expect(parseOutcomeShape({ outcome: "rework_no_change" })).toBeNull();
    expect(parseOutcomeShape({ outcome: "merge_blocked", reason: 3 })).toBeNull();
  });
});

describe("parseOutcomeShape — a specialist agent's outcomes", () => {
  const proposal = { outcome: "agent_issue_proposed", agent: "some-agent", title: "T", body: "B" };
  it("accepts a proposal, at the limits too, its title on one line", () => {
    expect(parseOutcomeShape(proposal)).toEqual(proposal);
    const long = { ...proposal, title: "t".repeat(200), body: "b".repeat(60_000) };
    expect(parseOutcomeShape(long)).toEqual(long);
    expect(parseOutcomeShape({ ...proposal, title: " a\n b " })).toMatchObject({ title: "a b" });
    expect(parseOutcomeShape({ ...proposal, body: "```ts\nx\n```" }), "any other fence is fine").toMatchObject({ outcome: "agent_issue_proposed" });
  });

  it.each([
    [{ agent: "Not Kebab" }, "no valid agent id"],
    [{ title: "  " }, "no title"],
    [{ title: 3 }, "no title"],
    [{ title: "t".repeat(201) }, "the title is over 200"],
    [{ body: "\n" }, "no body"],
    [{ body: "b".repeat(60_001) }, "the body is over 60000"],
    [{ body: "x\n```json\n{}\n```" }, "json fence"],
    [{ body: "x\n```` JSON\n{}\n````" }, "json fence"],
    [{ body: "<!-- agent-outcome:build-triage -->" }, "agent-outcome marker"],
    [{ body: "<!-- specialist-agent:some-agent -->" }, "specialist-agent marker"],
    [{ body: "<!--specialist-agent:other" }, "specialist-agent marker"],
  ])("a malformed proposal reads as agent_noop, saying why: %j", (over, why) => {
    expect(parseOutcomeShape({ ...proposal, ...over })).toEqual({
      outcome: "agent_noop",
      agent: "agent" in over ? null : "some-agent",
      reason: expect.stringContaining(why),
    });
  });

  describe("with several issues", () => {
    const item = (n: number, body = "B") => ({ title: `T${n}`, body });
    const items = (n: number) => Array.from({ length: n }, (_, i) => item(i));
    const report = (issues: unknown, over = {}) => ({ outcome: "agent_issue_proposed", agent: "some-agent", issues, ...over });

    it("accepts 1 to 5, each title on one line, up to 50000 characters in all; it survives being parsed again", () => {
      for (const n of [1, 5]) expect(parseOutcomeShape(report(items(n)))).toEqual(report(items(n)));
      expect(parseOutcomeShape(report([{ title: " a\n b ", body: "B" }]))).toEqual(report([{ title: "a b", body: "B" }]));
      const full = report([item(1, "b".repeat(25_000)), item(2, "b".repeat(24_996))]);
      expect(parseOutcomeShape(full)).toEqual(full);
    });

    it.each([
      ["none", report([]), "a list of 1 to 5"],
      ["six", report(items(6)), "a list of 1 to 5"],
      ["not a list", report("x"), "a list of 1 to 5"],
      ["a bad item", report([item(1), { title: "T2" }]), "issue 2: no body"],
      ["an item that isn't an object", report([item(1), null]), "issue 2: no title"],
      ["a json fence in one", report([item(1, "```json\n{}\n```"), item(2)]), "issue 1: the body has a json fence"],
      ["a long title in one", report([item(1), { title: "t".repeat(201), body: "B" }]), "issue 2: the title is over 200"],
      ["the same title twice", report([item(1), { title: " T1 ", body: "other" }]), "issue 2: the same title"],
      ["over the total", report([item(1, "b".repeat(25_000)), item(2, "b".repeat(24_997))]), "over 50000 characters in total"],
      ["a title as well", report(items(2), { title: "T" }), "both issues and a title"],
    ])("%s: the whole report is malformed", (_n, value, why) => {
      expect(parseOutcomeShape(value)).toEqual({ outcome: "agent_noop", agent: "some-agent", reason: expect.stringContaining(why) });
    });
  });

  it("agent_noop needs a reason, cut to 500 characters; it survives being parsed again", () => {
    const noop = parseOutcomeShape({ outcome: "agent_noop", agent: "some-agent", reason: "r".repeat(600) });
    expect(noop).toEqual({ outcome: "agent_noop", agent: "some-agent", reason: "r".repeat(500) });
    expect(parseOutcomeShape(noop)).toEqual(noop);
    expect(parseOutcomeShape({ outcome: "agent_noop", reason: "x" })).toEqual({ outcome: "agent_noop", agent: null, reason: "x" });
    expect(parseOutcomeShape({ outcome: "agent_noop", agent: "some-agent" })).toBeNull();
  });

  it("agent_reply and agent_plan_agreed need a valid agent; agent_needs_person a decision too, cut to 300 characters", () => {
    for (const outcome of ["agent_reply", "agent_plan_agreed"]) {
      expect(parseOutcomeShape({ outcome, agent: "some-agent" })).toEqual({ outcome, agent: "some-agent" });
      expect(parseOutcomeShape({ outcome, agent: "Not Kebab" })).toBeNull();
      expect(parseOutcomeShape({ outcome })).toBeNull();
    }
    const needs = { outcome: "agent_needs_person", agent: "some-agent", decision: "d".repeat(400) };
    expect(parseOutcomeShape(needs)).toEqual({ ...needs, decision: "d".repeat(300) });
    expect(parseOutcomeShape({ ...needs, agent: undefined })).toBeNull();
    expect(parseOutcomeShape({ ...needs, decision: " " })).toBeNull();
  });
});

describe("parseOutcomeShape — general rejects", () => {
  it("rejects an unrecognised outcome name", () => {
    expect(parseOutcomeShape({ outcome: "something_else" })).toBeNull();
  });

  it("rejects non-object input", () => {
    expect(parseOutcomeShape(null)).toBeNull();
    expect(parseOutcomeShape("build_succeeded")).toBeNull();
    expect(parseOutcomeShape(undefined)).toBeNull();
  });
});
