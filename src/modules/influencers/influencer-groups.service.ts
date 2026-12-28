import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DB, schema, type Db } from '../../db/db.js';
import { recordAudit } from '../platform/audit.service.js';
import { SettingsService } from '../platform/settings.service.js';
import { tierForBands } from './tier.js';

// A group name is what a brand types and what it will see in a list, so it is trimmed and capped
// rather than stored as sent: the uniqueness key is the trimmed, lowercased name, so two groups that
// read the same to a person cannot both exist inside one brand.
export const groupNameSchema = z.string().trim().min(1).max(80);

export const createGroupSchema = z.object({
  name: groupNameSchema,
  influencerIds: z.array(z.string().uuid()).max(200).optional(),
});

export const renameGroupSchema = z.object({ name: groupNameSchema });

export const groupMembersSchema = z.object({ influencerIds: z.array(z.string().uuid()).min(1).max(200) });

export const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const groupSummarySchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  memberCount: z.number().int(),
  // The frame's two chips on the list are drawn from these, so the list has to carry them: a screen that asked the
  // detail route per row to get one number made twenty-five requests on a page of twenty-five. Same definitions as
  // the detail route - a campaign belongs to a group when at least one current member was invited to it, and
  // running is ACTIVE and nothing else.
  campaignsJoined: z.number().int(),
  campaignsRunning: z.number().int(),
  updatedAt: z.string(),
});

/**
 * The KPI row above the groups list.
 *
 * Two aggregates a screen cannot compute from the rows it holds: the rows are one page, and a person in
 * three groups is one person, not three. Both use the same definitions the per-group numbers use, so the
 * header and the rows cannot say different things about the same data.
 */
export const groupListSummarySchema = z.object({
  // Distinct people: one influencer in three groups is one influencer, which is what "classified" means.
  influencersInGroups: z.number().int(),
  // The directory she is being classified out of: every influencer row, the same table the discovery list
  // counts. Not the page, and not the groups' memberships summed.
  influencersTotal: z.number().int(),
  // Campaigns running across all of this brand's groups, counted once each however many members were
  // invited, and ACTIVE only - the same rule the per-group running count applies.
  campaignsRunning: z.number().int(),
});

export const groupMemberSchema = z.object({
  // Null when the influencer row is gone: the member is still listed, so the brand sees why its count
  // does not match what it can invite.
  influencerId: z.string().uuid().nullable(),
  displayName: z.string().nullable(),
  handle: z.string().nullable(),
  platforms: z.array(z.string()),
  // The figures the member row draws. Followers and engagement come from the same channel, the largest
  // one, because a follower count from one platform beside an engagement figure from another is a
  // number no platform reports and it reads as precise. All of these are stored columns, not a live
  // platform fetch, so they are exactly as fresh as the rest of the influencer's profile.
  avatarUrl: z.string().nullable(),
  followers: z.number().int().nullable(),
  engagementRate: z.number().nullable(),
  // The specialty codes, which the console labels from its own taxonomy.
  categories: z.array(z.string()),
  // الفئة, computed from the bands and this person's largest verified channel, exactly as the campaign's offers
  // table computes it: the member table sits one click from that table and must not call the same person a
  // different tier. Null only when the platform has no bands configured.
  tier: z.string().nullable(),
  // «مشاركات المجموعة»: the campaigns of this group she actually took part in - an invitation that reached a state
  // where she agreed and it went somewhere. Not the invitations she was sent: a person invited to ten campaigns who
  // declined eight did not take part in ten, and the history tab already carries `invited` for that other question.
  campaignsParticipated: z.number().int(),
  availability: z.enum(['AVAILABLE', 'UNAVAILABLE']),
  unavailableReason: z.enum(['NOT_APPROVED', 'HIDDEN', 'GONE']).nullable(),
});

/**
 * One campaign the group has been part of, as the group's second tab draws it.
 *
 * `invited` counts the group's members who were invited to that campaign, which is the honest number: a
 * group of twenty sent to a campaign that invited nine of them has not "joined" it twenty times.
 */
