import { eq, sql } from 'drizzle-orm';
import { createTestDb, type TestDb } from './db-fixtures.js';
import { seedDemo } from '../src/db/seed-data.js';
import { schema } from '../src/db/db.js';
import { asHHMM, zonedVisitSlot } from '../src/common/local-day.js';
import { DISCOVERY_FORMATS, FIRST_NAMES_FEMALE, FIRST_NAMES_MALE, FORMATS_BY_PLATFORM, seedPassword } from '../src/db/seed-data.js';

let ctx: TestDb;
let seedResult: Awaited<ReturnType<typeof seedDemo>>;
beforeAll(async () => {
  ctx = await createTestDb();
  seedResult = await seedDemo(ctx.db);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('demo seed', () => {
  it('produces demo-ready data with 200+ varied influencers', async () => {
    const result = seedResult;

    const [influencerCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencers);
    expect(influencerCount.count).toBeGreaterThanOrEqual(200);
    expect(result.influencers).toBe(influencerCount.count);

    const countries = await ctx.db.select().from(schema.countries);
    expect(countries.map((c) => c.code).sort()).toEqual(['EG', 'SA']);
    expect(countries.every((c) => c.campaignsEnabled)).toBe(true);
    expect([...new Set(countries.map((c) => c.currency))].sort()).toEqual(['EGP', 'SAR']);

    const [brandCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.brands);
    expect(brandCount.count).toBeGreaterThanOrEqual(3);
    const [campaignCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.campaigns);
    expect(campaignCount.count).toBeGreaterThanOrEqual(6);
    const [inviteCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.invitations);
    expect(inviteCount.count).toBeGreaterThan(30);
    const [coverageCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.coverages);
    expect(coverageCount.count).toBeGreaterThan(0);
    const [metricCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.campaignDailyMetrics);
    expect(metricCount.count).toBeGreaterThan(50);

    // The push-delivery screen is part of the demo: one accepted delivery per platform, so it reads as
    // a working feature rather than an empty table. The tokens are test values and must say so - a
    // seeded token that looked real would be a push aimed at a device nobody owns.
    const deliveries = await ctx.db.select().from(schema.pushDeliveries);
    expect(deliveries.map((row) => row.platform).sort()).toEqual(['ANDROID', 'IOS']);
    expect(deliveries.every((row) => row.status === 'SENT' && row.providerMessageId?.startsWith('test-'))).toBe(true);
    const seededDevices = await ctx.db.select().from(schema.deviceTokens);
    expect(seededDevices).toHaveLength(2);
    expect(seededDevices.every((row) => row.token.startsWith('TEST-') && row.revokedAt === null)).toBe(true);

    const settings = await ctx.db.select().from(schema.platformSettings);
    // The seeded set is the schema's own key list: a new setting is seeded with its default, and this
    // expectation is what fails when one is added and the seed forgets it.
    expect(settings.map((s) => s.key).sort()).toEqual(['auth', 'billing', 'chat', 'discovery', 'features', 'followerBands', 'industries', 'influencers', 'invitations', 'lists', 'matrix', 'notifications', 'otp', 'storage', 'taxonomies', 'team', 'tiers', 'uploads', 'urls', 'visits', 'wallet', 'walletTopup']);
    expect(settings.find((s) => s.key === 'features')?.value).toMatchObject({ chat: false, supportTicketSystem: false });

    // Variety: both countries, both genders, several categories, mixed verification and licensing.
    const variety = await ctx.db
      .select({
        countries: sql<number>`count(distinct country_code)::int`,
        genders: sql<number>`count(distinct gender)::int`,
        licenses: sql<number>`count(distinct license_status)::int`,
        verified: sql<number>`count(*) filter (where is_verified)::int`,
      })
      .from(schema.influencers);
    expect(variety[0].countries).toBe(2);
    expect(variety[0].genders).toBe(2);
    expect(variety[0].licenses).toBeGreaterThanOrEqual(2);
    expect(variety[0].verified).toBeGreaterThan(0);

    // 15 days of history per account, so the profile chart and forecast have real data.
    const [account] = await ctx.db.select().from(schema.influencerAccounts).limit(1);
    const history = await ctx.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.metricSnapshots)
      .where(eq(schema.metricSnapshots.accountId, account.id));
    expect(history[0].count).toBe(15);
  }, 120000);

  it('gives every chip the rail draws an account behind it, and every account a shape its rail draws', async () => {
    // The rail filters content type inside a platform, so the question is per platform, not per shape: TikTok's
    // ستوري chip asks for TikTok accounts publishing stories. A shape with no account behind it is a chip that
    // returns nobody, which reads as a broken filter; an account carrying a shape its platform's rail never draws
    // is a row no chip can reach. Three chips were empty on the served build on 29 Dec 2026 (TikTok ستوري,
    // Facebook ريلز, YouTube فيديو) because this list and the rail's disagreed.
    const accounts = await ctx.db
      .select({ id: schema.influencerAccounts.id, platform: schema.influencerAccounts.platform, formats: schema.influencerAccounts.formats })
      .from(schema.influencerAccounts);
    expect(accounts.length).toBeGreaterThan(0);

    const seenByPlatform = new Map<string, Set<string>>();
    for (const account of accounts) {
      expect(account.formats.length, `account ${account.id} has no shape`).toBeGreaterThan(0);
      const shapes = FORMATS_BY_PLATFORM[account.platform as keyof typeof FORMATS_BY_PLATFORM];
      expect(shapes, `no shape list for platform ${account.platform}`).toBeDefined();
      for (const format of account.formats) {
        expect(shapes as readonly string[], `${account.platform} account ${account.id} publishes ${format}, which its rail does not draw`).toContain(format);
      }
      const seen = seenByPlatform.get(account.platform) ?? new Set<string>();
      for (const format of account.formats) seen.add(format);
      seenByPlatform.set(account.platform, seen);
    }

    // Every chip the rail draws has someone behind it on a fresh database.
    for (const [platform, shapes] of Object.entries(FORMATS_BY_PLATFORM)) {
      for (const shape of shapes) {
        expect(seenByPlatform.get(platform)?.has(shape), `no seeded ${platform} account publishes ${shape}`).toBe(true);
      }
    }
    // And the four shapes are the whole vocabulary, so a shape added to one list alone is caught here.
    const everything = new Set([...seenByPlatform.values()].flatMap((seen) => [...seen]));
    expect([...everything].sort()).toEqual([...DISCOVERY_FORMATS].sort());
  });

  it('is repeatable without duplicating data', async () => {
    const before = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencers);
    await seedDemo(ctx.db);
    const after = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencers);
    expect(after[0].count).toBe(before[0].count);
  }, 120000);
});

