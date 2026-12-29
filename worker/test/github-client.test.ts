import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addLabel,
  closeIssue,
  createIssue,
  findRaisedIssue,
  getIssue,
  commentOnIssue,
  commentsSince,
  commitInTag,
  getChangedFiles,
  getCheckRuns,
  getCommitParents,
  isInPrBase,
  mergeAddsOnlyBase,
  getLabels,
  getLabelAddedAt,
  getLatestReviewState,
  getPull,
  openWithLabel,
  removeLabel,
} from "../src/github-client";
import { LABELS } from "@orchestrator/graph/constants/labels";

const env = { GITHUB_APP_TOKEN: "test-token" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("no GitHub access configured", () => {
  it("neither the App nor a local token: a call fails, naming what to set (a deployed Worker always has the App)", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(getLabels({}, "hifi-phil", "umbraco-mcp-ops", 412)).rejects.toThrow(/GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("getLabels", () => {
  it("returns the label names from a successful response", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify([{ name: LABELS.AI_READY }, { name: "dependencies" }]), {
          status: 200,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const labels = await getLabels(env, "hifi-phil", "umbraco-mcp-ops", 412);
    expect(labels).toEqual([LABELS.AI_READY, "dependencies"]);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/hifi-phil/umbraco-mcp-ops/issues/412/labels",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("a 404 throws: GitHub also means 'this token can't see the repo' by it, not just 'no labels'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not found", { status: 404 })));
    await expect(getLabels(env, "hifi-phil", "umbraco-mcp-ops", 999)).rejects.toThrow(/404/);
  });

  it("a real error status throws with the response body included", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("rate limited", { status: 403 })));
    await expect(getLabels(env, "hifi-phil", "umbraco-mcp-ops", 412)).rejects.toThrow(/403/);
  });
});

describe("getLabelAddedAt", () => {
  // Fixtures follow GitHub's issue-events REST response (GET /repos/{o}/{r}/issues/{n}/events):
  // a `labeled` event is `{ event, created_at, label: { name, color } }`, checked against issue #649's events.
  // `color` is left out because the code doesn't read it.
  const ev = (event: string, name: string, created_at: string) => ({ event, label: { name }, created_at });
  it("returns the newest labeled event for the label, ignoring other labels, other events and unlabeled", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify([
            ev("labeled", LABELS.AI_DISCUSSING, "2026-12-26T21:00:00Z"),
            ev("unlabeled", LABELS.AI_DISCUSSING, "2026-12-26T21:10:00Z"),
            ev("labeled", LABELS.AI_DISCUSSING, "2026-12-26T21:34:15Z"),
            ev("labeled", LABELS.AI_READY, "2026-12-26T22:00:00Z"),
            { event: "commented", created_at: "2026-12-26T23:00:00Z" },
          ]),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await getLabelAddedAt(env, "hifi-phil", "umbraco-mcp-ops", 649, LABELS.AI_DISCUSSING)).toBe("2026-12-26T21:34:15Z");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/hifi-phil/umbraco-mcp-ops/issues/649/events?per_page=100&page=1",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("null when no labeled event names the label", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([ev("labeled", LABELS.AI_READY, "2026-12-26T21:00:00Z")]), { status: 200 })));
    expect(await getLabelAddedAt(env, "hifi-phil", "umbraco-mcp-ops", 649, LABELS.AI_DISCUSSING)).toBeNull();
  });

  it("follows a full page to the next one", async () => {
    const full = Array.from({ length: 100 }, () => ev("commented", "x", "2026-12-26T20:00:00Z"));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(full), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([ev("labeled", LABELS.AI_DISCUSSING, "2026-12-26T21:34:15Z")]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await getLabelAddedAt(env, "hifi-phil", "umbraco-mcp-ops", 649, LABELS.AI_DISCUSSING)).toBe("2026-12-26T21:34:15Z");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("asks for page 2 by number, and the newest event can be anywhere in the list, with or without a label or time", async () => {
    const full = Array.from({ length: 100 }, () => ev("commented", "x", "2026-12-26T20:00:00Z"));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(full), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            ev("labeled", LABELS.AI_DISCUSSING, "2026-12-26T21:50:00Z"),
            { event: "labeled", created_at: "2026-12-26T21:55:00Z" },
            { event: "labeled", label: { name: LABELS.AI_DISCUSSING } },
            ev("labeled", LABELS.AI_DISCUSSING, "2026-12-26T21:40:00Z"),
          ]),
          { status: 200 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    expect(await getLabelAddedAt(env, "hifi-phil", "umbraco-mcp-ops", 649, LABELS.AI_DISCUSSING)).toBe("2026-12-26T21:50:00Z");
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "https://api.github.com/repos/hifi-phil/umbraco-mcp-ops/issues/649/events?per_page=100&page=1",
      "https://api.github.com/repos/hifi-phil/umbraco-mcp-ops/issues/649/events?per_page=100&page=2",
    ]);
  });

  it("stops after 10 full pages and logs that it did; a shorter last page logs nothing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const full = () => Array.from({ length: 100 }, () => ev("commented", "x", "2026-12-26T20:00:00Z"));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(full()), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await getLabelAddedAt(env, "hifi-phil", "umbraco-mcp-ops", 649, LABELS.AI_DISCUSSING)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect((fetchMock.mock.calls[9] as unknown[])[0]).toContain("page=10");
    expect(err).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("hifi-phil/umbraco-mcp-ops#649"));

    err.mockClear();
    const nine = vi.fn();
    for (let i = 0; i < 9; i++) nine.mockResolvedValueOnce(new Response(JSON.stringify(full()), { status: 200 }));
    nine.mockResolvedValueOnce(new Response(JSON.stringify([ev("commented", "x", "2026-12-26T20:00:00Z")]), { status: 200 }));
    vi.stubGlobal("fetch", nine);
    await getLabelAddedAt(env, "hifi-phil", "umbraco-mcp-ops", 649, LABELS.AI_DISCUSSING);
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it("a failed read throws", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 403 })));
    await expect(getLabelAddedAt(env, "hifi-phil", "umbraco-mcp-ops", 649, LABELS.AI_DISCUSSING)).rejects.toThrow(/403/);
  });
});

