-- Which issues each pull request closes, so the dashboard can show an issue
-- and its PRs as one build. One row per PR and issue, read from the PR's
-- description (closingIssues, graph/github/closing-refs.ts) on every webhook
-- that carries it (index.ts), so an edited description moves the rows with it.
-- Display only: nothing reads it to decide anything. PRs with no webhook
-- since this table have no rows: their links are unknown, not guessed.
-- owner and repo are stored lowercased. Reads go both ways, each by an index:
-- a PR's issues (the primary key) and an issue's PRs (idx_pr_closes_issue).

CREATE TABLE pr_closes (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  issue INTEGER NOT NULL,
  PRIMARY KEY (owner, repo, pr, issue)
);

CREATE INDEX idx_pr_closes_issue ON pr_closes (owner, repo, issue, pr);
