import { z } from 'zod';
import type { schema } from '../../db/db.js';

/**
 * One notification as every surface reads it.
 *
 * The shape is shared because the row object is shared: the portal, the app and the console differ in
 * which chips they draw over the categories, never in what a row says. A field no surface reads is not
 * here, and nothing in this object names a chip.
 */
export const journalRowSchema = z.object({
  id: z.string().uuid(),
  category: z.string(),
  title: z.string(),
  body: z.string(),
  bodyParams: z.record(z.string(), z.union([z.string(), z.number()])),
  subject: z.object({
    entityType: z.string(),
    entityId: z.string().uuid().nullable(),
    names: z.record(z.string(), z.string()).default({}),
  }),
  actor: z
    .object({
      kind: z.string().nullable(),
      id: z.string().uuid().nullable(),
      displayName: z.string().nullable(),
      initials: z.string().nullable(),
    })
    .nullable(),
  read: z.boolean(),
  readAt: z.coerce.date().nullable(),
  status: z.string(),
  statusLabel: z.string().nullable(),
  deadlineAt: z.coerce.date().nullable(),
  amount: z.number().int().nullable(),
  currency: z.string().nullable(),
  urgent: z.boolean(),
  action: z.object({ label: z.string(), kind: z.string(), target: z.string() }),
  icon: z.string(),
  createdAt: z.coerce.date(),
});

export type JournalRow = typeof schema.notifications.$inferSelect;

/**
 * A body with its values in place.
 *
 * Every emitter stores its sentence as a template ("الملف {influencer}: {label}.") beside the values
 * it interpolates, and each reader used to fill it in for itself. Three surfaces filling the same
 * sentence independently is three chances to disagree about the same event, and a surface that does
 * not know the rule draws the braces. So the API renders it once, here, and still sends `bodyParams`
 * for anything that wants to re-render.
 *
 * A placeholder with no value is left visible on purpose: a missing value is a bug in the emitter, and
 * a body that silently drops a name reads as if the name was never meant to be there. The emitters'
 * tests assert that no rendered body keeps a brace.
 */
export function renderBody(body: string, params: Record<string, string | number> | null): string {
  if (!params) return body;
  return body.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
  );
}

/** The stored row, flattened into the object the screens bind to. */
export function toJournalRow(r: JournalRow) {
  return {
    id: r.id,
    category: r.category,
    // Rendered for the same reason the body is, and it was the one that leaked: the payment approval title
    // reached the console as «اعتُمدت دفعة حملة {campaign}». A surface that renders the body and not the
    // title draws the braces, so both are rendered here, with the subject names folded in so a placeholder
    // whose value lives on the subject still resolves.
    title: renderBody(r.title, { ...(r.subjectNames ?? {}), ...(r.bodyParams ?? {}) }),
    body: renderBody(r.body, { ...(r.subjectNames ?? {}), ...(r.bodyParams ?? {}) }),
    bodyParams: r.bodyParams,
    subject: { entityType: r.subjectType, entityId: r.subjectId, names: r.subjectNames },
    actor: r.actorKind
      ? { kind: r.actorKind, id: r.actorId, displayName: r.actorName, initials: r.actorInitials }
      : null,
    read: r.readAt !== null,
    readAt: r.readAt,
    status: r.status,
    statusLabel: r.statusLabel,
    deadlineAt: r.deadlineAt,
    amount: r.amount,
    currency: r.currency,
    urgent: r.urgent,
    action: { label: r.actionLabel, kind: r.actionKind, target: r.actionTarget },
    icon: r.icon,
    createdAt: r.createdAt,
  };
}