export const groupCampaignSchema = z.object({
  campaignId: z.string().uuid(),
  name: z.string(),
  status: z.string(),
  startsOn: z.string().nullable(),
  endsOn: z.string().nullable(),
  invited: z.number().int(),
});

export const groupDetailSchema = groupSummarySchema.extend({
  // How many campaigns the group has been part of, and how many of those are running now. A campaign
  // counts for the group when at least one of its current members was invited to it - the group has no
  // record of its own of having been "sent" anywhere, and inventing one would be a table nobody writes.
  campaignsJoined: z.number().int(),
  campaignsRunning: z.number().int(),
  members: z.array(groupMemberSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

@Injectable()
export class InfluencerGroupsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly settings: SettingsService,
  ) {}

  private nameKey(name: string) {
    return name.trim().toLowerCase();
  }

  async list(brandId: string, page: number, pageSize: number) {
    const [total] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.influencerGroups)
      .where(eq(schema.influencerGroups.brandId, brandId));
    const rows = await this.db
      .select({
        id: schema.influencerGroups.id,
        name: schema.influencerGroups.name,
        updatedAt: schema.influencerGroups.updatedAt,
      })
      .from(schema.influencerGroups)
      .where(eq(schema.influencerGroups.brandId, brandId))
      .orderBy(desc(schema.influencerGroups.updatedAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    // A count over the whole group, never the slice a screen happens to hold.
    const counts = rows.length
      ? await this.db
          .select({ groupId: schema.influencerGroupMembers.groupId, count: sql<number>`count(*)::int` })
          .from(schema.influencerGroupMembers)
          .where(inArray(schema.influencerGroupMembers.groupId, rows.map((row) => row.id)))
          .groupBy(schema.influencerGroupMembers.groupId)
      : [];
    const byGroup = new Map(counts.map((row) => [row.groupId, row.count]));
    const campaignFigures = await this.campaignCountsFor(rows.map((row) => row.id));
    const groups = rows.map((row) => ({
      ...row,
      memberCount: byGroup.get(row.id) ?? 0,
      // Zero for a group nobody has invited yet: an absence of campaigns is a zero, and a null here would read as
      // "not counted".
      campaignsJoined: campaignFigures.get(row.id)?.joined ?? 0,
      campaignsRunning: campaignFigures.get(row.id)?.running ?? 0,
    }));
    return { groups, total: total.count, page, pageSize, summary: await this.summary(brandId) };
  }

  /**
   * The figures above the list, over the brand's groups rather than the page on screen.
   *
   * People are counted distinctly: membership rows are not people, and an influencer saved into three
   * groups is one influencer classified. Campaigns follow the per-group definition exactly - a campaign
   * belongs to a group when at least one of its current members was invited to it, and running is ACTIVE
   * and nothing else - then counted once across every group, so a campaign two groups both joined is one
   * campaign and not two.
   */
  async summary(brandId: string) {
    const [grouped] = await this.db
      .select({ count: sql<number>`count(distinct ${schema.influencerGroupMembers.influencerId})::int` })
      .from(schema.influencerGroupMembers)
      .innerJoin(schema.influencerGroups, eq(schema.influencerGroups.id, schema.influencerGroupMembers.groupId))
      .where(eq(schema.influencerGroups.brandId, brandId));
    const [directory] = await this.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencers);
    const [running] = await this.db
      .select({ count: sql<number>`count(distinct ${schema.campaigns.id})::int` })
      .from(schema.influencerGroupMembers)
      .innerJoin(schema.influencerGroups, eq(schema.influencerGroups.id, schema.influencerGroupMembers.groupId))
      .innerJoin(schema.invitations, eq(schema.invitations.influencerId, schema.influencerGroupMembers.influencerId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(and(eq(schema.influencerGroups.brandId, brandId), eq(schema.campaigns.status, 'ACTIVE')));
    return {
      influencersInGroups: grouped.count,
      influencersTotal: directory.count,
      campaignsRunning: running.count,
    };
  }

  private async owned(brandId: string, id: string) {
    const [group] = await this.db
      .select()
      .from(schema.influencerGroups)
      .where(and(eq(schema.influencerGroups.id, id), eq(schema.influencerGroups.brandId, brandId)));
    // Another brand's group is not found rather than forbidden: a 403 would confirm the id exists.
    if (!group) throw new NotFoundException({ code: 'GROUP_NOT_FOUND', message: 'No such group' });
    return group;
  }

  /**
   * Availability is a write-time fact. An id that does not exist, is not approved, or is not visible is
   * refused with one code for all three, so this call cannot be used to probe which ids exist, and a
   * group can never hold an influencer a brand could not invite.
   */
  private async assertAvailable(influencerIds: string[]) {
    const wanted = [...new Set(influencerIds)];
    if (wanted.length === 0) return;
    const rows = await this.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(
        and(
          inArray(schema.influencers.id, wanted),
          eq(schema.influencers.approvalStatus, 'APPROVED'),
          eq(schema.influencers.isVisible, true),
        ),
      );
    const available = new Set(rows.map((row) => row.id));
    const missing = wanted.filter((id) => !available.has(id));
    if (missing.length > 0) {
      throw new BadRequestException({
        code: 'INFLUENCER_NOT_AVAILABLE',
        message: 'Some of these influencers cannot be added to a group',
        influencerIds: missing,
      });
    }
  }

  private async assertNameFree(brandId: string, key: string, exceptId?: string) {
    const [clash] = await this.db
      .select({ id: schema.influencerGroups.id })
      .from(schema.influencerGroups)
      .where(and(eq(schema.influencerGroups.brandId, brandId), eq(schema.influencerGroups.nameKey, key)));
    if (clash && clash.id !== exceptId) {
      throw new ConflictException({ code: 'GROUP_NAME_TAKEN', message: 'This brand already has a group with that name' });
    }
  }

  /**
   * The campaign figures for many groups at once, so a page of twenty-five is one query rather than twenty-five.
   *
   * One definition for both routes: the list and the detail call this, so a chip and the tab behind it cannot
   * disagree about the same group. `joined` counts distinct campaigns, not invitations, and `running` counts the
   * ACTIVE ones - PAUSED is not running and COMPLETED is over.
   */
  private async campaignCountsFor(groupIds: string[]) {
    const result = new Map<string, { joined: number; running: number }>();
    if (groupIds.length === 0) return result;
    const rows = await this.db
      .select({
        groupId: schema.influencerGroupMembers.groupId,
        joined: sql<number>`count(distinct ${schema.campaigns.id})::int`,
        running: sql<number>`count(distinct case when ${schema.campaigns.status} = 'ACTIVE' then ${schema.campaigns.id} end)::int`,
      })
      .from(schema.influencerGroupMembers)
      .innerJoin(schema.invitations, eq(schema.invitations.influencerId, schema.influencerGroupMembers.influencerId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(inArray(schema.influencerGroupMembers.groupId, groupIds))
      .groupBy(schema.influencerGroupMembers.groupId);
    for (const row of rows) result.set(row.groupId, { joined: row.joined, running: row.running });
    return result;
  }

  private async memberCount(groupId: string) {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.influencerGroupMembers)
      .where(eq(schema.influencerGroupMembers.groupId, groupId));
    return row.count;
  }

  async create(brandId: string, userId: string | null, input: { name: string; influencerIds?: string[] }) {
    const key = this.nameKey(input.name);
    await this.assertNameFree(brandId, key);
    await this.assertAvailable(input.influencerIds ?? []);
    const [group] = await this.db
      .insert(schema.influencerGroups)
      .values({ brandId, name: input.name.trim(), nameKey: key, createdBy: userId })
      .returning();
    if (input.influencerIds?.length) {
      await this.db
        .insert(schema.influencerGroupMembers)
        .values([...new Set(input.influencerIds)].map((influencerId) => ({ groupId: group.id, influencerId })))
        .onConflictDoNothing();
    }
    await this.record({
      brandId,
      actorUserId: userId,
      action: 'GROUP_CREATED',
      groupId: group.id,
      from: null,
      to: {
        name: group.name,
        memberIds: [...new Set(input.influencerIds ?? [])],
      },
    });
    const page = await this.members(group.id, 1, 100);
    return {
      id: group.id,
      name: group.name,
      memberCount: page.total,
      // A group that was just created has been part of nothing: zero, stated, not omitted.
      campaignsJoined: 0,
      campaignsRunning: 0,
      updatedAt: group.updatedAt,
      ...page,
    };
  }

  async detail(brandId: string, id: string, page: number, pageSize: number) {
    const group = await this.owned(brandId, id);
    const [members, campaigns] = await Promise.all([
      this.members(group.id, page, pageSize),
      this.campaignCountsFor([group.id]).then((map) => map.get(group.id) ?? { joined: 0, running: 0 }),
    ]);
    return {
      id: group.id,
      name: group.name,
      memberCount: members.total,
      updatedAt: group.updatedAt,
      campaignsJoined: campaigns.joined,
      campaignsRunning: campaigns.running,
      ...members,
    };
  }

  /**
   * The campaigns this group has been part of, newest first, one page at a time.
   *
   * A campaign belongs to the group when at least one of the group's current members was invited to it.
   * That is a read over the invitations the brand already has, not a stored membership: removing somebody
   * from a group changes this history, and it should - the tab answers "what has this group done", and
   * a person who is no longer in the group did not do it with them.
   */
  async campaignHistory(brandId: string, id: string, page: number, pageSize: number) {
    const group = await this.owned(brandId, id);
    const [total] = await this.db
      .select({ count: sql<number>`count(distinct ${schema.invitations.campaignId})::int` })
      .from(schema.influencerGroupMembers)
      .innerJoin(schema.invitations, eq(schema.invitations.influencerId, schema.influencerGroupMembers.influencerId))
      .where(eq(schema.influencerGroupMembers.groupId, group.id));
    const rows = await this.db
      .select({
        campaignId: schema.campaigns.id,
        name: schema.campaigns.name,
        status: schema.campaigns.status,
        startsOn: schema.campaigns.startsOn,
        endsOn: schema.campaigns.endsOn,
        invited: sql<number>`count(distinct ${schema.invitations.influencerId})::int`,
      })
      .from(schema.influencerGroupMembers)
      .innerJoin(schema.invitations, eq(schema.invitations.influencerId, schema.influencerGroupMembers.influencerId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.influencerGroupMembers.groupId, group.id))
      .groupBy(schema.campaigns.id, schema.campaigns.name, schema.campaigns.status, schema.campaigns.startsOn, schema.campaigns.endsOn)
      .orderBy(desc(schema.campaigns.startsOn), desc(schema.campaigns.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    return {
      campaigns: rows.map((row) => ({
        campaignId: row.campaignId,
        name: row.name,
        status: row.status,
        startsOn: row.startsOn ?? null,
        endsOn: row.endsOn ?? null,
        invited: row.invited,
      })),
      total: total?.count ?? 0,
      page,
      pageSize,
    };
  }

  async rename(brandId: string, id: string, name: string) {
    const group = await this.owned(brandId, id);
    const key = this.nameKey(name);
    await this.assertNameFree(brandId, key, group.id);
    const [updated] = await this.db
      .update(schema.influencerGroups)
      .set({ name: name.trim(), nameKey: key, updatedAt: new Date() })
      .where(eq(schema.influencerGroups.id, group.id))
      .returning();
    await this.record({
      brandId,
      actorUserId: null,
      action: 'GROUP_RENAMED',
      groupId: group.id,
      from: { name: group.name },
      to: { name: updated.name },
    });
    const figures = (await this.campaignCountsFor([updated.id])).get(updated.id) ?? { joined: 0, running: 0 };
    return {
      id: updated.id,
      name: updated.name,
      memberCount: await this.memberCount(updated.id),
      campaignsJoined: figures.joined,
      campaignsRunning: figures.running,
      updatedAt: updated.updatedAt,
    };
  }

  async addMembers(brandId: string, id: string, influencerIds: string[]) {
    const group = await this.owned(brandId, id);
    await this.assertAvailable(influencerIds);
    const wanted = [...new Set(influencerIds)];
    const inserted = await this.db
      .insert(schema.influencerGroupMembers)
      .values(wanted.map((influencerId) => ({ groupId: group.id, influencerId })))
      .onConflictDoNothing()
      .returning({ id: schema.influencerGroupMembers.id });
    await this.db.update(schema.influencerGroups).set({ updatedAt: new Date() }).where(eq(schema.influencerGroups.id, group.id));
    if (inserted.length) {
      await this.record({
        brandId,
        actorUserId: null,
        action: 'GROUP_MEMBERS_ADDED',
        groupId: group.id,
        from: null,
        to: { influencerIds: wanted, added: inserted.length },
      });
    }
    return { added: inserted.length, alreadyIn: wanted.length - inserted.length };
  }

  async removeMembers(brandId: string, id: string, influencerIds: string[]) {
    const group = await this.owned(brandId, id);
    const removed = await this.db
      .delete(schema.influencerGroupMembers)
      .where(and(eq(schema.influencerGroupMembers.groupId, group.id), inArray(schema.influencerGroupMembers.influencerId, influencerIds)))
      .returning({ id: schema.influencerGroupMembers.id });
    await this.db.update(schema.influencerGroups).set({ updatedAt: new Date() }).where(eq(schema.influencerGroups.id, group.id));
    if (removed.length) {
      await this.record({
        brandId,
        actorUserId: null,
        action: 'GROUP_MEMBERS_REMOVED',
        groupId: group.id,
        from: { influencerIds },
        to: null,
      });
    }
    return { removed: removed.length };
  }

  /** A group is a list, not a record of what happened: deleting it touches nothing already sent from it. */
  async remove(brandId: string, id: string) {
    const group = await this.owned(brandId, id);
    const members = await this.members(group.id, 1, 100);
    await this.db.delete(schema.influencerGroups).where(eq(schema.influencerGroups.id, group.id));
    // The group is gone, so the row is the only place its name and its size survive.
    await this.record({
      brandId,
      actorUserId: null,
      action: 'GROUP_DELETED',
      groupId: group.id,
      from: { name: group.name, memberCount: members.total },
      to: null,
    });
    return { deleted: true };
  }

  /** Group changes are a brand's own bookkeeping, written under its organization so it can read them. */
  private async record(entry: {
    brandId: string;
    actorUserId: string | null;
    action: string;
    groupId: string;
    from: unknown;
    to: unknown;
  }) {
    const [brand] = await this.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, entry.brandId));
    await recordAudit(this.db, {
      scope: 'BRAND',
      organizationId: brand?.organizationId ?? null,
      actorUserId: entry.actorUserId,
      action: entry.action,
      subjectKind: 'INFLUENCER_GROUP',
      subjectId: entry.groupId,
      from: entry.from,
      to: entry.to,
      metadata: { brandId: entry.brandId },
    });
  }

  private async members(groupId: string, page: number, pageSize: number) {
    const [total] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.influencerGroupMembers)
      .where(eq(schema.influencerGroupMembers.groupId, groupId));
    const rows = await this.db
      .select({
        influencerId: schema.influencerGroupMembers.influencerId,
        displayName: schema.influencers.displayName,
        approvalStatus: schema.influencers.approvalStatus,
        isVisible: schema.influencers.isVisible,
        categories: schema.influencers.categories,
      })
      .from(schema.influencerGroupMembers)
      .leftJoin(schema.influencers, eq(schema.influencers.id, schema.influencerGroupMembers.influencerId))
      .where(eq(schema.influencerGroupMembers.groupId, groupId))
      .orderBy(asc(schema.influencerGroupMembers.addedAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const ids = rows.map((row) => row.influencerId).filter((value): value is string => Boolean(value));
    const accounts = ids.length
      ? await this.db
          .select({
            influencerId: schema.influencerAccounts.influencerId,
            platform: schema.influencerAccounts.platform,
            handle: schema.influencerAccounts.handle,
            followers: schema.influencerAccounts.followers,
            engagementRate: schema.influencerAccounts.engagementRate,
            avatarUrl: schema.influencerAccounts.avatarUrl,
            status: schema.influencerAccounts.status,
          })
          .from(schema.influencerAccounts)
          .where(inArray(schema.influencerAccounts.influencerId, ids))
          .orderBy(desc(schema.influencerAccounts.followers))
      : [];
    const byInfluencer = new Map<string, typeof accounts>();
    for (const account of accounts) {
      const list = byInfluencer.get(account.influencerId) ?? [];
      list.push(account);
      byInfluencer.set(account.influencerId, list);
    }
    // Her participation, counted over this group's campaigns. One query for the page rather than one per member,
    // and counted from the same invitation states the product treats as "she agreed": a positive list, so a state
    // appended to the enum later is excluded by default instead of silently counted as a participation.
    const participation = ids.length
      ? await this.db
          .select({
            influencerId: schema.invitations.influencerId,
            participated: sql<number>`count(distinct case when ${schema.invitations.status} in ('ACCEPTED','PRICED','VISIT_BOOKED','CHECKED_IN','CONTENT_SUBMITTED','PUBLISHED','COMPLETED') then ${schema.invitations.campaignId} end)::int`,
          })
          .from(schema.influencerGroupMembers)
          .innerJoin(schema.invitations, eq(schema.invitations.influencerId, schema.influencerGroupMembers.influencerId))
          .where(and(eq(schema.influencerGroupMembers.groupId, groupId), inArray(schema.influencerGroupMembers.influencerId, ids)))
          .groupBy(schema.invitations.influencerId)
      : [];
    const participatedBy = new Map(participation.map((row) => [row.influencerId, row.participated]));

    // The same rule the offers table uses: max followers and max engagement across VERIFIED channels only, so a
    // typed handle nobody checked cannot lift somebody into a band.
    const tierBands = await this.settings.get('tiers');
    const bandFor = new Map<string, string | null>();
    for (const [influencerId, channels] of byInfluencer) {
      const verified = channels.filter((channel) => channel.status === 'VERIFIED');
      bandFor.set(
        influencerId,
        verified.length === 0
          ? null
          : tierForBands(tierBands, {
              followers: Math.max(...verified.map((channel) => channel.followers)),
              engagementRate: verified.reduce<number | null>(
                (best, channel) => (channel.engagementRate === null ? best : Math.max(best ?? channel.engagementRate, channel.engagementRate)),
                null,
              ),
            }),
      );
    }
    const members = rows.map((row) => {
      const channels = row.influencerId ? (byInfluencer.get(row.influencerId) ?? []) : [];
      const availability = !row.influencerId
        ? ({ availability: 'UNAVAILABLE', unavailableReason: 'GONE' } as const)
        : row.approvalStatus !== 'APPROVED'
          ? ({ availability: 'UNAVAILABLE', unavailableReason: 'NOT_APPROVED' } as const)
          : !row.isVisible
            ? ({ availability: 'UNAVAILABLE', unavailableReason: 'HIDDEN' } as const)
            : ({ availability: 'AVAILABLE', unavailableReason: null } as const);
      return {
        influencerId: row.influencerId ?? null,
        // A name kept for a gone influencer would be the copy this table exists to avoid, so it is null.
        displayName: row.influencerId ? (row.displayName ?? null) : null,
        // The handle, the followers and the engagement figure all come from the largest channel: one
        // line per member, and the channel a brand reads first. Mixing channels would produce a number
        // that belongs to no platform.
        handle: channels[0]?.handle ?? null,
        platforms: channels.map((channel) => channel.platform),
        avatarUrl: channels[0]?.avatarUrl ?? null,
        followers: channels[0]?.followers ?? null,
        engagementRate: channels[0]?.engagementRate ?? null,
        categories: row.influencerId ? (row.categories ?? []) : [],
        tier: row.influencerId ? (bandFor.get(row.influencerId) ?? null) : null,
        // Zero, not null: nobody having invited her to this group's campaigns is a reading, and a null would say
        // the figure is unknown.
        campaignsParticipated: row.influencerId ? (participatedBy.get(row.influencerId) ?? 0) : 0,
        ...availability,
      };
    });
    return { members, total: total.count, page, pageSize };
  }
}