describe("gh() retries", () => {
  it.each([502, 503, 504])("a GET that GitHub answers %i is tried once more, after a 1 s pause", async (status) => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("unavailable", { status }))
      .mockResolvedValueOnce(Response.json([{ name: LABELS.AI_READY }]));
    vi.stubGlobal("fetch", fetchMock);
    const labels = getLabels(env, "hifi-phil", "umbraco-mcp-ops", 412);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await labels).toEqual([LABELS.AI_READY]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("only once: a second 503 throws, with the status", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response("Service Unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const labels = getLabels(env, "hifi-phil", "umbraco-mcp-ops", 412);
    const assertion = expect(labels).rejects.toThrow(/503/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a GET answered 500 isn't retried", async () => {
    const fetchMock = vi.fn(async () => new Response("internal error", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getLabels(env, "hifi-phil", "umbraco-mcp-ops", 412)).rejects.toThrow(/500/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a write isn't retried on a 503: GitHub may have applied it", async () => {
    const fetchMock = vi.fn(async () => new Response("Service Unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(addLabel(env, "hifi-phil", "umbraco-mcp-ops", 412, LABELS.AI_READY)).rejects.toThrow(/503/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("openWithLabel", () => {
  it("follows every page, not just the first 100", async () => {
    const page = (n: number, count: number) => Array.from({ length: count }, (_, i) => ({ number: n * 1000 + i }));
    const fetchMock = vi.fn(async (url: string) => {
      const p = Number(new URL(url).searchParams.get("page"));
      return new Response(JSON.stringify(p === 1 ? page(1, 100) : p === 2 ? page(2, 100) : page(3, 7)), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const numbers = await openWithLabel(env, "hifi-phil", "umbraco-mcp-ops", LABELS.AI_READY);
    expect(numbers).toHaveLength(207);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("createIssue / findRaisedIssue / getIssue", () => {
  it("creates an issue with its labels and returns its number; a failure isn't repeated", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ number: 77 }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await createIssue(env, "o", "r", { title: "T", body: "B", labels: [LABELS.AI_AGENT] })).toBe(77);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect([init!.method, url]).toEqual(["POST", "https://api.github.com/repos/o/r/issues"]);
    expect(JSON.parse(init!.body as string)).toEqual({ title: "T", body: "B", labels: [LABELS.AI_AGENT] });
    const failing = vi.fn(async () => new Response("bad gateway", { status: 502 }));
    vi.stubGlobal("fetch", failing);
    await expect(createIssue(env, "o", "r", { title: "T", body: "B" })).rejects.toThrow(/502/);
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it("finds only the author's own open issue with the exact title and marker, never a PR or a home issue", async () => {
    const issue = (number: number, over: object = {}) => ({ number, title: "T", body: "x <m>", labels: [], user: { login: "app[bot]" }, ...over });
    const list = [
      issue(1, { title: "T 2" }),
      issue(2, { body: null }),
      issue(3, { pull_request: {} }),
      issue(4, { labels: [{ name: LABELS.AI_AGENT }] }),
      issue(5, { user: { login: "someone-else" } }),
      issue(6),
    ];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(list)));
    const want = { title: "T", marker: "<m>", author: "app[bot]" };
    expect(await findRaisedIssue(env, "o", "r", want)).toBe(6);
    expect(await findRaisedIssue(env, "o", "r", { ...want, author: null }), "no App (local): any author").toBe(5);
    expect(await findRaisedIssue(env, "o", "r", { ...want, title: "other" })).toBeNull();
  });

  it("getIssue: a missing or deleted (410) issue is null", async () => {
    for (const status of [404, 410]) {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ message: "gone" }, { status })));
      expect(await getIssue(env, "o", "r", 1), String(status)).toBeNull();
    }
  });
});

describe("addLabel / removeLabel", () => {
  it("addLabel POSTs the label in a labels array", async () => {
    const fetchMock = vi.fn(async (_url: string, _options?: RequestInit) =>
      new Response("[]", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await addLabel(env, "hifi-phil", "umbraco-mcp-ops", 412, LABELS.PR_OPEN);
    const [, options] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(options!.body as string)).toEqual({ labels: [LABELS.PR_OPEN] });
  });

  it("addLabel throws on a 404 (e.g. no access to the repo) instead of silently doing nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not found", { status: 404 })));
    await expect(addLabel(env, "hifi-phil", "mcp-ops-e2e-testing", 4, LABELS.AI_BLOCKED)).rejects.toThrow(/404/);
  });

  it("removeLabel tolerates a 404 (already removed) without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    await expect(removeLabel(env, "hifi-phil", "umbraco-mcp-ops", 412, LABELS.AI_READY)).resolves.toBeUndefined();
  });

  it("removeLabel URL-encodes the label name", async () => {
    const fetchMock = vi.fn(async (_url: string, _options?: RequestInit) =>
      new Response("", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await removeLabel(env, "hifi-phil", "umbraco-mcp-ops", 412, "needs: review");
    const [url] = fetchMock.mock.calls[0]!;
    expect(url).toContain(encodeURIComponent("needs: review"));
  });
});

describe("closeIssue / commentOnIssue", () => {
  it("closeIssue PATCHes state: closed", async () => {
    const fetchMock = vi.fn(async (_url: string, _options?: RequestInit) =>
      new Response("{}", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await closeIssue(env, "hifi-phil", "umbraco-mcp-ops", 412);
    const [, options] = fetchMock.mock.calls[0]!;
    expect(options!.method).toBe("PATCH");
    expect(JSON.parse(options!.body as string)).toEqual({ state: "closed" });
  });

  it("commentOnIssue POSTs the body", async () => {
    const fetchMock = vi.fn(async (_url: string, _options?: RequestInit) =>
      new Response("{}", { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await commentOnIssue(env, "hifi-phil", "umbraco-mcp-ops", 412, "hello");
    const [, options] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(options!.body as string)).toEqual({ body: "hello" });
  });
});

describe("getPull", () => {
  it("returns the head SHA and mergeable flag", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ head: { sha: "abc123" }, mergeable: true }), { status: 200 })),
    );
    expect(await getPull(env, "hifi-phil", "umbraco-mcp-ops", 412)).toEqual({
      headSha: "abc123",
      mergeable: true,
    });
  });

  it("passes through mergeable: null (GitHub still computing it)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ head: { sha: "abc123" }, mergeable: null }), { status: 200 })),
    );
    expect((await getPull(env, "hifi-phil", "umbraco-mcp-ops", 412)).mergeable).toBeNull();
  });
});

describe("getCommitParents", () => {
  const call = () => getCommitParents(env, "hifi-phil", "umbraco-mcp-ops", "abc");
  it("returns the parents in the order GitHub gives them", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ parents: [{ sha: "p1" }, { sha: "p2" }] }), { status: 200 })));
    expect(await call()).toEqual(["p1", "p2"]);
  });

  it("no `parents` in the answer -> null", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    expect(await call()).toBeNull();
  });

  it("a failed lookup -> null, and it is logged", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await call()).toBeNull();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("hifi-phil/umbraco-mcp-ops@abc"));
    err.mockRestore();
  });
});

