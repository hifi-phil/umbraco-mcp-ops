// The small tags the list and an opened record both show: an item's state,
// its kind, and whether a run is out.

import { tone, waitingOnPermission, type Item } from "../model";

export const Running = ({ status }: { status: { running: number; last_step: string | null } | null }) => {
  if (!waitingOnPermission(status)) {
    return (
      <span class="tag running">
        <span class="dot" />
        Running
      </span>
    );
  }
  // The detail is shown, not a hover tooltip: touch, keyboard and screen-reader users need it too.
  const detail = status?.last_step?.replace(/^blocked:\s*/, "").trim();
  return <span class="tag warning">{detail ? `Waiting on a permission prompt: ${detail}` : "Waiting on a permission prompt"}</span>;
};

export function StateTag({ item }: { item: Pick<Item, "status" | "merged" | "closed"> }) {
  if (item.status) return <span class={`tag ${tone(item.status.state)}`}>{item.status.state}</span>;
  if (item.merged) return <span class="tag positive">merged</span>;
  if (item.closed) return <span class="tag quiet">closed</span>;
  return <span class="tag quiet">not tracked</span>;
}

export const KindTag = ({ item }: { item: Pick<Item, "kind"> }) => <span class="kind">{item.kind === "pr" ? "PR" : "Issue"}</span>;
