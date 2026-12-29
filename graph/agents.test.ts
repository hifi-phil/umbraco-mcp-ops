import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentControl, agentOfControl, capsOf, copenhagen, globMatches, homeIssue, homeMarker, isAgentId, isDue, parseAgents, raisedBody, raisedBy, reviewsPull } from "./agents";

describe("parseAgents — agents.json, checked", () => {
  it("reads a valid entry, with defaults for what it leaves out", () => {
    const { agents, errors } = parseAgents(JSON.stringify({ agents: [{ id: "made-up", schedule: 6, hooks: ["raise"], paths: ["**/x"], budget: { raisesPerDay: 1 }, repos: { "o/r": { k: 1 } } }, { id: "bare" }] }));
    expect(errors).toEqual([]);
    expect(agents).toEqual([
      { id: "made-up", schedule: 6, hooks: ["raise"], paths: ["**/x"], budget: { raisesPerDay: 1 }, repos: { "o/r": { k: 1 } } },
      { id: "bare", schedule: null, hooks: [], paths: [], budget: {} },
    ]);
  });

  it("skips an invalid entry and says why, and keeps the rest", () => {
    const { agents, errors } = parseAgents(
      JSON.stringify([{ id: "ok" }, { id: "Bad Id" }, { id: "late", schedule: 24 }, { id: "hook", hooks: ["nope"] }, { id: "ok" }, "x", { id: "bud", budget: { a: "b" } }]),
    );
    expect(agents.map((a) => a.id)).toEqual(["ok"]);
    expect(errors).toHaveLength(6);
    expect(errors[0]).toContain("agent Bad Id");
    expect(errors.join("\n")).toContain("repeated id");
  });

  it("the budget's caps are whole numbers, 0 or more; one left out is 1", () => {
    const budgets = [{ raisesPerDay: -1 }, { openIssues: 1.5 }, { raisesPerDay: 0, openIssues: 3 }, {}];
    const { agents, errors } = parseAgents(JSON.stringify(budgets.map((budget, i) => ({ id: `a${i}`, budget }))));
    expect(errors).toEqual([expect.stringContaining("agent a0: budget's raisesPerDay and openIssues"), expect.stringContaining("agent a1:")]);
    expect(agents.map(capsOf)).toEqual([
      { raisesPerDay: 0, openIssues: 3 },
      { raisesPerDay: 1, openIssues: 1 },
    ]);
  });

  it("a file that isn't JSON, or holds no list, has no agents", () => {
    expect(parseAgents("{").agents).toEqual([]);
    expect(parseAgents("{}").errors).toEqual(["agents.json holds no list of agents"]);
    expect(parseAgents("{}").unusable).toBe(true);
    expect(parseAgents("[]").unusable).toBeUndefined();
  });

  it("the shipped plugins/specialist-agents/agents.json is valid", () => {
    const { agents, errors } = parseAgents(readFileSync(new URL("../plugins/specialist-agents/agents.json", import.meta.url), "utf8"));
    expect(errors).toEqual([]);
    expect(agents.length).toBeGreaterThan(0);
  });
});

describe("which PRs an agent reviews", () => {
  it.each([
    ["**/__tests__/**", "__tests__/a.ts", true],
    ["**/__tests__/**", "src/deep/__tests__/x/a.ts", true],
    ["**/__tests__/**", "src/my__tests__/a.ts", false],
    ["**/*.test.*", "a.test.ts", true],
    ["**/*.test.*", "src/a.test.ts", true],
    ["**/*.test.*", "src/atest.ts", false],
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/deep/a.ts", false],
    ["v?/dev", "v9/dev", true],
    ["v?/dev", "v17/dev", false],
    ["v*/dev", "v17/dev", true],
    ["v*/dev", "dev", false],
    ["a+(b).ts", "a+(b).ts", true],
  ])("globMatches(%s, %s) is %s", (glob, path, want) => {
    expect(globMatches(glob, path)).toBe(want);
  });

  const agent = (over: object) => {
    const parsed = parseAgents(JSON.stringify([{ id: "made-up", hooks: ["review"], paths: ["**/*.md", "docs/**"], ...over }]));
    expect(parsed.errors).toEqual([]);
    return parsed.agents[0]!;
  };

  it("one with the review hook, when any changed file matches any of its paths", () => {
    expect(reviewsPull(agent({}), ["src/a.ts", "README.md"], "dev")).toBe(true);
    expect(reviewsPull(agent({}), ["src/a.ts"], "dev")).toBe(false);
    expect(reviewsPull(agent({ paths: [] }), ["README.md"], "dev"), "no paths: no PR").toBe(false);
    expect(reviewsPull(agent({ hooks: ["raise"] }), ["README.md"], "dev")).toBe(false);
  });

  it("`base` limits it to PRs into a matching branch; it must be a glob", () => {
    expect(reviewsPull(agent({ base: "v*/dev" }), ["README.md"], "v17/dev")).toBe(true);
    expect(reviewsPull(agent({ base: "v*/dev" }), ["README.md"], "dev")).toBe(false);
    for (const base of ["", 1, ["dev"]]) expect(parseAgents(JSON.stringify([{ id: "made-up", base }])).errors).toEqual(["agent made-up: base must be a glob"]);
  });
});

describe("ids, switches and markers", () => {
  it("an id is kebab-case", () => {
    expect(isAgentId("some-agent")).toBe(true);
    expect(isAgentId("Some")).toBe(false);
    expect(isAgentId("a b")).toBe(false);
    expect(isAgentId(1)).toBe(false);
  });
  it("a switch is `agent:<id>` in repo_controls, and reads back", () => {
    expect(agentControl("some-agent")).toBe("agent:some-agent");
    expect(agentOfControl("agent:some-agent")).toBe("some-agent");
    expect(agentOfControl("sweep")).toBeNull();
    expect(agentOfControl("agent:BAD")).toBeNull();
    expect(homeMarker("some-agent")).toBe("<!-- specialist-agent:some-agent -->");
  });
});