describe("isInPrBase", () => {
  const stub = (status: string) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/compare/")
          ? new Response(JSON.stringify({ status }), { status: 200 })
          : new Response(JSON.stringify({ base: { ref: "dev" } }), { status: 200 }),
      ),
    );
  it.each([["behind", true], ["identical", true], ["ahead", false], ["diverged", false]] as const)("compare says %s -> %s", async (status, expected) => {
    stub(status);
    expect(await isInPrBase(env, "hifi-phil", "umbraco-mcp-ops", 412, "abc")).toBe(expected);
  });

  it("compares from the base to the commit (base first)", async () => {
    stub("behind");
    await isInPrBase(env, "hifi-phil", "umbraco-mcp-ops", 412, "abc");
    const urls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("/compare/dev...abc"))).toBe(true);
  });

  it("a PR answer with no base.ref -> null, logged", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await isInPrBase(env, "hifi-phil", "umbraco-mcp-ops", 412, "abc")).toBeNull();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("no base.ref"));
    err.mockRestore();
  });

  it("GitHub errors -> null, logged", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await isInPrBase(env, "hifi-phil", "umbraco-mcp-ops", 412, "abc")).toBeNull();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("mergeAddsOnlyBase", () => {
  const file = (filename: string, sha: string, status = "modified") => ({ filename, sha, status });
  const stub = (merged: unknown, fromBase: unknown) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => new Response(JSON.stringify({ files: url.includes("...head1") ? merged : fromBase }), { status: 200 })),
    );
  const call = () => mergeAddsOnlyBase(env, "hifi-phil", "umbraco-mcp-ops", "appr", "head1", "base1");

  it("every changed file is the base's version -> true", async () => {
    stub([file("a.ts", "s1")], [file("a.ts", "s1"), file("b.ts", "s2")]);
    expect(await call()).toBe(true);
  });

  it("a merge with no changes of its own -> true", async () => {
    stub([], [file("a.ts", "s1")]);
    expect(await call()).toBe(true);
  });

  it("a file with other content than the base's -> false", async () => {
    stub([file("a.ts", "evil")], [file("a.ts", "s1")]);
    expect(await call()).toBe(false);
  });

  it("a file the base didn't change -> false", async () => {
    stub([file("new.ts", "s1")], [file("a.ts", "s1")]);
    expect(await call()).toBe(false);
  });

  it("a full 100-file page (may be cut short) -> null, logged", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    stub(Array.from({ length: 100 }, (_, i) => file(`f${i}`, "s")), []);
    expect(await call()).toBeNull();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("cut short"));
    err.mockRestore();
  });

  it("the base side is a full page too -> null", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    stub([], Array.from({ length: 100 }, (_, i) => file(`f${i}`, "s")));
    expect(await call()).toBeNull();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("cut short"));
    err.mockRestore();
  });

  it("99 files is a complete list -> true", async () => {
    const files = Array.from({ length: 99 }, (_, i) => file(`f${i}`, "s"));
    stub(files, files);
    expect(await call()).toBe(true);
  });

  it("same blob but a different status -> false", async () => {
    stub([file("a.ts", "s1", "added")], [file("a.ts", "s1", "modified")]);
    expect(await call()).toBe(false);
  });

  it("a merged file with no sha -> false", async () => {
    stub([{ filename: "a.ts", status: "modified" }], [{ filename: "a.ts", status: "modified" }]);
    expect(await call()).toBe(false);
  });

  it("no file list in the answer -> null, logged", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    stub(undefined, []);
    expect(await call()).toBeNull();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("no file list"));
    err.mockRestore();
  });

  it("no file list on the base side -> null, logged", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    stub([file("a.ts", "s1")], undefined);
    expect(await call()).toBeNull();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("no file list"));
    err.mockRestore();
  });

  it("GitHub errors -> null, logged", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await call()).toBeNull();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("getChangedFiles", () => {
  // GitHub's "List pull requests files" (GET /repos/{o}/{r}/pulls/{n}/files): `filename`, `status`, and `previous_filename` on a rename.
  const url = (page: number) => `https://api.github.com/repos/hifi-phil/umbraco-mcp-ops/pulls/9/files?per_page=100&page=${page}`;

  it("reads every page, with both names of a renamed file", async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.ts`, status: "modified" }));
    const fetchMock = vi.fn(async (u: string) =>
      Response.json(u === url(1) ? first : [{ filename: "new.ts", previous_filename: "old.test.ts", status: "renamed" }, { filename: "gone.ts", status: "removed" }]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const files = await getChangedFiles(env, "hifi-phil", "umbraco-mcp-ops", 9);
    expect(files).toHaveLength(103);
    expect(files.slice(100)).toEqual(["new.ts", "old.test.ts", "gone.ts"]);
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([url(1), url(2)]);
  });

  it("a 30th page that is still full throws: more files may be past GitHub's limit", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.ts`, status: "modified" }));
    const fetchMock = vi.fn(async () => Response.json(full));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getChangedFiles(env, "hifi-phil", "umbraco-mcp-ops", 9)).rejects.toThrow(/3,000/);
    expect(fetchMock).toHaveBeenCalledTimes(30);
  });

  it("a failed read throws", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 404 })));
    await expect(getChangedFiles(env, "hifi-phil", "umbraco-mcp-ops", 9)).rejects.toThrow(/404/);
  });
});