describe('seeded visits', () => {
  it('sits inside a window its branch publishes, and no window ships over capacity', async () => {
    const branches = await ctx.db.select().from(schema.branches);
    const country = new Map(branches.map((row) => [row.id, row.countryCode]));
    const windows = await ctx.db.select().from(schema.visitWindows);
    const invitations = await ctx.db.select().from(schema.invitations);
    const booked = invitations.filter(
      (row) => row.visitAt && ['VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED'].includes(row.status),
    );
    expect(booked.length).toBeGreaterThan(0);

    // Capacity is held per window per date, so the check is per date: a week's total says nothing.
    const occupancy = new Map<string, number>();
    for (const invitation of booked) {
      const slot = zonedVisitSlot(country.get(invitation.branchId as string), new Date(invitation.visitAt as Date));
      const match = windows.find(
        (w) => w.branchId === invitation.branchId && w.dayOfWeek === slot.dayOfWeek && asHHMM(w.startsAt) <= slot.hhmm && slot.hhmm < asHHMM(w.endsAt),
      );
      expect(match, `visit ${invitation.id} at ${slot.dateKey} ${slot.hhmm} falls outside every window its branch publishes`).toBeDefined();
      occupancy.set(`${match!.id}|${slot.dateKey}`, (occupancy.get(`${match!.id}|${slot.dateKey}`) ?? 0) + 1);
    }
    const daysOf = (windowId: string) =>
      [...occupancy.entries()]
        .filter(([key]) => key.startsWith(`${windowId}|`))
        .map(([key, count]) => [key.slice(windowId.length + 1), count] as [string, number]);
    const peakOf = (windowId: string) => Math.max(0, ...daysOf(windowId).map(([, count]) => count));
    // Capacity belongs to one day, never to the week: the seed adds at most two spare places, so a
    // window carrying more capacity than its busiest day plus two was filled from the week's total.
    for (const window of windows) {
      expect(
        window.maxVisitors,
        `window ${window.id} ships capacity ${window.maxVisitors} against a busiest day of ${peakOf(window.id)}: counted across the week, not per day`,
      ).toBeLessThanOrEqual(peakOf(window.id) + 2);
    }
    // The picker only offers the branch's next seven days, so a state has to exist inside that
    // horizon to be showable. A full day in the past is a full day nobody can see.
    const horizon = (branchId: string) => {
      const code = country.get(branchId);
      return new Set(
        code ? Array.from({ length: 7 }, (_, i) => zonedVisitSlot(code, new Date(Date.now() + (i + 1) * 86_400_000)).dateKey) : [],
      );
    };
    const branchesWithVisits = [...new Set(booked.map((row) => row.branchId as string))];
    expect(branchesWithVisits.length).toBeGreaterThan(0);
    const visibleDays = (branchId: string) => {
      const dates = horizon(branchId);
      return windows
        .filter((window) => window.branchId === branchId)
        .flatMap((window) => daysOf(window.id).filter(([date]) => dates.has(date)).map(([, count]) => ({ window, count })));
    };
    for (const branchId of branchesWithVisits) {
      // Every branch that has visits shows a full day the picker can render as unavailable.
      expect(
        visibleDays(branchId).some((slot) => slot.count === slot.window.maxVisitors),
        `branch ${branchId} has no day in the next seven days that is exactly full, so the picker full state cannot be shown there`,
      ).toBe(true);
    }
    // And the demo shows both ends of the picker: a branch with something left to book, and a branch
    // with nothing left, so the "every slot is full" notice is reachable and stays reachable.
    expect(
      branchesWithVisits.some((branchId) => visibleDays(branchId).some((slot) => slot.count < slot.window.maxVisitors)),
      'no branch has a day with a place left to book',
    ).toBe(true);
    const allFull = branchesWithVisits.filter(
      (branchId) => visibleDays(branchId).length > 0 && visibleDays(branchId).every((slot) => slot.count === slot.window.maxVisitors),
    );
    expect(allFull.length, 'no branch is full on every window in the next seven days, so the picker all-full notice cannot be shown').toBeGreaterThan(0);
    // Reachable, not merely present: the full branch still holds an invitation with no visit yet, so
    // the picker and its notice can actually be opened there.
    const openable = invitations.filter((row) => !row.visitAt && allFull.includes(row.branchId as string));
    expect(openable.length, 'the full branch has no invitation left to open, so the picker all-full notice is unreachable').toBeGreaterThan(0);
  }, 120000);
});

