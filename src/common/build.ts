/**
 * The commit this process was built from.
 *
 * `BUILD_COMMIT` is baked into the image by the Dockerfile, and the CI workflow passes the sha of the run
 * that built it. Nothing else is read.
 *
 * `SOURCE_COMMIT` used to be the fallback: the value Coolify records for a deployment. It was removed on
 * 2026-12-14 after it answered `05113bf`, a commit that is not in the repository, from a container built
 * by a hand-triggered Coolify deploy whose deployment record named a different commit. A header that
 * reports a plausible-looking sha nobody can trace is the same shape as a zero that means "not
 * measured": it reads as evidence and is not. When this process was not built from a known commit it
 * answers "unknown", which is the truth, and a hand-triggered build that needs a real value should be
 * given BUILD_COMMIT rather than guessed at from a record that has already been shown to disagree with
 * the container it describes.
 */
export function buildCommit(): string {
  const value = (process.env.BUILD_COMMIT ?? '').trim();
  return value.length > 0 ? value : 'unknown';
}
