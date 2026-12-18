import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, desc, eq, notExists } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { schema } from '../src/db/db.js';
import { NotificationsService } from '../src/modules/notifications/notifications.service.js';
import { readFileSync, readdirSync } from 'node:fs';
import { renderBody } from '../src/modules/notifications/journal.js';
import { coverageReviewedRows, invitationAnsweredRows, invitationCreatedRows } from '../src/modules/notifications/emitters.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

const successor = alias(schema.coverages, 'successor');

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let invitationId: string;
let brandId: string;
let ownerToken: string;
let influencerUserId: string;
let brandUserIds: string[];

const brandUserIdsFor = async (id: string) =>
  (await ctx.db.select({ userId: schema.brandMembers.userId }).from(schema.brandMembers).where(eq(schema.brandMembers.brandId, id))).map(
    (r) => r.userId,
  );

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);

  // An invitation that belongs to a brand this test holds a token for, put in the state a coverage
  // can be submitted from. The event under test is the submission, not the check-in.
  const rows = await ctx.db
    .select({ id: schema.invitations.id, brandId: schema.campaigns.brandId })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.invitations.influencerId, seed.influencerProfileId));
  const mine = rows.find((r) => r.brandId === seed.brandId) ?? rows.find((r) => r.brandId === seed.mixedCurrencyBrandId);
  if (!mine) throw new Error('no seeded invitation for the influencer on a brand we can act as');
  invitationId = mine.id;
  brandId = mine.brandId;
  ownerToken = brandId === seed.brandId ? seed.ownerToken : seed.glowOwnerToken;
  await ctx.db.update(schema.invitations).set({ executionStatus: 'CHECKED_IN' }).where(eq(schema.invitations.id, invitationId));

  const [influencerUser] = await ctx.db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, 'influencer1@example.com'));
  influencerUserId = influencerUser.id;
  brandUserIds = await brandUserIdsFor(brandId);
});

afterAll(async () => {
  await ctx.close();
});

/** The platform's own people, which the console's journal is addressed to. */
const adminUserIds = async () =>
  (
    await ctx.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(and(eq(schema.users.role, 'PLATFORM_ADMIN'), eq(schema.users.isActive, true)))
  ).map((r) => r.id);

const rowsFor = async (userId: string, category?: 'coverages' | 'campaigns' | 'invitations') => {
  const all = await ctx.db.select().from(schema.notifications).where(eq(schema.notifications.userId, userId));
  return category ? all.filter((r) => r.category === category) : all;
};

