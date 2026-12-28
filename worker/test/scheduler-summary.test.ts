// The daily merge summary on the Scheduler's alarm (21-merge-triage.md).
import { afterEach, describe, expect, it, vi } from "vitest";
import { copenhagenOffsetMinutes, nextSummaryAt, Scheduler, type SchedulerEnv } from "../src/scheduler";
import { summaryText } from "../src/routines-client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const at = (iso: string) => Date.parse(iso);

describe("nextSummaryAt: 08:00 Europe/Copenhagen", () => {
  it("knows winter and summer time", () => {
    expect(copenhagenOffsetMinutes(at("2026-12-27T12:00:00Z"))).toBe(60);
    expect(copenhagenOffsetMinutes(at("2026-07-01T12:00:00Z"))).toBe(120);
  });

  it("today if it's before 08:00 there, else tomorrow", () => {
    expect(nextSummaryAt(at("2026-12-27T06:59:00Z"))).toBe(at("2026-12-27T07:00:00Z"));
    expect(nextSummaryAt(at("2026-12-27T07:00:00Z"))).toBe(at("2026-12-28T07:00:00Z"));
    expect(nextSummaryAt(at("2026-07-01T05:00:00Z"))).toBe(at("2026-07-01T06:00:00Z"));
    expect(nextSummaryAt(at("2026-12-27T23:30:00Z"))).toBe(at("2026-12-28T07:00:00Z"));
  });

  it("across a clock change", () => {
    // 29-03-2026: clocks go forward at 02:00 local, so 08:00 that day is 06:00 UTC.
    expect(nextSummaryAt(at("2026-03-28T08:00:00Z"))).toBe(at("2026-03-29T06:00:00Z"));
    // 25-10-2026: clocks go back, so 08:00 that day is 07:00 UTC.
    expect(nextSummaryAt(at("2026-10-24T07:00:00Z"))).toBe(at("2026-10-25T07:00:00Z"));
  });
});

function setup(merges: { owner: string; repo: string; issue_number: number }[], over: Partial<SchedulerEnv> = {}) {
  let alarm: number | null = null;
  const kv = new Map<string, unknown>();
  const storage = {
    getAlarm: vi.fn(async () => alarm),
    setAlarm: vi.fn(async (t: number) => {
      alarm = t;
    }),
    get: vi.fn(async (k: string) => kv.get(k)),
    put: vi.fn(async (k: string, v: unknown) => {
      kv.set(k, v);
    }),
  };
  const queries: { sql: string; args: unknown[] }[] = [];
  const env: SchedulerEnv = {
    GITHUB_APP_TOKEN: "t",
    REPO_ROUTINES_JSON: JSON.stringify({ "hifi-phil/umbraco-mcp-ops": { fireUrl: "https://fire.example/ops", token: "rt" } }),
    SUMMARY_REPO: "hifi-phil/umbraco-mcp-ops",
    DB: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => {
          queries.push({ sql, args });
          return {
            all: async () => ({ results: sql.includes("merge_triage_allowed") ? merges : [] }),
            run: async () => ({}),
          };
        },
      }),
    } as unknown as D1Database,
    ISSUE_COORDINATOR: {} as DurableObjectNamespace,
    ...over,
  };
  const fires: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://fire.example")) {
        fires.push(JSON.parse(init!.body as string).text);
        return new Response("{}");
      }
      return Response.json([]); // GitHub: nothing open with a trigger label
    }),
  );
  const s = new Scheduler({ storage } as unknown as DurableObjectState, env);
  return { s, storage, kv, queries, fires, alarm: () => alarm };
}

