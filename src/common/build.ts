/**
 * The commit this process was built from.
 *
 * `BUILD_COMMIT` is baked into the image by the Dockerfile, and `SOURCE_COMMIT` is what Coolify records
 * for a deployment. Neither is a guess: when both are absent this answers "unknown", because a plausible
 * sha would be worse than the absence it replaces. The point is that "is the fix live" becomes a question
 * a running process can answer, instead of one only a deployment dashboard can.
 */
export function buildCommit(): string {
  const value = (process.env.BUILD_COMMIT ?? process.env.SOURCE_COMMIT ?? '').trim();
  return value.length > 0 ? value : 'unknown';
}
