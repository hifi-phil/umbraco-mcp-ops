---
name: dependabot-review
description: >-
  Review a PR Dependabot opened: what it bumps, whether the changelog between the two versions
  breaks anything this repo uses, and whether the lockfile moved only what the bump needs. Reports
  dependabot_passed (it goes on to triage) or dependabot_held (a person decides). Never edits,
  pushes, merges or writes labels. Fired only by the agent-orchestration Worker
  (route=dependabot-review) on an ai-reviewing PR whose CI is green.
---

# dependabot-review

A Dependabot PR has no issue behind it and no code of ours in it. The question isn't whether the
change is right. It's **whether the new version is safe for how this repo uses the package.**
CI is already green when this runs. Triage rates the blast radius afterwards: a dev dependency
is tier d, a runtime minor or patch b, a runtime major a.

## Input

The fire names the PR (`route=dependabot-review … number=<n>`). Check it's still open, carries
`ai-reviewing`, and was opened by `dependabot[bot]`. If not, it's a quiet no-op, with no report.

## Steps

1. **What it bumps.** Read the PR body and `gh pr diff <n>`. For each package, note:
   - its old and new version;
   - whether it's a runtime or dev dependency, from `package.json`, or `dev: true` in
     `package-lock.json`;
   - whether it's a direct or transitive dependency.

   Then check the lockfile. Every package that moved should belong to the bumped packages'
   dependency trees. A package that moved for no visible reason is a hold.
2. **What changed between the versions.**
   - Read the release notes and changelog entries Dependabot quotes, and the package's own
     releases (`gh api repos/<owner>/<repo>/releases`) for every version in between. List each
     breaking change, deprecation removal, raised engine or peer requirement, and change of
     default.
   - For a security update, check that the advisory it names is fixed in the new version.
3. **What the repo uses.** For each listed change, search the repo for the API, option or
   behaviour it touches (`git grep`), including config files and scripts. A change the repo
   doesn't use is fine. A change it uses, or one you can't rule out, is a hold.
4. **Report** with the `agent-outcomes` skill:
   - Nothing found:

     ```json
     {"outcome":"dependabot_passed"}
     ```

     In the comment text, put one line per package: the bump, dev or runtime, and what you
     checked.
   - Anything found:

     ```json
     {"outcome":"dependabot_held","reason":"<one line: the change and where the repo uses it>"}
     ```

     Hold when a breaking change touches code the repo uses, when the lockfile moved packages
     outside the bump, when the engine or peer requirements no longer match the repo's, or when
     you can't read the changelog for a major bump.

Don't fix anything. A hold goes to a person, who can ask the loop for rework if the code needs
to change.