describe("the merge summary", () => {
  it("the alarm is never set past the next 08:00", async () => {
    vi.useFakeTimers({ now: at("2026-12-27T06:50:00Z"), toFake: ["Date"] });
    const t = setup([]);
    await t.s.fetch(new Request("https://scheduler/ensure", { method: "POST" }));
    expect(t.alarm()).toBe(at("2026-12-27T07:00:00Z"));
  });

  it("once due: fires the PRs since the last summary to the summary repo's routine, logs it, and sets the next", async () => {
    vi.useFakeTimers({ now: at("2026-12-27T07:00:05Z"), toFake: ["Date"] });
    const t = setup([
      { owner: "hifi-phil", repo: "ops-test-umbraco-forms-mcp-dev", issue_number: 130 },
      { owner: "hifi-phil", repo: "ops-test-umbraco-forms-mcp-dev", issue_number: 130 },
      { owner: "hifi-phil", repo: "umbraco-mcp-ops", issue_number: 680 },
    ]);
    t.kv.set("summaryDue", at("2026-12-27T07:00:00Z"));
    t.kv.set("summaryLast", at("2026-12-26T07:00:02Z"));
    await t.s.alarm();
    expect(t.fires).toHaveLength(1);
    expect(t.fires[0]).toContain("scheduled=merge-summary since=2026-12-26T07:00:02.000Z prs=hifi-phil/ops-test-umbraco-forms-mcp-dev#130,hifi-phil/umbraco-mcp-ops#680");
    expect(t.fires[0]).not.toMatch(/route=[a-z-]+ repo=\S+ number=\d+/);
    const read = t.queries.find((q) => q.sql.includes("merge_triage_allowed"))!;
    expect(read.args).toEqual(["2026-12-26 07:00:02"]);
    expect(t.queries.some((q) => q.args.includes("merge_summary"))).toBe(true);
    expect(t.kv.get("summaryDue")).toBe(at("2026-12-28T07:00:00Z"));
    expect(t.kv.get("summaryLast")).toBe(at("2026-12-27T07:00:05Z"));
  });

  it("nothing merged itself: no fire, and the next is set", async () => {
    vi.useFakeTimers({ now: at("2026-12-27T07:00:05Z"), toFake: ["Date"] });
    const t = setup([]);
    t.kv.set("summaryDue", at("2026-12-27T07:00:00Z"));
    await t.s.alarm();
    expect(t.fires).toHaveLength(0);
    expect(t.kv.get("summaryDue")).toBe(at("2026-12-28T07:00:00Z"));
  });

  it("a failed fire keeps the window and doesn't loop the alarm", async () => {
    vi.useFakeTimers({ now: at("2026-12-27T07:00:05Z"), toFake: ["Date"] });
    const t = setup([{ owner: "hifi-phil", repo: "umbraco-mcp-ops", issue_number: 680 }]);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.startsWith("https://fire.example") ? new Response("rate limited", { status: 400 }) : Response.json([]))));
    t.kv.set("summaryDue", at("2026-12-27T07:00:00Z"));
    t.kv.set("summaryLast", at("2026-12-26T07:00:00Z"));
    await t.s.alarm();
    expect(t.kv.get("summaryLast")).toBe(at("2026-12-26T07:00:00Z"));
    expect(t.kv.get("summaryDue")).toBe(at("2026-12-27T07:00:00Z"));
    expect(t.alarm()!).toBeGreaterThan(Date.now() + 10 * 60_000);
  });

  it("no SUMMARY_REPO: no summary, and the alarm keeps the sweep's cadence", async () => {
    vi.useFakeTimers({ now: at("2026-12-27T06:50:00Z"), toFake: ["Date"] });
    const t = setup([{ owner: "hifi-phil", repo: "umbraco-mcp-ops", issue_number: 680 }], { SUMMARY_REPO: undefined });
    await t.s.alarm();
    expect(t.fires).toHaveLength(0);
    expect(t.alarm()).toBe(at("2026-12-27T07:50:00Z"));
  });

  it("the fire text names the window and the PRs", () => {
    expect(summaryText("2026-12-26T07:00:00.000Z", ["o/r#1", "o/r#2"])).toMatch(/scheduled=merge-summary since=2026-12-26T07:00:00\.000Z prs=o\/r#1,o\/r#2\./);
  });
});
