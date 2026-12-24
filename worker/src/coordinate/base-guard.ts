// A loop PR never targets the repo's default branch (#578). A routine session
// starts on a branch cut from the default branch, so a build that forgot to
// start from its base could open its PR into it, and nothing downstream
// stopped it: the review passed it and merge-flow took it for a release. The
// Worker checks one GitHub fact before any PR loop runs. Which branch a loop
// PR should target (`dev`, a version line's branch) is a branching convention,
// kept in the `release-and-branching` skill, not here.

/**
 * A branch name safe to put in a comment under the bot's identity. Git allows
 * backticks and `@` in ref names, so anything outside the plain set is not
 * echoed (it could close a code span or make a real mention).
 */
export function safeRef(ref: string): string {
  return /^[\w./-]+$/.test(ref) ? ref : "an unusual ref name";
}

/** Whether a loop must not run on this PR: it targets the default branch. */
export function targetsDefaultBranch(pr: { baseRef: string; defaultBranch: string }): boolean {
  return pr.baseRef === pr.defaultBranch;
}
