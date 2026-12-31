// A repo with specialist agents, for the tests of their fires (agents.test.ts)
// and of what they raise (agent-raise.test.ts): the real Scheduler and issue
// coordinators over a real (SQLite) database, with only GitHub and the
// routines API faked.
import { vi } from "vitest";
import { agentControl, homeMarker } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { setControl, type Control } from "../../src/controls";
import * as transitions from "../../src/db/transitions";
import { IssueCoordinator, type IssueCoordinatorEnv } from "../../src/issue-coordinator";
import { Scheduler, type SchedulerEnv } from "../../src/scheduler";
import { testDb } from "./sqlite-d1";

export const OWNER = "hifi-phil";
export const REPO = "Forms-Test";
const FIRE_URL = "https://routines.example/fire";
export const ID = "made-up";
export const SIGNAL_SECRET = "s3cret";
const SWITCH = agentControl(ID);
export const AGENTS_JSON = JSON.stringify({ agents: [{ id: ID, schedule: 6, hooks: ["raise"], budget: { raisesPerDay: 1 } }] });

export type Item = { number: number; labels: string[]; title?: string; body?: string; user?: { login: string }; state?: "open" | "closed"; pull_request?: object };
export const home = (over: Partial<Item> = {}): Item => ({ number: 5, labels: [LABELS.AI_AGENT], body: `The agent's home.\n${homeMarker(ID)}`, ...over });

function fakeCtx() {
  const store = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    get: async (key: string) => store.get(key),
    put: async (key: string, value: unknown) => void store.set(key, value),
    delete: async (key: string) => void store.delete(key),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => void (alarm = at),
    deleteAlarm: async () => void (alarm = null),
  };
  return { ctx: { storage } as unknown as DurableObjectState, store };
}