describe('the coverage emitters', () => {
  it('tells the brand and the platform that a deliverable arrived, and nobody else', async () => {
    const res = await request(ctx.http())
      .post(`/v1/influencer/invitations/${invitationId}/coverages`)
      .set({ Authorization: `Bearer ${seed.influencerToken}` })
      .send({ platform: 'INSTAGRAM', format: 'STORY', url: 'https://example.com/story' });
    expect(res.status).toBe(201);

    // Every active member of that brand, and nobody else.
    expect(brandUserIds.length).toBeGreaterThan(0);
    for (const userId of brandUserIds) {
      const rows = await rowsFor(userId, 'coverages');
      expect(rows).toHaveLength(1);
      expect(rows[0].actionLabel).toBe('مراجعة التغطية');
      expect(rows[0].status).toBe('requires_action');
      expect(rows[0].actorName).toBeTruthy();
      expect(rows[0].actorInitials).toBeTruthy();
      expect(rows[0].readAt).toBeNull();
    }

    // The platform moderates coverages, so its own people are told as well, in their own words: the
    // brand name is in an admin's body because an admin reads rows from every brand at once, and the
    // row points at the console's queue, which is the only coverage page the console has.
    const admins = await adminUserIds();
    expect(admins.length).toBeGreaterThan(0);
    for (const userId of admins) {
      const rows = await rowsFor(userId, 'coverages');
      expect(rows).toHaveLength(1);
      expect(rows[0].body).toContain('{brand}');
      expect(rows[0].actionTarget).toBe('/coverages');
      expect(rows[0].status).toBe('requires_action');
      expect(rows[0].readAt).toBeNull();
    }

    // The negative cases: the influencer is not told about her own submission, and the other
    // brand's people are not told about a deliverable that is not theirs.
    expect(await rowsFor(influencerUserId, 'coverages')).toHaveLength(0);
    for (const userId of await brandUserIdsFor(seed.mixedCurrencyBrandId)) {
      if (brandUserIds.includes(userId)) continue;
      expect(await rowsFor(userId, 'coverages')).toHaveLength(0);
    }
  });

  it('writes a platform row when the platform moves a campaign, in the words the console reads', async () => {
    // The platform's own route, not the emitter called directly: the wiring is part of what this proves.
    // An active campaign is paused; a draft is forced live, which is the move only the platform has.
    const list = await ctx.db
      .select({ id: schema.campaigns.id, name: schema.campaigns.name, status: schema.campaigns.status })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.brandId, brandId));
    const running = list.find((c) => c.status === 'ACTIVE');
    const campaign = running ?? list.find((c) => c.status === 'DRAFT');
    if (!campaign) throw new Error('no seeded campaign for this brand to move');
    const to = running ? 'PAUSED' : 'ACTIVE';
    const label = running ? 'متوقفة مؤقتاً' : 'نشطة';

    const res = await request(ctx.http())
      .post(`/v1/admin/campaigns/${campaign.id}/status`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .send({ status: to });
    expect(res.status).toBe(201);

    const admins = await adminUserIds();
    for (const userId of admins) {
      const row = (await rowsFor(userId, 'campaigns')).find((r) => r.subjectId === campaign.id);
      expect(row).toBeTruthy();
      expect(row!.title).toContain(campaign.name);
      expect(row!.actionTarget).toBe('/campaigns');
      expect(row!.statusLabel).toBe(label);
    }

    // One event, two audiences, two sentences: the brand reads about its own campaign, the console
    // reads one that names it. The brand's row is not the console's row.
    const brandRow = (await rowsFor(brandUserIds[0], 'campaigns')).find((r) => r.subjectId === campaign.id);
    expect(brandRow!.title).toBe(running ? 'تم إيقاف حملتك مؤقتاً' : 'حملتك أصبحت نشطة');
  });

  it('keeps the admin stream to the categories the console has chips for', async () => {
    // An invitation answer is the brand's news alone: the console's chips do not cover invitations, so
    // the row must not reach a platform admin however symmetrical it would look next to the others.
    const svc = ctx.app.get(NotificationsService);
    const rows = await invitationAnsweredRows(ctx.db, invitationId, 'ACCEPTED');
    expect(rows.length).toBeGreaterThan(0);
    await svc.emit(ctx.db, rows);

    // The emit landed: the brand has the row, so the admin's emptiness below is a rule and not a no-op.
    expect((await rowsFor(brandUserIds[0], 'invitations')).length).toBeGreaterThan(0);
    for (const userId of await adminUserIds()) {
      expect(await rowsFor(userId, 'invitations')).toHaveLength(0);
    }
  });

  it('tells the influencer and only the influencer what the brand decided', async () => {
    // The live row for this deliverable, not merely a row for this invitation: a resubmission leaves
    // the rejected row behind and points at it, so an unordered read here could pick history and ask
    // the brand to decide a coverage the service refuses with 409.
    const [coverage] = await ctx.db
      .select()
      .from(schema.coverages)
      .where(
        and(
          eq(schema.coverages.invitationId, invitationId),
          notExists(
            ctx.db
              .select({ id: successor.id })
              .from(successor)
              .where(eq(successor.supersedesId, schema.coverages.id)),
          ),
        ),
      )
      .orderBy(desc(schema.coverages.createdAt))
      .limit(1);
    expect(coverage).toBeTruthy();
    const before = (await rowsFor(brandUserIds[0], 'coverages')).length;

    const res = await request(ctx.http())
      .patch(`/v1/brand/coverages/${coverage.id}`)
      .set(headers(ownerToken, brandId))
      .send({ status: 'REVISION_REQUESTED', feedback: 'أضيفي الرابط في الوصف' });
    expect(res.status).toBe(200);

    const mine = await rowsFor(influencerUserId, 'coverages');
    expect(mine).toHaveLength(1);
    expect(mine[0].title).toBe('طلب تعديل على تغطيتك');
    expect(mine[0].statusLabel).toBe('بانتظار تعديل');
    // The decision is not news to the person who made it.
    expect((await rowsFor(brandUserIds[0], 'coverages')).length).toBe(before);
  });

  it('tells the influencer she was invited, the row the whole campaign waits on', async () => {
    const [invitation] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    const [campaign] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, invitation.campaignId));
    const brandBefore = (await rowsFor(brandUserIds[0], 'invitations')).length;
    const svc = ctx.app.get(NotificationsService);

    await svc.emit(ctx.db, await invitationCreatedRows(ctx.db, [invitationId]));

    const mine = (await rowsFor(influencerUserId, 'invitations')).filter((r) => r.subjectId === invitationId);
    expect(mine).toHaveLength(1);
    // The campaign is named in the title, not only in the body: a journal that says "an invitation"
    // without saying which campaign is a row she has to open to learn anything.
    // Stored as a template beside its values, rendered once by the API - so the row is checked through
    // the same render the screens use, not against the braces it is stored with.
    expect(renderBody(mine[0].title, { ...mine[0].subjectNames, ...mine[0].bodyParams })).toBe(
      `دعوة للمشاركة في حملة ${campaign.name}`,
    );
    expect(mine[0].status).toBe('deadline');
    expect(mine[0].statusLabel).toBe('بانتظار ردك');
    expect(mine[0].actionTarget).toBe(`/invitations/${invitationId}`);
    // The deadline is the invitation's own expiry, not the campaign's end: the thing she can answer
    // stops being answerable when the invitation does.
    expect(mine[0].deadlineAt?.toISOString() ?? null).toBe(invitation.expiresAt?.toISOString() ?? null);
    // Being invited is not news to the brand: the brand is who chose her.
    expect((await rowsFor(brandUserIds[0], 'invitations')).length).toBe(brandBefore);
  });

  it('names the platform when the platform decided, not the brand', async () => {
    const [coverage] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.invitationId, invitationId));
    const [admin] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.role, 'PLATFORM_ADMIN')).limit(1);
    // The platform decided: the row says so in decider_kind, which is the field the emitter reads.
    await ctx.db
      .update(schema.coverages)
      .set({ status: 'APPROVED', deciderKind: 'PLATFORM', reviewedBy: admin.id, reviewedAt: new Date() })
      .where(eq(schema.coverages.id, coverage.id));

    const rows = await coverageReviewedRows(ctx.db, coverage.id, 'APPROVED');
    expect(rows).toHaveLength(1);
    // The influencer has to know who to argue with: the sentence names the platform, and the brand's
    // name is not in the body at all, so it cannot read as the brand's decision.
    expect(rows[0].body).toContain('المنصة');
    expect(rows[0].body).not.toContain('{brand}');
  });

  it('does not claim the platform decided when the row cannot say who did', async () => {
    const [coverage] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.invitationId, invitationId));
    // A decision the column cannot account for: the platform's reviewer is not recorded, so the row is
    // UNKNOWN. Naming the platform here would tell the influencer to argue with the wrong party.
    await ctx.db
      .update(schema.coverages)
      .set({ status: 'APPROVED', deciderKind: 'UNKNOWN', reviewedBy: null, reviewedAt: new Date() })
      .where(eq(schema.coverages.id, coverage.id));

    const rows = await coverageReviewedRows(ctx.db, coverage.id, 'APPROVED');
    expect(rows).toHaveLength(1);
    expect(rows[0].body).not.toContain('المنصة');
    expect(rows[0].body).toContain('{brand}');
    expect(rows[0].actorKind).toBe('brand');
  });

  it('logs a failed write instead of failing the event it describes', async () => {
    const svc = ctx.app.get(NotificationsService);
    const [row] = await rowsFor(influencerUserId, 'coverages');
    // A recipient that cannot exist: the foreign key rejects the insert, and emit must not throw.
    await expect(svc.emit(ctx.db, [{ ...row, id: undefined as never, userId: '00000000-0000-4000-8000-000000000000' }])).resolves.toBeUndefined();
    expect(await ctx.db.select().from(schema.notifications).where(eq(schema.notifications.userId, '00000000-0000-4000-8000-000000000000'))).toHaveLength(0);
  });
});

