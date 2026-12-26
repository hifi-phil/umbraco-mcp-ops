-- transitions kept owner and repo as received, unlike every other table
-- (items, controls, log_entries store them lowercased), so its reads had to
-- match with LOWER(...), which idx_transitions_issue can't serve. Writes now
-- lowercase (db/transitions.ts); this lowercases the rows already there, so
-- reads compare plainly and use the (owner, repo, issue_number) index.
UPDATE transitions SET owner = lower(owner), repo = lower(repo) WHERE owner <> lower(owner) OR repo <> lower(repo);
