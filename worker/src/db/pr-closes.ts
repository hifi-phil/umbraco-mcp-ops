// Which issues each PR closes (migration 0015): every read and write of
// `pr_closes` is here. owner and repo are stored lowercased. Reads are by PR
// (the primary key) or by issue (idx_pr_closes_issue), never the whole table.

/** One link: this PR's description closes this issue. */
export type PrCloses = { pr: number; issue: number };

/** Makes `issues` the ones this PR closes: adds the new, drops the rest. No
 * change to the links writes nothing. */
export async function set(db: D1Database, owner: string, repo: string, pr: number, issues: number[]): Promise<void> {
  const key = [owner.toLowerCase(), repo.toLowerCase(), pr] as const;
  // Real issue numbers only; "Closes #<itself>" links nothing. As JSON: a description can name more than D1's 100 parameters.
  const wanted = JSON.stringify(issues.filter((n) => Number.isSafeInteger(n) && n > 0 && n !== pr));
  await db.batch([
    db.prepare(`DELETE FROM pr_closes WHERE owner = ? AND repo = ? AND pr = ? AND issue NOT IN (SELECT value FROM json_each(?))`).bind(...key, wanted),
    db.prepare(`INSERT OR IGNORE INTO pr_closes (owner, repo, pr, issue) SELECT ?, ?, ?, value FROM json_each(?)`).bind(...key, wanted),
  ]);
}

async function read(db: D1Database, column: "pr" | "issue", owner: string, repo: string, numbers: number[], limit: number): Promise<PrCloses[]> {
  if (numbers.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT pr, issue FROM pr_closes
        WHERE owner = ? AND repo = ? AND ${column} IN (${numbers.map(() => "?").join(", ")})
        ORDER BY pr, issue LIMIT ?`,
    )
    .bind(owner.toLowerCase(), repo.toLowerCase(), ...numbers, limit)
    .all<PrCloses>();
  return results;
}

/** The links of these PRs: the issues they close. */
export const ofPrs = (db: D1Database, owner: string, repo: string, prs: number[], limit: number) => read(db, "pr", owner, repo, prs, limit);

/** The links to this issue: the PRs that close it. */
export const ofIssue = (db: D1Database, owner: string, repo: string, issue: number, limit: number) => read(db, "issue", owner, repo, [issue], limit);
