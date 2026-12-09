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

/** The stored row, flattened into the object the screens bind to. */
export function toJournalRow(r: JournalRow) {
  return {
    id: r.id,
    category: r.category,
    title: r.title,
    body: r.body,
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
