import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchText, fireRoutine, retryAfterMs, routineTargetFor } from "../src/routines-client";
import { FireRateLimited } from "../src/coordinate/types";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const env = {
  REPO_ROUTINES_JSON: JSON.stringify({
    "hifi-phil/umbraco-mcp-ops": { fireUrl: "https://routines.example/fire/ops", token: "tok-ops" },
    "umbraco/Umbraco-CMS-MCP-Editor": { fireUrl: "https://routines.example/fire/editor", token: "tok-editor" },
  }),
};

describe("routineTargetFor", () => {
  it("picks the repo's own Fire URL and token", () => {
    expect(routineTargetFor(env, "hifi-phil", "umbraco-mcp-ops")).toEqual({
      fireUrl: "https://routines.example/fire/ops",
      token: "tok-ops",
    });
    expect(routineTargetFor(env, "umbraco", "Umbraco-CMS-MCP-Editor").token).toBe("tok-editor");
  });

  it("matches owner/repo case-insensitively, as GitHub does", () => {
    expect(routineTargetFor(env, "Hifi-Phil", "UMBRACO-MCP-OPS").token).toBe("tok-ops");
    expect(routineTargetFor(env, "umbraco", "umbraco-cms-mcp-editor").token).toBe("tok-editor");
  });

  it("an unconfigured repo, or an entry missing url/token, is a loud config error", () => {
    expect(() => routineTargetFor(env, "someone", "else")).toThrow(/No loop-dispatch routine.*someone\/else/);
    const partial = { REPO_ROUTINES_JSON: JSON.stringify({ "a/b": { fireUrl: "https://x" } }) };
    expect(() => routineTargetFor(partial, "a", "b")).toThrow(/No loop-dispatch routine/);
  });

  it("malformed JSON -> a clear error", () => {
    expect(() => routineTargetFor({ REPO_ROUTINES_JSON: "not json" }, "a", "b")).toThrow(/not valid JSON/);
  });
});

describe("dispatchText", () => {
  it("carries route-event.sh's result line, exactly as the workflow sends it", () => {
    const text = dispatchText("merge-flow", "hifi-phil", "umbraco-mcp-ops", 126);
    expect(text).toContain("routed at the edge: route=merge-flow repo=hifi-phil/umbraco-mcp-ops number=126.");
    expect(text).toContain("Run the loop-dispatch skill");
  });

  it("says nothing of orchestrated mode: no loop reads it any more", () => {
    const text = dispatchText("issue-build-loop", "hifi-phil", "umbraco-mcp-ops", 7);
    expect(text).not.toMatch(/orchestrated/i);
    expect(text).toMatch(/quiet no-op if not\.$/);
  });

  it("a merge-flow fire names the approved head after the number (#594); none, nothing added", () => {
    expect(dispatchText("merge-flow", "hifi-phil", "umbraco-mcp-ops", 126, undefined, "abc123")).toContain(
      "route=merge-flow repo=hifi-phil/umbraco-mcp-ops number=126 sha=abc123.",
    );
    expect(dispatchText("merge-flow", "hifi-phil", "umbraco-mcp-ops", 126)).not.toContain("sha=");
  });

  it("a review-loop fire names the specialist agent that also reviews the PR, after the route (#705); none, the text is as before", () => {
    const fire = (agent?: string) => dispatchText("review-loop", "hifi-phil", "umbraco-mcp-ops", 9, "tok.sig", undefined, agent);
    expect(fire("made-up")).toContain("route=review-loop agent=made-up repo=hifi-phil/umbraco-mcp-ops number=9. ");
    expect(fire()).toContain("route=review-loop repo=hifi-phil/umbraco-mcp-ops number=9. ");
    expect(fire()).not.toContain("agent=");
  });

  it("carries the run's log_token when there is one, and says nothing of it otherwise", () => {
    expect(dispatchText("issue-build-loop", "hifi-phil", "umbraco-mcp-ops", 7, "tok.sig")).toContain(
      "with the work-log skill: log_token=tok.sig (never post it anywhere).",
    );
    expect(dispatchText("issue-build-loop", "hifi-phil", "umbraco-mcp-ops", 7)).not.toContain("log_token");
  });

  it("the token never breaks the result line the outcome hook reads", () => {
    const text = dispatchText("review-loop", "hifi-phil", "umbraco-mcp-ops", 9, "tok.sig");
    expect(text).toMatch(/route=review-loop repo=hifi-phil\/umbraco-mcp-ops number=9\./);
  });
});

