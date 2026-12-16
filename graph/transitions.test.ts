// Keeps 04-architecture.md's labels section true to the rules: the generated table of every
// transition must be current, and every arrow the hand-drawn diagram draws between two labels
// must be a transition the rules make. Rewrite the table with UPDATE_DOCS=1 npx vitest run transitions.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ALL_LABELS } from "./constants/labels";
import { transitions, transitionsTable } from "./transitions";

const DOC = fileURLToPath(new URL("../docs/agent-orchestration/04-architecture.md", import.meta.url));
const START = "<!-- transitions:start (generated from graph/graph.ts by graph/transitions.test.ts) -->";
const END = "<!-- transitions:end -->";

function labelsSection(doc: string): string {
  const from = doc.indexOf("## The labels");
  return doc.slice(from, doc.indexOf("\n## ", from + 1));
}

describe("04-architecture.md, The labels", () => {
  it("carries the current table of every transition", () => {
    const doc = readFileSync(DOC, "utf8");
    const want = `${START}\n${transitionsTable()}\n${END}`;
    const at = doc.indexOf(START);
    const have = at < 0 ? "" : doc.slice(at, doc.indexOf(END, at) + END.length);
    expect(at, `the labels section needs the markers ${START} ... ${END}`).toBeGreaterThanOrEqual(0);
    if (process.env.UPDATE_DOCS && have !== want) {
      writeFileSync(DOC, doc.replace(have, want));
      return;
    }
    expect(have, "stale or missing: run UPDATE_DOCS=1 npx vitest run transitions in graph/").toBe(want);
  });

  it("draws only transitions the rules make", () => {
    const section = labelsSection(readFileSync(DOC, "utf8"));
    const chart = section.slice(section.indexOf("```mermaid"), section.indexOf("```", section.indexOf("```mermaid") + 3));
    // Node ids to labels: `A[ai-ready]`. Ids for anything else ((merged), (released)) map to nothing.
    const labelOf = new Map<string, string>();
    for (const [, id = "", label = ""] of chart.matchAll(/\b([A-Za-z0-9]+)\[([a-z-]+)\]/g)) {
      if ((ALL_LABELS as readonly string[]).includes(label)) labelOf.set(id, label);
    }
    const made = new Set(transitions().map((t) => `${t.from} -> ${t.to}`));
    const drawn = [...chart.matchAll(/^\s*([A-Za-z0-9]+)(?:\[[^\]]*\])?\s*(?:--\s*"[^"]*"\s*)?-->\s*([A-Za-z0-9]+)/gm)]
      .map(([, a = "", b = ""]) => [labelOf.get(a), labelOf.get(b)])
      .filter((e): e is [string, string] => Boolean(e[0] && e[1]))
      .map(([a, b]) => `${a} -> ${b}`);
    expect(drawn.length, "found no label-to-label arrows: did the diagram's syntax change?").toBeGreaterThan(5);
    expect(drawn.filter((e) => !made.has(e)), "the diagram draws these, but no rule makes them").toEqual([]);
  });
});
