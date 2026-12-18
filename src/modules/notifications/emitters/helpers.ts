import { and, eq } from 'drizzle-orm';
import { schema } from '../../../db/db.js';
import type { Executor } from '../notifications.service.js';

/** Initials are the honest fallback: no avatar URL exists for a person in any payload. */
export function initials(name: string) {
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
export async function brandRecipients(exec: Executor, brandId: string) {
  const rows = await exec
    .select({ userId: schema.brandMembers.userId })
    .from(schema.brandMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.brandMembers.userId))
    .where(and(eq(schema.brandMembers.brandId, brandId), eq(schema.users.isActive, true)));
  return [...new Set(rows.map((r) => r.userId))];
}

/**
 * The platform's own people, read as their own recipient set. Deliberately not the brand query with a
 * flag on it: brand members and platform admins answer different questions, and a later change to who
 * runs a brand must not be able to leak brand traffic into the platform's journal or the reverse.
 */
export async function adminRecipients(exec: Executor) {
  const rows = await exec
    .select({ userId: schema.users.id })
    .from(schema.users)
    .where(and(eq(schema.users.role, 'PLATFORM_ADMIN'), eq(schema.users.isActive, true)));
  return [...new Set(rows.map((r) => r.userId))];
}

/** The influencer's own account. Null when the profile has no user yet: nothing to notify. */
export async function influencerUser(exec: Executor, influencerId: string) {
  const [row] = await exec
    .select({ userId: schema.influencers.userId })
    .from(schema.influencers)
    .where(eq(schema.influencers.id, influencerId));
  return row?.userId ?? null;
}

export async function coverageContext(exec: Executor, invitationId: string) {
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

export async function invitationContext(exec: Executor, invitationId: string) {
  const [row] = await exec
    .select({
      campaignId: schema.campaigns.id,
      campaignName: schema.campaigns.name,
      currency: schema.campaigns.currency,
      brandId: schema.campaigns.brandId,
      brandName: schema.brands.name,
      influencerId: schema.invitations.influencerId,
      influencerName: schema.influencers.displayName,
      offerNet: schema.invitations.offerNet,
      proposedNet: schema.invitations.proposedNet,
      expiresAt: schema.invitations.expiresAt,
    })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
    .where(eq(schema.invitations.id, invitationId));
  return row ?? null;
}