describe("fireRoutine — the session a fire started", () => {
  const SESSION = "session_01HJKLMNOPQRSTUVWXYZ";
  // The API reference's example of a successful fire.
  const documented = { type: "routine_fire", claude_code_session_id: SESSION, claude_code_session_url: `https://claude.ai/code/${SESSION}` };
  const fire = () => fireRoutine(env, "hifi-phil", "umbraco-mcp-ops", 126, "merge-flow");

  it("returns the session id and url from the documented body, after one request", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(documented), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fire()).toEqual({ sessionId: SESSION, sessionUrl: `https://claude.ai/code/${SESSION}` });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // A 2xx is a fire that started a session. Whatever its body, it is never fired again.
  it.each([
    ["an empty body", ""],
    ["a body that isn't JSON", "<html>ok</html>"],
    ["JSON without the fields", JSON.stringify({ type: "routine_fire" })],
    ["JSON that is null", "null"],
    ["JSON that is a string", '"ok"'],
    ["fields of the wrong type", JSON.stringify({ claude_code_session_id: 7, claude_code_session_url: { a: 1 } })],
  ])("%s: a successful fire with no session, and exactly one request", async (_name, text) => {
    const fetchMock = vi.fn(async () => new Response(text, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fire()).toEqual({ sessionId: "", sessionUrl: "" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a body that fails to read is the same: one request, no session, no retry", async () => {
    const broken = new ReadableStream({
      pull() {
        throw new Error("connection reset");
      },
    });
    const fetchMock = vi.fn(async () => new Response(broken, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fire()).toEqual({ sessionId: "", sessionUrl: "" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("only the id given: the url stays empty", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ claude_code_session_id: SESSION }), { status: 200 })));
    expect(await fire()).toEqual({ sessionId: SESSION, sessionUrl: "" });
  });
});

describe("fireRoutine", () => {
  it("POSTs to the repo's Fire URL with its token, the routines beta headers and {text}", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await fireRoutine(env, "hifi-phil", "umbraco-mcp-ops", 126, "merge-flow");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://routines.example/fire/ops");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: "Bearer tok-ops",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "experimental-cc-routine-2026-04-01",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body as string)).toEqual({ text: dispatchText("merge-flow", "hifi-phil", "umbraco-mcp-ops", 126) });
  });

  it("each repo fires its own routine", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await fireRoutine(env, "umbraco", "Umbraco-CMS-MCP-Editor", 7, "issue-build-loop");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://routines.example/fire/editor");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok-editor");
  });

  it("retries a 5xx (like the workflow's curl --retry 3), then succeeds", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 520 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const done = fireRoutine(env, "hifi-phil", "umbraco-mcp-ops", 1, "merge-flow");
    await vi.runAllTimersAsync();
    await done;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives up after 3 attempts on persistent 5xx, with the status in the error", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response("down", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const done = fireRoutine(env, "hifi-phil", "umbraco-mcp-ops", 1, "merge-flow");
    const assertion = expect(done).rejects.toThrow(/Routine fire failed for hifi-phil\/umbraco-mcp-ops.*503/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a 429 is FireRateLimited, at the time the API gave (plus a minute), not retried", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // only the clock: the body stream needs real timers
    vi.setSystemTime(Date.parse("2026-10-21T18:52:57Z"));
    const body = JSON.stringify({ error: { message: "This routine's fire rate limit has been reached. Try again in 31m5s.", type: "rate_limit_error" } });
    const fetchMock = vi.fn(async () => new Response(body, { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    const err = await fireRoutine(env, "hifi-phil", "umbraco-mcp-ops", 1, "review-loop").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FireRateLimited);
    expect((err as FireRateLimited).retryAt).toBe(Date.parse("2026-10-21T18:52:57Z") + (31 * 60 + 5) * 1000 + 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a 429 with no readable wait is deferred 30 minutes (plus the minute)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-10-21T18:00:00Z"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("slow down", { status: 429 })));
    const err = await fireRoutine(env, "hifi-phil", "umbraco-mcp-ops", 1, "review-loop").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FireRateLimited);
    expect((err as FireRateLimited).retryAt).toBe(Date.parse("2026-10-21T18:00:00Z") + 31 * 60_000);
  });

  it("reads the wait in any of h/m/s, and none when there isn't one", () => {
    expect(retryAfterMs("Try again in 30m21s.")).toBe((30 * 60 + 21) * 1000);
    expect(retryAfterMs("try again in 45s")).toBe(45_000);
    expect(retryAfterMs("Try again in 2h3m")).toBe((2 * 3600 + 3 * 60) * 1000);
    expect(retryAfterMs("rate limited")).toBeNull();
  });

  it("does not retry a 4xx (a bad token won't fix itself)", async () => {
    const fetchMock = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fireRoutine(env, "hifi-phil", "umbraco-mcp-ops", 1, "merge-flow")).rejects.toThrow(/401/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an unconfigured repo throws before any network call", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fireRoutine(env, "someone", "else", 1, "merge-flow")).rejects.toThrow(/No loop-dispatch routine/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