/**
 * Every template in the emitter file, checked against the values the same file hands it.
 *
 * The payment approval title reached the console as «اعتُمدت دفعة حملة {campaign}», which proves one template
 * could be broken while nothing said so. A per-emitter test only proves the emitters somebody remembered to
 * test, so this reads the source: every `{placeholder}` in a title or a body has to appear as a key in a
 * bodyParams or subjectNames object in the same file. A key used and never supplied is the defect, and it is
 * caught here rather than on the console.
 */
describe('every notification template has a value behind its placeholders', () => {
  const emittersDir = new URL('../src/modules/notifications/emitters/', import.meta.url);
  const source = readdirSync(emittersDir)
    .filter((file) => file.endsWith('.ts'))
    .map((file) => readFileSync(new URL(file, emittersDir), 'utf8'))
    .join('\n');

  /** The keys of every bodyParams/subjectNames object literal in the file. */
  const suppliedKeys = () => {
    const keys = new Set<string>();
    const re = /(?:bodyParams|subjectNames):\s*\{/g;
    for (const match of source.matchAll(re)) {
      let depth = 1;
      let i = (match.index ?? 0) + match[0].length;
      const start = i;
      while (i < source.length && depth > 0) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') depth -= 1;
        i += 1;
      }
      const block = source.slice(start, i - 1);
      for (const key of block.matchAll(/([A-Za-z0-9_]+)\s*:/g)) keys.add(key[1]);
    }
    return keys;
  };

  /** The placeholders used by a title or a body template. */
  const usedPlaceholders = () => {
    const used = new Map<string, number>();
    const lines = source.split('\n');
    lines.forEach((line, index) => {
      if (!/\b(title|body):/.test(line)) return;
      for (const placeholder of line.matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
        used.set(placeholder[1], index + 1);
      }
    });
    return used;
  };

  it('has a value for every placeholder a title or body uses', () => {
    const supplied = suppliedKeys();
    const used = usedPlaceholders();
    expect(used.size).toBeGreaterThan(5);
    const unsupplied = [...used.entries()].filter(([key]) => !supplied.has(key)).map(([key, line]) => `${key} (line ${line})`);
    expect(unsupplied).toEqual([]);
  });
});
