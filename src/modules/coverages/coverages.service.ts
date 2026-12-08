import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, ne, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { assertExecutionTransition } from '../campaigns/state.js';

export const submitSchema = z
  .object({
    platform: z.enum(['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK']),
    format: z.enum(['POST', 'STORY', 'REEL', 'VIDEO', 'TWEET']),
    url: z.string().url().optional(),
    mediaKey: z.string().min(1).optional(),
  })
  .refine((v) => Boolean(v.url || v.mediaKey), { message: 'Provide a published url or an uploaded media key' });

export const reviewSchema = z
  .object({
    status: z.enum(['APPROVED', 'REVISION_REQUESTED', 'REJECTED']),
    feedback: z.string().max(2000).optional(),
  })
  .refine((v) => v.status === 'APPROVED' || Boolean(v.feedback?.trim()), {
    message: 'Feedback is required when requesting a revision or rejecting',
  });

@Injectable()
export class CoveragesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Influencer submits coverage after the visit is checked in. */
  async submit(influencerId: string, invitationId: string, input: z.infer<typeof submitSchema>) {
    const [invitation] = await this.db
      .select()
      .from(schema.invitations)
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.influencerId, influencerId)));
    if (!invitation) throw new NotFoundException('Invitation not found');
    if (!['CHECKED_IN', 'CONTENT_SUBMITTED'].includes(invitation.executionStatus)) {
      throw new ForbiddenException('Coverage can be submitted after check-in');
    }
    if (invitation.executionStatus === 'CHECKED_IN') {
      assertExecutionTransition('CHECKED_IN', 'CONTENT_SUBMITTED');
      await this.db
        .update(schema.invitations)
        .set({ executionStatus: 'CONTENT_SUBMITTED', updatedAt: new Date() })
        .where(eq(schema.invitations.id, invitationId));
    }
    const [coverage] = await this.db
      .insert(schema.coverages)
      .values({ invitationId, platform: input.platform, format: input.format, url: input.url, mediaKey: input.mediaKey })
      .returning();
    return coverage;
  }

  /** Brand review of a coverage. A revision request or rejection must say why. */
  async review(ctx: BrandContext, coverageId: string, input: z.infer<typeof reviewSchema>) {
    const [row] = await this.db
      .select({
        id: schema.coverages.id,
        status: schema.coverages.status,
        brandId: schema.campaigns.brandId,
        invitationId: schema.coverages.invitationId,
      })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.coverages.id, coverageId));
    if (!row || row.brandId !== ctx.brandId) throw new NotFoundException('Coverage not found');
    if (row.status === input.status) throw new BadRequestException(`Coverage is already ${input.status}`);
    const [updated] = await this.db
      .update(schema.coverages)
      .set({ status: input.status, feedback: input.feedback ?? null, reviewedAt: new Date() })
      .where(eq(schema.coverages.id, coverageId))
      .returning();
    await this.publishIfEveryCoverageApproved(row.invitationId);
    return updated;
  }

  /**
   * Content review is the last decision the brand makes on an invitation: once every coverage on
   * it is approved there is nothing left to decide, so the execution moves to CONTENT_APPROVED. The
   * approval of the last coverage is what triggers it, so the chain does not depend on a worker
   * running or on anyone remembering to press something else.
   */
  private async publishIfEveryCoverageApproved(invitationId: string) {
    const undecided = await this.db
      .select({ id: schema.coverages.id })
      .from(schema.coverages)
      .where(and(eq(schema.coverages.invitationId, invitationId), ne(schema.coverages.status, 'APPROVED')))
      .limit(1);
    if (undecided.length) return;
    const [invitation] = await this.db
      .select({ executionStatus: schema.invitations.executionStatus })
      .from(schema.invitations)
      .where(eq(schema.invitations.id, invitationId));
    if (invitation?.executionStatus !== 'CONTENT_SUBMITTED') return;
    assertExecutionTransition('CONTENT_SUBMITTED', 'CONTENT_APPROVED');
    await this.db
      .update(schema.invitations)
      .set({ executionStatus: 'CONTENT_APPROVED', updatedAt: new Date() })
      .where(eq(schema.invitations.id, invitationId));
  }

  /**
   * The rows behind the queue, optionally narrowed to one status and one campaign.
   *
   * The campaign filter exists so a brand can reach this queue from the campaign it is looking at,
   * instead of hunting the whole brand's coverages for the rows that belong to it.
   */
  private hubFilters(
    ctx: BrandContext,
    status?: 'PENDING' | 'APPROVED' | 'REVISION_REQUESTED' | 'REJECTED',
    campaignId?: string,
  ): SQL[] {
    const filters: SQL[] = [eq(schema.campaigns.brandId, ctx.brandId)];
    if (status) filters.push(eq(schema.coverages.status, status));
    if (campaignId) filters.push(eq(schema.campaigns.id, campaignId));
    return filters;
  }

  /** The columns the queue shows: who, which campaign, what was published. */
  private hubRows(filters: SQL[]) {
    return this.db
      .select({
        id: schema.coverages.id,
        status: schema.coverages.status,
        platform: schema.coverages.platform,
        format: schema.coverages.format,
        url: schema.coverages.url,
        feedback: schema.coverages.feedback,
        createdAt: schema.coverages.createdAt,
        invitationId: schema.coverages.invitationId,
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        influencerId: schema.influencers.id,
        influencerName: schema.influencers.displayName,
      })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .where(and(...filters));
  }

  /** Coverage hub: every coverage in the brand, optionally narrowed to one status and one campaign. */
  hub(
    ctx: BrandContext,
    status?: 'PENDING' | 'APPROVED' | 'REVISION_REQUESTED' | 'REJECTED',
    campaignId?: string,
  ) {
    return this.hubRows(this.hubFilters(ctx, status, campaignId)).orderBy(desc(schema.coverages.createdAt));
  }

  /**
   * One page of the queue, with the count the filter matches rather than the count of rows returned.
   *
   * The array route above answers the coverage screen, which loads the whole queue in one response.
   * A list that loads as the reader scrolls needs the total up front and a bounded payload, so the
   * report table asks here instead: same filters, same rows, same order, one page at a time.
   */
  async hubPage(
    ctx: BrandContext,
    paging: { page: number; pageSize: number },
    status?: 'PENDING' | 'APPROVED' | 'REVISION_REQUESTED' | 'REJECTED',
    campaignId?: string,
  ) {
    const filters = this.hubFilters(ctx, status, campaignId);
    const [counted] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .where(and(...filters));
    const items = await this.hubRows(filters)
      .orderBy(desc(schema.coverages.createdAt))
      .limit(paging.pageSize)
      .offset((paging.page - 1) * paging.pageSize);
    return { items, total: Number(counted?.total ?? 0), page: paging.page, pageSize: paging.pageSize };
  }

  async listForInvitation(influencerId: string, invitationId: string) {
    const [invitation] = await this.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.influencerId, influencerId)));
    if (!invitation) throw new NotFoundException('Invitation not found');
    return this.db.select().from(schema.coverages).where(eq(schema.coverages.invitationId, invitationId));
  }
}
