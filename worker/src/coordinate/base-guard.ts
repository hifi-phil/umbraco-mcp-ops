// Loop PRs target an integration branch (#578). A routine session starts on a
// branch cut from the repo's default branch (`main` on these repos), so a
// build that forgets to start from `dev` can open its PR into `main`, and
// nothing downstream stopped it: the review passed it and merge-flow took it
// for a release. The Worker checks the base before any PR loop runs.

/** `dev`, or a version line's `vN/dev`: where every loop PR goes. */
const INTEGRATION_BASE = /^(v\d+\/)?dev$/;
/** `main` or `vN/main`: release branches, which only take a release PR. */
const RELEASE_BASE = /^(v\d+\/)?main$/;
/** A release PR's head: `release/<version>`, or a line's `vN/release/<version>`. */
const RELEASE_HEAD = /^(v\d+\/)?release\//;

/**
 * A branch name safe to put in a comment under the bot's identity. Git allows
 * backticks and `@` in ref names, so anything outside the plain set is not
 * echoed (it could close a code span or make a real mention).
 */
export function safeRef(ref: string): string {
  return /^[\w./-]+$/.test(ref) ? ref : "an unusual ref name";
}

/**
 * Why this PR's base is wrong for the loop, or null when it's right. An
 * allowlist, not "anything but the default branch": a non-release PR must
 * target `dev`/`vN/dev`, a release PR `main`/`vN/main`.
 */
export function wrongBaseReason(baseRef: string, headRef: string): string | null {
  if (RELEASE_HEAD.test(headRef)) {
    return RELEASE_BASE.test(baseRef) ? null : `a release branch (\`${safeRef(headRef)}\`) only merges into \`main\` or \`vN/main\``;
  }
  return INTEGRATION_BASE.test(baseRef) ? null : "loop PRs target `dev`, or `vN/dev` for a version line";
}
