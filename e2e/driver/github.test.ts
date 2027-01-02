import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeWithMarker, deliveriesSince, deliveryDetail, listedForOtherRepo, openWithMarker, RATE_LIMIT_CAP_MS, timedOutAtGitHub, waitListed, type Hook } from "./github.js";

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

describe("a rate-limited answer", () => {
  const MSG = JSON.stringify({ message: "API rate limit exceeded for integration ID 1234567. If you reach out to GitHub Support for help, please include the request ID.", documentation_url: "https://docs.github.com/rest" });
  const hook: Hook = { base: "/app/hook", token: async () => "jwt" };
  const detail = JSON.stringify({ guid: "g", event: "issues", action: "opened", status_code: 200, request: { payload: { issue: { number: 3 }, repository: { full_name: "o/r" } } }, response: { payload: "{}" } });
  const limited = (status: number, headers: Record<string, string>, body = MSG) => new Response(body, { status, headers });
  let answers: Response[];
  let calls: number;

  beforeEach(() => {
    process.env.GITHUB_TOKEN = "test-token";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-02T10:00:00Z"));
    calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return answers.shift()!;
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("waits retry-after seconds, then tries again", async () => {
    answers = [limited(403, { "retry-after": "30" }), new Response(detail, { status: 200 })];
    const done = vi.fn();
    const p = deliveryDetail(hook, "1").then(done);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(done).not.toHaveBeenCalled();
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await p;
    expect(calls).toBe(2);
  });

  it("with only x-ratelimit-reset, waits until that time", async () => {
    const reset = Math.floor(Date.now() / 1000) + 90;
    answers = [limited(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), new Response(detail, { status: 200 })];
    const done = vi.fn();
    const p = deliveryDetail(hook, "1").then(done);
    await vi.advanceTimersByTimeAsync(89_000);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await p;
    expect(calls).toBe(2);
  });

  it("retries a 429 too", async () => {
    answers = [limited(429, { "retry-after": "1" }, "slow down"), new Response(detail, { status: 200 })];
    const p = deliveryDetail(hook, "1");
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await p).numbers).toEqual([3]);
  });

  it("fails a 403 that isn't a rate limit at once, without waiting", async () => {
    answers = [limited(403, { "x-ratelimit-remaining": "4000" }, '{"message":"Resource not accessible by integration"}')];
    await expect(deliveryDetail(hook, "1")).rejects.toThrow(/failed: 403 .*Resource not accessible/);
    expect(calls).toBe(1);
  });

  it("when the limit hasn't cleared within the cap, fails saying so, with limit, remaining and reset", async () => {
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const headers = { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) };
    answers = [limited(403, headers), limited(403, headers)];
    const failed = deliveryDetail(hook, "1").then(
      () => "passed",
      (e: Error) => e.message,
    );
    await vi.advanceTimersByTimeAsync(RATE_LIMIT_CAP_MS);
    const message = await failed;
    expect(message).toMatch(/rate limit not cleared/);
    expect(message).toContain("limit=5000");
    expect(message).toContain("remaining=0");
    expect(message).toContain(`reset=${reset}`);
  });

  it("gives up after waiting repeatedly past the cap, never passing unchecked", async () => {
    const headers = { "retry-after": "120", "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" };
    answers = Array.from({ length: 10 }, () => limited(403, headers));
    const failed = deliveryDetail(hook, "1").then(
      () => "passed",
      (e: Error) => e.message,
    );
    await vi.advanceTimersByTimeAsync(RATE_LIMIT_CAP_MS + 1000);
    expect(await failed).toMatch(/rate limit not cleared.*remaining=0/);
    expect(calls).toBe(3); // waited 120 s twice, the third answer would need more than the cap
  });
});

describe("skipping other repos' deliveries", () => {
  it("skips only what the list shows is for another repo", () => {
    expect(listedForOtherRepo({ repository_id: 9 }, 1)).toBe(true);
    expect(listedForOtherRepo({ repository_id: 1 }, 1)).toBe(false);
  });
  it("reads the detail when the list can't show the repo (null, missing, or our id unknown)", () => {
    expect(listedForOtherRepo({ repository_id: null }, 1)).toBe(false);
    expect(listedForOtherRepo({}, 1)).toBe(false);
    expect(listedForOtherRepo({ repository_id: 9 }, undefined)).toBe(false);
  });
  it("deliveriesSince keeps repository_id from the list", async () => {
    process.env.GITHUB_TOKEN = "test-token";
    vi.stubGlobal("fetch", async () => new Response('[{"id":12345678901234567,"guid":"g","event":"issues","action":"opened","redelivery":false,"delivered_at":"2027-01-02T10:00:00Z","repository_id":42}]', { status: 200 }));
    const out = await deliveriesSince({ base: "/app/hook", token: async () => "jwt" }, "2027-01-01T00:00:00Z");
    vi.unstubAllGlobals();
    expect(out).toMatchObject([{ id: "12345678901234567", repository_id: 42 }]);
  });
});