describe("the issues the Worker makes", () => {
  it("raisedBy: whose an issue is, null for one no agent raised or a marker that isn't an id", () => {
    expect(raisedBy(raisedBody("some-agent", "A plan."))).toBe("some-agent");
    expect(raisedBy("A plan.")).toBeNull();
    expect(raisedBy("<!-- specialist-agent:-x -->")).toBeNull();
  });

  it("a home issue and a raised one each carry the agent's marker", () => {
    expect(homeIssue("some-agent").title).toBe("Specialist agent: some-agent");
    expect(homeIssue("some-agent").body).toContain(homeMarker("some-agent"));
    expect(raisedBody("some-agent", "Text.")).toBe(
      "Text.\n\n<!-- specialist-agent:some-agent -->\nRaised by the `some-agent` specialist agent (Automatic, from the orchestrator.)",
    );
  });
});

describe("agents.json and the agent skills match", () => {
  const root = new URL("..", import.meta.url).pathname;
  const skills = join(root, "plugins/specialist-agents/skills");
  const ids = parseAgents(readFileSync(join(root, "plugins/specialist-agents/agents.json"), "utf8")).agents.map((a) => a.id);
  const dirs = readdirSync(skills).filter((d) => d.startsWith("agent-"));
  it("every entry has plugins/specialist-agents/skills/agent-<id>/SKILL.md", () => {
    const missing = ids.filter((id) => !dirs.includes(`agent-${id}`) || !statSync(join(skills, `agent-${id}`, "SKILL.md"), { throwIfNoEntry: false }));
    expect(missing).toEqual([]);
  });
  it("every entry with the review hook has the `## Review` section review-loop gives its reviewer", () => {
    const reviewers = parseAgents(readFileSync(join(root, "plugins/specialist-agents/agents.json"), "utf8")).agents.filter((a) => a.hooks.includes("review"));
    const without = reviewers.filter((a) => !/^## Review$/m.test(readFileSync(join(skills, `agent-${a.id}`, "SKILL.md"), "utf8")));
    expect(without.map((a) => a.id)).toEqual([]);
  });
  // review-loop's Step 2b is skill text no automated run covers; these pin the rules the issue's Tested by lists.
  describe("review-loop Step 2b keeps its rules", () => {
    const skill = readFileSync(join(root, "plugins/mcp-issue-loop/skills/review-loop/SKILL.md"), "utf8");
    const step = skill.slice(skill.indexOf("## Step 2b"), skill.indexOf("## Step 3"));
    it("runs only when its own review would pass, with findings or a block meaning no specialist", () => {
      expect(step).toMatch(/your review would pass/);
      expect(step).toMatch(/with findings or a block of your own, report those and run no specialist/);
    });
    it("spawns general-purpose subagents and never fork", () => {
      expect(step).toMatch(/`general-purpose`/);
      expect(step).toMatch(/Never use\s+`fork`/);
    });
    it("hands the subagent a fetched diff, not a git command, and a Cannot review reply is nothing usable", () => {
      expect(step).toMatch(/Never a `git diff`/);
      expect(step).toMatch(/Cannot review/);
      expect(step).toMatch(/Nothing usable/);
    });
    it("a repeat of an answered thread is not counted again", () => {
      expect(step).toMatch(/same problem as an earlier\s+thread you marked answered/);
    });
    it("an agent that fails twice is review_blocked, never a pass", () => {
      expect(step).toMatch(/verdict is `review_blocked`/);
      expect(step).toMatch(/Never\s+report a pass/);
    });
  });
  it("every agent skill has an entry", () => {
    expect(dirs.filter((d) => !ids.includes(d.slice("agent-".length)))).toEqual([]);
  });
});

describe("no pilot agent is named in the code", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      if (f === "node_modules") return [];
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : [];
    });
  it("test-improver and line-porter appear nowhere under worker/src or graph/", () => {
    const root = new URL("..", import.meta.url).pathname;
    const hits = [...walk(join(root, "graph")), ...walk(join(root, "worker/src"))].filter((f) => /test-improver|line-porter/.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });
});

describe("isDue — once a day, from the hour, in Copenhagen", () => {
  const at = (iso: string) => Date.parse(iso);

  it("the hour and date follow Copenhagen's, winter and summer, midnight included", () => {
    expect(copenhagen(at("2026-12-28T05:00:00Z"))).toEqual({ date: "2026-12-28", hour: 6 });
    expect(copenhagen(at("2026-07-01T04:00:00Z"))).toEqual({ date: "2026-07-01", hour: 6 });
    expect(copenhagen(at("2026-12-28T23:10:00Z"))).toEqual({ date: "2026-12-29", hour: 0 });
  });

  it("not before the hour, then until it has run that Copenhagen date", () => {
    expect(isDue(6, at("2026-12-28T04:59:00Z"), undefined)).toBe(false);
    expect(isDue(6, at("2026-12-28T05:00:00Z"), undefined)).toBe(true);
    expect(isDue(6, at("2026-12-28T20:00:00Z"), "2026-12-27")).toBe(true);
    expect(isDue(6, at("2026-12-28T20:00:00Z"), "2026-12-28")).toBe(false);
    expect(isDue(null, at("2026-12-28T20:00:00Z"), undefined), "no schedule").toBe(false);
  });
});