describe('seeded reply deadlines', () => {
  it('writes every reply deadline as the end of a day on the branch clock', async () => {
    // A deadline at midnight UTC reads as two in the morning in Cairo, which is the next day, so the
    // card would name a day the influencer no longer has.
    const branches = await ctx.db.select().from(schema.branches);
    const country = new Map(branches.map((row) => [row.id, row.countryCode]));
    const invitations = await ctx.db.select().from(schema.invitations);
    const dated = invitations.filter((row) => row.expiresAt && row.branchId);
    expect(dated.length).toBeGreaterThan(0);
    for (const row of dated) {
      const slot = zonedVisitSlot(country.get(row.branchId as string) ?? null, new Date(row.expiresAt as Date));
      expect(slot.hhmm, `invitation ${row.id} expires at ${slot.hhmm} on the branch clock, not the end of its day`).toBe('23:59');
    }
  }, 120000);
});

describe('seeded influencer identity', () => {
  it('gives every influencer a first name that matches their gender', async () => {
    // The demo account is the first influencer, and a profile whose name and gender disagree is the
    // first thing a client reads on that screen.
    const rows = await ctx.db.select().from(schema.influencers);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const first = (row.displayName ?? '').trim().split(' ')[0];
      const list = row.gender === 'FEMALE' ? FIRST_NAMES_FEMALE : FIRST_NAMES_MALE;
      expect(list, `${row.displayName} is ${row.gender} but "${first}" is not in that list`).toContain(first);
    }
  }, 120000);

  it('keeps the two-people-one-name case and makes the pair readable instead of removing it', async () => {
    // A real influencer list holds two people with the same name, and a demo that hides that reads as
    // cleaner than the thing it is demonstrating. The pair has to stay and has to be tellable apart:
    // the second person of a name carries a middle name, so no row is ambiguous and no name repeats.
    const rows = await ctx.db.select({ displayName: schema.influencers.displayName }).from(schema.influencers);
    const names = rows.map((row) => row.displayName.trim());
    expect(new Set(names).size, 'two influencers read the same on screen, so one row looks like a duplicate').toBe(names.length);

    const pairKey = (name: string) => {
      const parts = name.split(' ');
      return `${parts[0]} ${parts[parts.length - 1]}`;
    };
    const shared = [...names.reduce((acc, name) => acc.set(pairKey(name), (acc.get(pairKey(name)) ?? 0) + 1), new Map<string, number>())].filter(
      ([, count]) => count > 1,
    );
    expect(shared.length, 'the seed shows no two people with the same name, so the demo list is cleaner than a real one').toBeGreaterThan(0);
    for (const [key] of shared) {
      const same = names.filter((name) => pairKey(name) === key);
      const lengths = new Set(same.map((name) => name.split(' ').length));
      expect(lengths.size, `${same.join(' / ')} share a first and last name with nothing to tell them apart`).toBeGreaterThan(1);
    }
  }, 120000);
});

