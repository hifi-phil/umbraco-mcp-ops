// Every label change the rules make, for the docs: one row per (from, to), with the events
// that cause it. 04-architecture.md's "The labels" section carries this as a generated table
// (transitions.test.ts keeps it current) under its hand-drawn diagram, which shows the main
// paths only.
import { rules, type State } from "./graph";

export type Transition = { from: State; to: string; events: string[] };

/** What a rule leaves on the issue or PR: a label, none, or a closed item. Null for no change. */
function target(r: (typeof rules)[number]): string | null {
  switch (r.to.kind) {
    case "label":
      return r.to.value === r.from ? null : r.to.value;
    case "unlabel":
      return "(none)";
    case "close":
      return "(closed)";
    default:
      return null;
  }
}

export function transitions(): Transition[] {
  const byEdge = new Map<string, Transition>();
  for (const r of rules) {
    const to = target(r);
    if (to === null) continue;
    const key = `${r.from}\u0000${to}`;
    const t = byEdge.get(key) ?? { from: r.from, to, events: [] };
    if (!t.events.includes(r.on)) t.events.push(r.on);
    byEdge.set(key, t);
  }
  return [...byEdge.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

/** The Markdown table the docs carry. */
export function transitionsTable(): string {
  const cell = (s: string) => (s.startsWith("(") ? s : `\`${s}\``);
  return [
    "| From | To | On |",
    "|---|---|---|",
    ...transitions().map((t) => `| ${t.from === "none" ? "(none)" : cell(t.from)} | ${cell(t.to)} | ${t.events.map((e) => `\`${e}\``).join(", ")} |`),
  ].join("\n");
}
