import { and, eq } from 'drizzle-orm';
import { schema, type Db } from '../db/db.js';

/**
 * The version of a published CMS page document, or null when it carries none.
 *
 * **This function is the only place in the system that knows where the version lives.** A published page is
 * `{ metaTitle, metaDescription, content: { ..., version } }` - the version sits inside `content`, and reading
 * `published ->> 'version'` at the root returned null for every page the console has ever published. That is how
 * every influencer signup came to record `termsVersion = null` while the acceptance timestamps were stamped
 * correctly: a consent record that names no text at all.
 *
 * The root-level read stays as a fallback for a document published before the nested shape existed. Anything that
 * needs a version - the signup, the acceptance route, the public page payload - calls this, so a future move of the
 * field is one edit rather than two codebases agreeing by convention.
 */
export function publishedDocumentVersion(published: unknown): string | null {
  if (!published || typeof published !== 'object') return null;
  const document = published as { content?: unknown; version?: unknown };
  const nested = document.content && typeof document.content === 'object' ? (document.content as { version?: unknown }).version : undefined;
  const version = nested ?? document.version;
  return typeof version === 'string' && version.trim() !== '' ? version : null;
}

/**
 * The version of the terms page published right now, or null when nothing is published in Arabic.
 *
 * Read from the CMS row rather than from a constant, because the version is a property of the text a visitor is
 * shown: when somebody publishes a new one, the next acceptance records the new one and every account keeps the
 * version it agreed to. The row is read whole and the version extracted by `publishedDocumentVersion`, so this and
 * the public page payload cannot answer differently.
 */
export async function publishedTermsVersion(exec: Db): Promise<string | null> {
  const [row] = await exec
    .select({ published: schema.cmsPages.published })
    .from(schema.cmsPages)
    .where(and(eq(schema.cmsPages.pageKey, 'terms'), eq(schema.cmsPages.locale, 'ar')))
    .limit(1);
  return publishedDocumentVersion(row?.published);
}