/** A repo with `items` on GitHub; `fireStatus` is what the routines API answers. */
export function world(items: Item[], env: Partial<IssueCoordinatorEnv & SchedulerEnv> = {}) {
  const w = { items, agentsJson: AGENTS_JSON as string | null, agentsStatus: 200, agentsReply: null as object | null, agentsReads: [] as string[], fireStatus: 200, listStatus: 200, fires: [] as string[], tokens: [] as string[], comments: [] as string[], labelWrites: [] as string[], listed: [] as string[], coordinatorSees: null as string[] | null, created: [] as { number: number; title: string; body: string; labels: string[] }[], failOnce: null as string | null, posted: [] as object[], green: false, pullReads: [] as string[], agentSaid: null as { outcome: string } | null };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url === FIRE_URL) {
        if (w.fireStatus !== 200) return new Response("Try again in 30m21s.", { status: w.fireStatus });
        const text = JSON.parse(init!.body as string).text as string;
        w.fires.push(/route=\S+( agent=\S+)? repo=\S+( number=\d+)?/.exec(text)![0]);
        // Each agent raise run's log_token, oldest first: what its report is sent with.
        if (text.includes(`route=${ROUTINES.AGENT} `) && !text.includes(" number=")) w.tokens.push(/log_token=(\S+)/.exec(text)?.[1] ?? "");
        return Response.json({});
      }
      const { pathname, searchParams } = new URL(url);
      // The App's own endpoints, for a world whose env configures it (GITHUB_APP_ID).
      if (pathname === "/app") return Response.json({ slug: "the-app" });
      if (pathname.endsWith("/installation")) return Response.json({ id: 42 });
      if (pathname.endsWith("/access_tokens")) return Response.json({ token: "inst", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      // "METHOD path" (its start) that fails the next time it is called; a "!" at the end: after GitHub applied it.
      const failing = w.failOnce !== null && `${method} ${pathname}`.startsWith(w.failOnce.replace(/!$/, ""));
      const applied = failing && w.failOnce!.endsWith("!");
      if (failing) w.failOnce = null;
      if (failing && !applied) return new Response("scripted failure", { status: 502 });
      if (method === "POST" && pathname.endsWith("/issues")) {
        const made = JSON.parse(init!.body as string) as { title: string; body: string; labels?: string[] };
        const number = 100 + w.created.length;
        w.created.push({ number, title: made.title, body: made.body, labels: made.labels ?? [] });
        w.items.push({ number, title: made.title, body: made.body, labels: [...(made.labels ?? [])], state: "open", user: { login: "the-app[bot]" } });
        return applied ? new Response("scripted failure", { status: 502 }) : Response.json({ number }, { status: 201 });
      }
      if (method === "GET" && pathname.includes("/contents/")) {
        // The agents.json, from the ops repo's main.
        w.agentsReads.push(`${pathname}?ref=${searchParams.get("ref")}`);
        // Shapes from GitHub's "Get repository content" docs (docs.github.com/en/rest/repos/contents): a file's
        // `content` is base64 wrapped with "\n" every 60 characters; errors are JSON `{message, documentation_url}`.
        if (w.agentsStatus !== 200) return Response.json({ message: "Server Error" }, { status: w.agentsStatus });
        if (w.agentsJson === null) return Response.json({ message: "Not Found" }, { status: 404 });
        if (w.agentsReply) return Response.json(w.agentsReply);
        return Response.json({ type: "file", encoding: "base64", content: (btoa(w.agentsJson).match(/.{1,60}/g) ?? []).join("\n") + "\n" });
      }
      if (method === "GET" && pathname.endsWith("/issues")) {
        if (w.listStatus !== 200) return new Response("no", { status: w.listStatus });
        const label = searchParams.get("labels");
        if (label) w.listed.push(label);
        const open = searchParams.get("state") === "open";
        return Response.json(
          w.items
            .filter((i) => (!label || i.labels.includes(label)) && (!open || i.state !== "closed"))
            .map((i) => ({ title: "x", updated_at: "2020-01-01T00:00:00Z", state: "open", body: null, ...i, labels: i.labels.map((name) => ({ name })) })),
        );
      }
      // Shapes from GitHub's REST docs (docs.github.com/en/rest): "Get a pull request" (`head`, `base.repo.default_branch`,
      // `mergeable`, `merged`, `state`), "List check runs for a Git reference" (`check_runs`), "List reviews for a pull request".
      // A PR with green CI, for a world whose `green` is set (the review's fire).
      if (method === "GET" && w.green && /\/(pulls|commits)\//.test(pathname)) {
        w.pullReads.push(pathname.replace(/^\/repos\/[^/]+\/[^/]+/, ""));
        if (pathname.endsWith("/check-runs")) return Response.json({ check_runs: [{ name: "test", status: "completed", conclusion: "success" }] });
        if (pathname.endsWith("/reviews")) return Response.json([]);
        return Response.json({ head: { sha: "abc1234", ref: "claude/x" }, base: { ref: "dev", repo: { default_branch: "main" } }, state: "open", merged: false, mergeable: true });
      }
      const n = Number(/issues\/(\d+)/.exec(pathname)?.[1]);
      if (method === "GET" && pathname.endsWith("/labels") && w.coordinatorSees) return Response.json(w.coordinatorSees.map((name) => ({ name })));
      if (method === "GET" && pathname.endsWith("/labels")) return Response.json(w.items.find((i) => i.number === n)!.labels.map((name) => ({ name })));
      if (method === "GET" && pathname.endsWith("/comments")) return Response.json(w.posted);
      if (method === "GET" && /\/issues\/\d+$/.test(pathname)) {
        const item = w.items.find((i) => i.number === n);
        return item ? Response.json({ state: "open", body: "", ...item }) : Response.json({ message: "This issue was deleted" }, { status: 410 });
      }
      if (method === "POST" && pathname.endsWith("/labels")) {
        w.items.find((i) => i.number === n)?.labels.push(...(JSON.parse(init!.body as string) as { labels: string[] }).labels);
      }
      if (method === "POST" && pathname.endsWith("/comments")) {
        w.comments.push(`#${n} ${JSON.parse(init!.body as string).body}`);
        return Response.json({});
      }
      w.labelWrites.push(`${method} ${pathname}`);
      return Response.json([]);
    }),
  );

  const DB = testDb();
  const coordinators = new Map<string, { it: IssueCoordinator; store: Map<string, unknown> }>();
  const full: IssueCoordinatorEnv & SchedulerEnv = {
    GITHUB_APP_TOKEN: "t",
    REPO_ROUTINES_JSON: JSON.stringify({ [`${OWNER}/${REPO}`]: { fireUrl: FIRE_URL, token: "tok" } }),
    DB,
    MODE: "enforce",
    WATCHDOG: "enforce",
    ROUTINE_SIGNAL_SECRET: SIGNAL_SECRET,
    ISSUE_COORDINATOR: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: async (url: string, init: RequestInit) => {
          const res = await coordinator(name).it.fetch(new Request(url, init));
          // What an agent's own DO answered last: a home issue that hands it a report says only that it did.
          if (name.startsWith("agent:") && res.ok) w.agentSaid = await res.clone().json();
          return res;
        },
      }),
    } as unknown as DurableObjectNamespace,
    ...env,
  };
  const coordinator = (name: string) => {
    if (!coordinators.has(name)) {
      const { ctx, store } = fakeCtx();
      coordinators.set(name, { it: new IssueCoordinator(ctx, full), store });
    }
    return coordinators.get(name)!;
  };
  const item = (n: number) => coordinator(`${OWNER}/${REPO}#${n}`.toLowerCase());
  /** An agent's own DO on the repo: where its runs, counts and held triggers are. */
  const agent = (id = ID) => coordinator(`agent:${id}:${OWNER}/${REPO}`.toLowerCase());
  const { ctx, store } = fakeCtx();
  return Object.assign(w, {
    DB,
    env: full,
    item,
    agent,
    store,
    scheduler: new Scheduler(ctx, full),
    control: (control: Control, on: boolean) => setControl(DB, OWNER, REPO, control, on, "octo"),
    turn: (on: boolean) => setControl(DB, OWNER, REPO, SWITCH, on, "octo"),
    log: async (n: number) => (await transitions.forIssue(DB, OWNER, REPO, n)).filter((r) => r.event !== "control_changed"),
  });
}
