import { describe, expect, it } from "vitest";
import { AGENTS, copenhagen, homeMarker, isAgentId, isAgentRoutine, isDue } from "./agents";
import { ROUTINES } from "./constants/routines";

describe("AGENTS — the registry", () => {
  it("each agent has a kebab-case id of its own, and the skill named after it", () => {
    expect(new Set(AGENTS.map((a) => a.id)).size).toBe(AGENTS.length);
    for (const a of AGENTS) {
      expect(a.id).toMatch(/^[a-z]+(-[a-z]+)*$/);
      expect(a.skill).toBe(`agent-${a.id}`);
    }
  });

  it("test-improver runs daily at 06:00", () => {
    expect(AGENTS.map((a) => [a.id, a.schedule])).toEqual([["test-improver", { hourCopenhagen: 6 }]]);
  });

  it("knows an agent's id, route and home marker", () => {
    expect(isAgentId("test-improver")).toBe(true);
    expect(isAgentId("other")).toBe(false);
    expect(isAgentRoutine(ROUTINES.AGENT_TEST_IMPROVER)).toBe(true);
    expect(isAgentRoutine(ROUTINES.ISSUE_BUILD_LOOP)).toBe(false);
    expect(homeMarker("test-improver")).toBe("<!-- specialist-agent:test-improver -->");
  });
});

describe("isDue — once a day, from the hour, in Copenhagen", () => {
  const at = (iso: string) => Date.parse(iso);
  const six = { hourCopenhagen: 6 };

  it("the hour and date follow Copenhagen's, winter and summer, midnight included", () => {
    expect(copenhagen(at("2026-12-28T05:00:00Z"))).toEqual({ date: "2026-12-28", hour: 6 });
    expect(copenhagen(at("2026-07-01T04:00:00Z"))).toEqual({ date: "2026-07-01", hour: 6 });
    expect(copenhagen(at("2026-12-28T23:10:00Z"))).toEqual({ date: "2026-12-29", hour: 0 });
  });

  it("not before the hour, then until it has run that Copenhagen date", () => {
    expect(isDue(six, at("2026-12-28T04:59:00Z"), undefined)).toBe(false);
    expect(isDue(six, at("2026-12-28T05:00:00Z"), undefined)).toBe(true);
    expect(isDue(six, at("2026-12-28T20:00:00Z"), "2026-12-27")).toBe(true);
    expect(isDue(six, at("2026-12-28T20:00:00Z"), "2026-12-28")).toBe(false);
    expect(isDue(null, at("2026-12-28T20:00:00Z"), undefined), "no schedule").toBe(false);
  });
});
