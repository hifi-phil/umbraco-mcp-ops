import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeWithMarker, openWithMarker, timedOutAtGitHub, waitListed } from "./github.js";

const d = (over: Partial<Parameters<typeof timedOutAtGitHub>[0]>) => ({ statusCode: 200, status: "OK", duration: 0.2, response: "", ...over });

describe("timedOutAtGitHub", () => {
  it("is true for GitHub's timeout status", () => {
    expect(timedOutAtGitHub(d({ statusCode: 0, status: "Timed out" }))).toBe(true);
  });
  it("is true for no answer after 9 s or more", () => {
    expect(timedOutAtGitHub(d({ statusCode: 0, status: "", duration: 10 }))).toBe(true);
  });
  it("is false for a Worker error with a body", () => {
    expect(timedOutAtGitHub(d({ statusCode: 500, status: "Internal Server Error", duration: 9.8, response: '{"outcome":"error"}' }))).toBe(false);
  });
  it("is false for an empty 5xx from the Worker", () => {
    expect(timedOutAtGitHub(d({ statusCode: 504, status: "Bad Gateway", duration: 10 }))).toBe(false);
  });
  it("is false for a Worker-side 504 or 408 whose status text says timeout", () => {
    expect(timedOutAtGitHub(d({ statusCode: 504, status: "Gateway Timeout", duration: 10 }))).toBe(false);
    expect(timedOutAtGitHub(d({ statusCode: 408, status: "Request Timeout", duration: 1 }))).toBe(false);
  });
  it("draws the line at 9 s", () => {
    expect(timedOutAtGitHub(d({ statusCode: 0, status: "", duration: 9 }))).toBe(true);
    expect(timedOutAtGitHub(d({ statusCode: 0, status: "", duration: 8.9 }))).toBe(false);
  });
  it("is false for a late 202 or 200", () => {
    expect(timedOutAtGitHub(d({ statusCode: 202, duration: 9.5, response: '{"accepted":true}' }))).toBe(false);
    expect(timedOutAtGitHub(d({ statusCode: 200, duration: 9.5 }))).toBe(false);
  });
  it("is false for the missing-field defaults", () => {
    expect(timedOutAtGitHub(d({ statusCode: 0, status: "", duration: 0 }))).toBe(false);
  });
});

describe("script-issue helpers", () => {
  const MARK = "<!-- e2e-agent: made-up -->";
  type Call = { method: string; url: string; body?: unknown };
  const calls: Call[] = [];
  let listing: unknown[] = [];

  beforeEach(() => {
    process.env.GITHUB_TOKEN = "test-token";
    calls.length = 0;
    listing = [];
    vi.stubGlobal("fetch", async (url: string, init: { method: string; body?: string }) => {
      calls.push({ method: init.method, url, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
      return new Response(JSON.stringify(init.method === "GET" ? listing : {}), { status: 200 });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("openWithMarker skips pull requests, other markers and empty bodies", async () => {
    listing = [
      { number: 5, body: MARK },
      { number: 6, body: MARK, pull_request: {} },
      { number: 7, body: "<!-- e2e-agent: someone-else -->" },
      { number: 8, body: null },
    ];
    expect(await openWithMarker(MARK)).toEqual([5]);
  });

  it("closeWithMarker closes each stale script issue as not planned and nothing else", async () => {
    listing = [
      { number: 5, body: MARK },
      { number: 6, body: MARK, pull_request: {} },
      { number: 7, body: "<!-- e2e-agent: someone-else -->" },
      { number: 3, body: MARK },
    ];
    await closeWithMarker(MARK);
    const patches = calls.filter((c) => c.method === "PATCH");
    expect(patches.map((c) => c.url.split("/").pop())).toEqual(["5", "3"]);
    for (const p of patches) expect(p.body).toEqual({ state: "closed", state_reason: "not_planned" });
  });

  it("closeWithMarker does nothing when no script issue is open", async () => {
    await closeWithMarker(MARK);
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });

  it("openWithMarker asks for open issues only", async () => {
    await openWithMarker(MARK);
    expect(calls[0]?.url).toContain("state=open");
  });

  it("waitListed resolves once the number is in the open list", async () => {
    listing = [{ number: 9, body: MARK }];
    await expect(waitListed(9, MARK, 5_000)).resolves.toBeUndefined();
  });

  it("waitListed keeps polling until a lagging list shows the number", async () => {
    vi.useFakeTimers();
    listing = [];
    let settled = false;
    const p = waitListed(9, MARK, 5_000).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    listing = [{ number: 9, body: MARK }];
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    expect(settled).toBe(true);
    expect(calls.filter((c) => c.method === "GET").length).toBeGreaterThanOrEqual(2);
  });

  it("waitListed throws at the timeout when the number never shows", async () => {
    vi.useFakeTimers();
    listing = [{ number: 4, body: MARK }];
    const p = waitListed(9, MARK, 2_500);
    const assertion = expect(p).rejects.toThrow("#9 not in the open issue list");
    await vi.advanceTimersByTimeAsync(4_000);
    await assertion;
  });
});