describe('seeded workspace states', () => {
  it('gives the demo login a coverage the brand sent back, and no closed campaign a visit still ahead', async () => {
    // The workspace's step 2 carries a "مطلوب تعديل 1" chip. A state the seed never writes is a
    // screen nobody can demo, so the demo login has to reach it without a reviewer acting first.
    const [demoUser] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'influencer1@example.com'));
    expect(demoUser).toBeDefined();
    const [demoInfluencer] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.userId, demoUser.id));
    expect(demoInfluencer).toBeDefined();
    const rows = await ctx.db
      .select({ invitation: schema.invitations, coverage: schema.coverages })
      .from(schema.invitations)
      .leftJoin(schema.coverages, eq(schema.coverages.invitationId, schema.invitations.id))
      .where(eq(schema.invitations.influencerId, demoInfluencer.id));
    const revision = rows.find((row) => row.coverage?.status === 'REVISION_REQUESTED');
    expect(revision, 'the demo login has no coverage in revision, so the workspace revision chip cannot be shown').toBeDefined();
    expect(revision!.invitation.executionStatus).toBe('CONTENT_SUBMITTED');
    expect(revision!.coverage!.feedback?.trim(), 'a revision with no feedback tells the influencer nothing to fix').toBeTruthy();

    // The QR screen is the design's post-booking screen, so the demo login has to hold a visit that
    // is still ahead: without one that screen has nothing to show and the demo loses it silently.
    const upcoming = rows.filter((row) => row.invitation.visitAt && new Date(row.invitation.visitAt as Date).getTime() > Date.now());
    expect(upcoming.length, 'the demo login holds no visit still ahead, so the QR screen cannot be opened').toBeGreaterThan(0);
    expect(upcoming.some((row) => row.invitation.executionStatus === 'BOOKED')).toBe(true);

    // A campaign marked completed cannot hold a visit that is still ahead: that is a state the
    // product never produces, and the app shows the closed campaign beside the upcoming visit.
    const campaigns = await ctx.db.select().from(schema.campaigns);
    const closed = campaigns.filter((row) => row.status === 'COMPLETED');
    expect(closed.length).toBeGreaterThan(0);
    const now = Date.now();
    for (const campaign of closed) {
      const invites = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaign.id));
      for (const invite of invites) {
        if (!invite.visitAt) continue;
        expect(
          new Date(invite.visitAt as Date).getTime(),
          `campaign ${campaign.name} is completed but holds a visit on ${new Date(invite.visitAt as Date).toISOString()}`,
        ).toBeLessThan(now);
      }
    }
  }, 120000);

  it('reaches the card states that only exist after a submission', async () => {
    const campaigns = await ctx.db.select().from(schema.campaigns);
    const pending = campaigns.find((row) => row.status === 'AWAITING_APPROVAL');
    expect(pending, 'no campaign sits in AWAITING_APPROVAL, so that card state has never been rendered').toBeDefined();
    // Two drafts exist on purpose: the older one has run its course through the demo states, and the
    // one added here is the design's draft card, a list of invitations with nothing accepted yet.
    const draft = campaigns.find((row) => row.name.startsWith('حملة الربيع'));
    expect(draft, 'the draft card campaign is missing from the seed').toBeDefined();

    for (const campaign of [pending!, draft!]) {
      const invites = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaign.id));
      expect(invites.length, `campaign ${campaign.name} carries no invitations, so its card shows an empty list`).toBeGreaterThan(0);
      expect(
        invites.every((row) => row.status === 'PENDING' && !row.visitAt),
        `campaign ${campaign.name} carries an accepted or booked invitation, so it is not the card state it exists for`,
      ).toBe(true);
    }
  }, 120000);
});

