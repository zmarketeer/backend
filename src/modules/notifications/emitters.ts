import { and, eq } from 'drizzle-orm';
import { schema } from '../../db/db.js';
import type { Executor, NotificationRow } from './notifications.service.js';

/**
 * The words of every notification live here, one place per event, beside the recipient rule. No
 * component may hold a default: a title, a body or an action label typed into a view is a second
 * source of truth for the same fact.
 */

/** Initials are the honest fallback: no avatar URL exists for a person in any payload. */
function initials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join('');
}

/**
 * The people who run the brand. Branch staff are not recipients of a content review: they check
 * visits in, and telling them about a deliverable is telling the wrong person.
 */
async function brandRecipients(exec: Executor, brandId: string) {
  const rows = await exec
    .select({ userId: schema.brandMembers.userId })
    .from(schema.brandMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.brandMembers.userId))
    .where(and(eq(schema.brandMembers.brandId, brandId), eq(schema.users.isActive, true)));
  return [...new Set(rows.map((r) => r.userId))];
}

/** The influencer's own account. Null when the profile has no user yet: nothing to notify. */
async function influencerUser(exec: Executor, influencerId: string) {
  const [row] = await exec
    .select({ userId: schema.influencers.userId })
    .from(schema.influencers)
    .where(eq(schema.influencers.id, influencerId));
  return row?.userId ?? null;
}

async function coverageContext(exec: Executor, invitationId: string) {
  const [row] = await exec
    .select({
      brandId: schema.campaigns.brandId,
      campaignName: schema.campaigns.name,
      brandName: schema.brands.name,
      influencerId: schema.invitations.influencerId,
      influencerName: schema.influencers.displayName,
    })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
    .where(eq(schema.invitations.id, invitationId));
  return row ?? null;
}

/** An influencer sent a deliverable: the brand's people are the ones who owe a decision. */
export async function coverageSubmittedRows(
  exec: Executor,
  invitationId: string,
  coverageId: string,
): Promise<NotificationRow[]> {
  const ctx = await coverageContext(exec, invitationId);
  if (!ctx) return [];
  const recipients = await brandRecipients(exec, ctx.brandId);
  return recipients.map((userId) => ({
    userId,
    category: 'coverages',
    title: 'تغطية جديدة بانتظار المراجعة',
    body: 'أرسلت {influencer} تغطية جديدة لحملة {campaign}.',
    bodyParams: { influencer: ctx.influencerName, campaign: ctx.campaignName },
    subjectType: 'coverage',
    subjectId: coverageId,
    subjectNames: { campaign: ctx.campaignName, brand: ctx.brandName, influencer: ctx.influencerName },
    actorKind: 'influencer',
    actorId: ctx.influencerId,
    actorName: ctx.influencerName,
    actorInitials: initials(ctx.influencerName),
    status: 'requires_action',
    statusLabel: 'بانتظار المراجعة',
    actionLabel: 'مراجعة التغطية',
    actionKind: 'primary',
    actionTarget: `/coverages/${coverageId}`,
    icon: 'image',
  }));
}

/** The brand decided a deliverable: the influencer is the only person who can act on that. */
export async function coverageReviewedRows(
  exec: Executor,
  coverageId: string,
  status: 'APPROVED' | 'REVISION_REQUESTED' | 'REJECTED',
): Promise<NotificationRow[]> {
  const [row] = await exec
    .select({
      invitationId: schema.coverages.invitationId,
      brandId: schema.campaigns.brandId,
      campaignName: schema.campaigns.name,
      brandName: schema.brands.name,
      influencerId: schema.invitations.influencerId,
      influencerName: schema.influencers.displayName,
    })
    .from(schema.coverages)
    .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
    .where(eq(schema.coverages.id, coverageId));
  if (!row) return [];
  const userId = await influencerUser(exec, row.influencerId);
  if (!userId) return [];

  const copy = {
    APPROVED: { title: 'تم اعتماد تغطيتك', label: 'معتمدة', status: 'none' as const },
    REVISION_REQUESTED: { title: 'طلب تعديل على تغطيتك', label: 'بانتظار تعديل', status: 'requires_action' as const },
    REJECTED: { title: 'تم رفض تغطيتك', label: 'مرفوضة', status: 'requires_action' as const },
  }[status];

  return [
    {
      userId,
      category: 'coverages',
      title: copy.title,
      body: 'قرار {brand} على تغطيتك في حملة {campaign}.',
      bodyParams: { brand: row.brandName, campaign: row.campaignName },
      subjectType: 'coverage',
      subjectId: coverageId,
      subjectNames: { campaign: row.campaignName, brand: row.brandName, influencer: row.influencerName },
      actorKind: 'brand',
      actorId: row.brandId,
      actorName: row.brandName,
      actorInitials: initials(row.brandName),
      status: copy.status,
      statusLabel: copy.label,
      actionLabel: 'عرض التغطية',
      actionKind: 'primary',
      actionTarget: `/invitations/${row.invitationId}`,
      icon: 'image',
    },
  ];
}
