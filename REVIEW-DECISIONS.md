# Review decisions

Points a person has settled, so review doesn't raise them again. `mcp-review` reads this
file and drops a finding an entry settles, listing it under *Settled* instead. People add
entries; loops never edit this file.

One entry per point, newest first:

```markdown
## <short name of the point>

- **Where:** `path/or/area` (or "repo-wide")
- **Decision:** intended | won't fix
- **Why:** one or two sentences.
- **Decided:** DD-MM-YYYY, #<PR or issue>
```

An entry settles only the point it names. A finding that a change is wrong or unsafe in a
new way is still raised.

<!-- entries below -->