describe('the seed password', () => {
  it('takes the password from the environment and refuses one that is too short', () => {
    expect(seedPassword({} as NodeJS.ProcessEnv)).toBeNull();
    expect(seedPassword({ SEED_DEMO_PASSWORD: '   ' } as NodeJS.ProcessEnv)).toBeNull();
    expect(seedPassword({ SEED_DEMO_PASSWORD: 'short' } as NodeJS.ProcessEnv)).toBeNull();
    expect(seedPassword({ SEED_DEMO_PASSWORD: 'long-enough-1' } as NodeJS.ProcessEnv)).toBe('long-enough-1');
  });

  it('refuses to seed without one, before it writes or resets anything', async () => {
    const beforeCountries = await ctx.db.select({ code: schema.countries.code }).from(schema.countries);
    const beforeUsers = await ctx.db.select({ id: schema.users.id }).from(schema.users);
    const saved = process.env.SEED_DEMO_PASSWORD;
    delete process.env.SEED_DEMO_PASSWORD;
    try {
      await expect(seedDemo(ctx.db)).rejects.toThrow(/SEED_DEMO_PASSWORD/);
      // Nothing written and nothing reset: row counts are unchanged.
      const countries = await ctx.db.select({ code: schema.countries.code }).from(schema.countries);
      expect(countries).toHaveLength(beforeCountries.length);
      const users = await ctx.db.select({ id: schema.users.id }).from(schema.users);
      expect(users).toHaveLength(beforeUsers.length);
    } finally {
      process.env.SEED_DEMO_PASSWORD = saved;
    }
  });
});
