// The Claude Code session of each run the Worker fires (migration 0014): every
// read and write of `runs` is here. Append-only. Reads are by item
// (idx_runs_item), never the whole table: D1's free plan allows 5M rows read a
// day.

/** A run as read back. The session is '' when the routines API gave none. */
export type Run = {
  id: number;
  item: number;
  routine: string;
  session_id: string;
  session_url: string;
  fired_at: string;
};

export type NewRun = {
  owner: string;
  repo: string;
  /** The issue or PR number; 0 for a run with no issue number (an agent's raise run). */
  item: number;
  routine: string;
  sessionId: string;
  sessionUrl: string;
};

/** Adds a run; returns its id. */
export async function add(db: D1Database, r: NewRun): Promise<number> {
  const row = await db
    .prepare(`INSERT INTO runs (owner, repo, item, routine, session_id, session_url) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`)
    .bind(r.owner.toLowerCase(), r.repo.toLowerCase(), r.item, r.routine, r.sessionId, r.sessionUrl)
    .first<{ id: number }>();
  if (!row) throw new Error("run insert returned no row");
  return row.id;
}

/** One item's runs, oldest first. */
export const forItem = (db: D1Database, owner: string, repo: string, item: number): Promise<Run[]> => forItems(db, owner, repo, [item]);

/** The runs of some items in one repo, oldest first. */
export async function forItems(db: D1Database, owner: string, repo: string, items: number[]): Promise<Run[]> {
  if (items.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT id, item, routine, session_id, session_url, fired_at FROM runs
       WHERE owner = ? AND repo = ? AND item IN (${items.map(() => "?").join(", ")})
       ORDER BY fired_at, id`,
    )
    .bind(owner.toLowerCase(), repo.toLowerCase(), ...items)
    .all<Run>();
  return results;
}