describe("getCheckRuns", () => {
  it("returns the check_runs array from the commit's check-runs endpoint", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ check_runs: [{ status: "completed", conclusion: "success" }] }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const runs = await getCheckRuns(env, "hifi-phil", "umbraco-mcp-ops", "abc123");
    expect(runs).toEqual([{ status: "completed", conclusion: "success" }]);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/hifi-phil/umbraco-mcp-ops/commits/abc123/check-runs",
      expect.anything(),
    );
  });
});

describe("getLatestReviewState", () => {
  it("returns 'none' when there are no reviews", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
    expect(await getLatestReviewState(env, "hifi-phil", "umbraco-mcp-ops", 412)).toBe("none");
  });

  it("returns the most recent review's state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify([{ state: "APPROVED" }, { state: "CHANGES_REQUESTED" }]),
            { status: 200 },
          ),
      ),
    );
    expect(await getLatestReviewState(env, "hifi-phil", "umbraco-mcp-ops", 412)).toBe("changes_requested");
  });

  it("maps an unrecognized/non-blocking state (e.g. dismissed) to 'none'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([{ state: "DISMISSED" }]), { status: 200 })));
    expect(await getLatestReviewState(env, "hifi-phil", "umbraco-mcp-ops", 412)).toBe("none");
  });
});

describe("GITHUB_API_BASE_URL override", () => {
  it("uses the configured base URL instead of the real API when set", async () => {
    const fetchMock = vi.fn(async (_url: string, _options?: RequestInit) =>
      new Response("[]", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await getLabels({ ...env, GITHUB_API_BASE_URL: "http://127.0.0.1:9999" }, "hifi-phil", "umbraco-mcp-ops", 412);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:9999/repos/hifi-phil/umbraco-mcp-ops/issues/412/labels",
      expect.anything(),
    );
  });
});

describe("commitInTag — is a commit in a tag (the release check)", () => {
  const compare = (status: number, body?: unknown) => vi.fn(async () => new Response(body ? JSON.stringify(body) : "not found", { status }));

  it("the tag is ahead of, or at, the commit -> contained", async () => {
    for (const s of ["ahead", "identical"]) {
      const fetchMock = compare(200, { status: s });
      vi.stubGlobal("fetch", fetchMock);
      expect(await commitInTag(env, "hifi-phil", "umbraco-mcp-ops", "abc", "v2.1.0"), s).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/repos/hifi-phil/umbraco-mcp-ops/git/ref/tags/v2.1.0",
        expect.objectContaining({ method: "GET" }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/repos/hifi-phil/umbraco-mcp-ops/compare/abc...v2.1.0",
        expect.objectContaining({ method: "GET" }),
      );
    }
  });

  it("behind or diverged (merged after the release was cut), or a tag or commit that doesn't exist -> not contained", async () => {
    for (const s of ["behind", "diverged"]) {
      vi.stubGlobal("fetch", compare(200, { status: s }));
      expect(await commitInTag(env, "hifi-phil", "umbraco-mcp-ops", "abc", "v2.1.0"), s).toBe(false);
    }
    vi.stubGlobal("fetch", compare(404));
    expect(await commitInTag(env, "hifi-phil", "umbraco-mcp-ops", "abc", "v9.9.9")).toBe(false);
  });

  it("a branch, not a tag (dev contains everything merged): not contained, and never compared", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("/git/ref/tags/") ? new Response("not found", { status: 404 }) : new Response(JSON.stringify({ status: "ahead" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await commitInTag(env, "hifi-phil", "umbraco-mcp-ops", "abc", "dev")).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("commentsSince", () => {
  it("asks for the comments since the time, and returns them mapped", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify([{ body: "hi", created_at: "2026-10-22T11:02:52Z", author_association: "OWNER", user: { login: "ops[bot]", type: "Bot" } }]),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const comments = await commentsSince(env, "hifi-phil", "umbraco-mcp-ops", 345, "2026-10-22T11:00:00.000Z");
    expect(comments).toEqual([{ body: "hi", createdAt: "2026-10-22T11:02:52Z", login: "ops[bot]", authorAssociation: "OWNER", userType: "Bot" }]);
    expect(String((fetchMock.mock.calls as unknown as string[][])[0]![0])).toContain(
      "/issues/345/comments?since=2026-10-22T11%3A00%3A00.000Z&per_page=100",
    );
    expect(fetchMock, "a short page is the last").toHaveBeenCalledTimes(1);
  });

  it("reads every page, so the newest comments are there", async () => {
    const page = (n: number, body: string) => new Response(JSON.stringify(Array.from({ length: n }, () => ({ body, created_at: "2026-10-22T11:02:52Z" }))), { status: 200 });
    const fetchMock = vi.fn(async (url: string) => (url.endsWith("&page=1") ? page(100, "old") : page(2, "new")));
    vi.stubGlobal("fetch", fetchMock);
    const comments = await commentsSince(env, "hifi-phil", "umbraco-mcp-ops", 345, "2026-10-22T11:00:00.000Z");
    expect([comments.length, comments.at(-1)?.body, fetchMock.mock.calls.length]).toEqual([102, "new", 2]);
  });
});
