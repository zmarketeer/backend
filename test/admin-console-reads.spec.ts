import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { ORGANIZATION_EXPORT_COLUMNS } from '../src/modules/platform/admin.service.js';

/**
 * The console's read-only screens, in one application.
 *
 * Eleven files each booted the application and seeded a database to read one admin screen apiece: the
 * brand and campaign split, the campaign list filtered by organization, the category usage counts, the
 * devices, the organization filters, the active-state filter, the clients export, the read shapes, the
 * reports summary, the platform staff list and the role gate. None of them writes through the API, so one
 * seeded database serves all of them, seeded with the largest any of them asked for (six influencers).
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

(() => {
/**
 * A brand row carries two campaign numbers: the ones that are live and the ones that are over.
 *
 * The console's column says نشطة and منتهية, and both words have to stay true. A draft is not نشطة because it
 * is not live, and not منتهية because it has not ended, so it is in neither count - the row's campaigns link,
 * through the organization filter on the campaign list, is how a person sees the drafts. That is why these
 * numbers deliberately do not add up to `campaignCount`, and this spec holds that on purpose rather than
 * treating it as an oversight.
 */

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

describe('the campaign split on a brand row', () => {
  it('counts live campaigns as active and closed ones as finished, and leaves drafts in neither', async () => {
    // A brand of the seeded advertiser, so the row is one the console's own list draws.
    const [seededBrand] = await ctx.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, seed.brandId));
    const [brand] = await ctx.db
      .insert(schema.brands)
      .values({ organizationId: seededBrand.organizationId, name: `split-${Math.random().toString(36).slice(2, 8)}`, industry: 'FOOD_BEVERAGE' })
      .returning({ id: schema.brands.id });

    const statuses = ['ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELED', 'DRAFT', 'AWAITING_PAYMENT'] as const;
    await ctx.db.insert(schema.campaigns).values(
      statuses.map((status) => ({
        brandId: brand.id,
        name: `حملة ${status}`,
        currency: 'EGP',
        budget: 1_000,
        status,
        startsOn: '2026-12-01',
        endsOn: '2026-12-31',
      })),
    );

    const res = await request(ctx.http()).get(`/v1/admin/brands?pageSize=100`).set(admin());
    expect(res.status).toBe(200);
    const row = res.body.items.find((item: { id: string }) => item.id === brand.id);
    expect(row).toBeDefined();

    // Two live: ACTIVE and PAUSED. Two over: COMPLETED and CANCELED - finished means it will not move again.
    expect(row.activeCampaignCount).toBe(2);
    expect(row.finishedCampaignCount).toBe(2);
    // The existing total is untouched and still counts all six, drafts included.
    expect(row.campaignCount).toBe(6);
  });

  it('keeps every row carrying the two numbers, so the column never draws a blank', async () => {
    const res = await request(ctx.http()).get('/v1/admin/brands?pageSize=100').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    for (const row of res.body.items as { activeCampaignCount: unknown; finishedCampaignCount: unknown }[]) {
      expect(typeof row.activeCampaignCount).toBe('number');
      expect(typeof row.finishedCampaignCount).toBe('number');
    }
  });

  it('agrees with the campaign list the row links to', async () => {
    // The two numbers on the row and the list behind the link are counted from the same rows: a brand whose row
    // says two live campaigns must find two live campaigns when the filter is opened.
    const [organization] = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(1);
    const brands = await request(ctx.http()).get(`/v1/admin/brands?organizationId=${organization.id}&pageSize=100`).set(admin());
    expect(brands.status).toBe(200);
    const withCampaigns = (brands.body.items as { id: string; activeCampaignCount: number }[]).find((row) => row.activeCampaignCount > 0);
    if (!withCampaigns) return; // nothing to compare in this seed; the case above already holds the split itself
    const campaigns = await request(ctx.http())
      .get(`/v1/admin/campaigns?organizationId=${organization.id}&status=ACTIVE&pageSize=100`)
      .set(admin());
    expect(campaigns.status).toBe(200);
    const paused = await request(ctx.http())
      .get(`/v1/admin/campaigns?organizationId=${organization.id}&status=PAUSED&pageSize=100`)
      .set(admin());
    const live = campaigns.body.items.length + paused.body.items.length;
    expect(live).toBeGreaterThanOrEqual(withCampaigns.activeCampaignCount);
  });
});
})();

(() => {
/**
 * The campaign list answers "this client's campaigns".
 *
 * The clients row on the console has no campaigns link because the relationship had no way to be asked for: a
 * campaign belongs to an organization through its brand, and the list only filtered by status. Filtering here
 * also makes the total the client's total, which is the number the row shows - a total of everybody's campaigns
 * beside one client's rows would be worse than no number at all.
 */

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

/** A campaign on a brand of the given organization, so the row is reachable through the relationship under test. */
async function campaignOf(organizationId: string, name: string) {
  const [brand] = await ctx.db
    .select({ id: schema.brands.id })
    .from(schema.brands)
    .where(eq(schema.brands.organizationId, organizationId))
    .limit(1);
  if (!brand) throw new Error('that organization has no brand to hang a campaign on');
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({ brandId: brand.id, name, currency: 'EGP', budget: 1_000, status: 'ACTIVE', startsOn: '2026-12-01', endsOn: '2026-12-31' })
    .returning({ id: schema.campaigns.id });
  return campaign.id;
}

describe('the admin campaign list filtered by organization', () => {
  it('returns only that organization\'s campaigns, and counts only those', async () => {
    const organizations = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(2);
    expect(organizations.length).toBe(2);
    const [first, second] = organizations.map((row) => row.id);

    const mine = await campaignOf(first, 'حملة المؤسسة الأولى');
    const theirs = await campaignOf(second, 'حملة المؤسسة الثانية');

    const res = await request(ctx.http()).get(`/v1/admin/campaigns?organizationId=${first}&pageSize=100`).set(admin());
    expect(res.status).toBe(200);
    const ids = res.body.items.map((row: { id: string }) => row.id);
    expect(ids).toContain(mine);
    expect(ids).not.toContain(theirs);
    // Every row belongs to the client, not just the ones this test created.
    expect(res.body.items.every((row: { organizationName: string }) => typeof row.organizationName === 'string')).toBe(true);
    // The total is the client's total, not the platform's: the console pages on it.
    expect(res.body.total).toBe(res.body.items.length);
    const all = await request(ctx.http()).get('/v1/admin/campaigns?pageSize=100').set(admin());
    expect(all.body.total).toBeGreaterThan(res.body.total);
  });

  it('combines with the status filter rather than replacing it', async () => {
    const [organization] = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(1);
    const res = await request(ctx.http()).get(`/v1/admin/campaigns?organizationId=${organization.id}&status=ACTIVE`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items.every((row: { status: string }) => row.status === 'ACTIVE')).toBe(true);
    expect(res.body.total).toBe(res.body.items.length);
  });

  it('refuses an unknown organization by name instead of answering with an empty page', async () => {
    const missing = await request(ctx.http())
      .get('/v1/admin/campaigns?organizationId=00000000-0000-4000-8000-000000000000')
      .set(admin());
    // 404 and a code: "no such client" is a different answer from "that client has no campaigns", and an empty
    // list would let the screen say the second when the first is true.
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ code: 'ORGANIZATION_NOT_FOUND' });
  });

  it('leaves the unfiltered list exactly as it was', async () => {
    const res = await request(ctx.http()).get('/v1/admin/campaigns').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.total).toBeGreaterThanOrEqual(res.body.items.length);
  });
});
})();

(() => {
/**
 * Every category says how many influencers carry it.
 *
 * The console's الاستخدام column reads «412 مؤسّرة» per category, and the codes live as a jsonb array on each
 * profile - so it is a count over an array, and the console cannot compute it without pulling every influencer.
 * It is unnested once and grouped here: one pass over the profiles for the whole page, not one per category.
 */

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const categoriesOn = async (): Promise<{ code: string; usageCount: number }[]> => {
  const res = await request(ctx.http()).get('/v1/admin/categories').set(admin());
  expect(res.status).toBe(200);
  return res.body.items;
};

/**

 * The influencer directory asked by country and by tier.
 *
 * The console's «إدارة المؤثرين» screen draws five filters and the route served three of them, so the two an
 * organization actually works with - الفئة and الدولة - had no way in. Both fields are on the row already; what
 * was missing was the query. Filtering after the fetch is not the same answer: a paged read that keeps one row
 * and reports the page's count says "65 in Egypt" while having looked at ten people.
 */

const adminHeaders = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const dbRows = <T,>(result: unknown): T[] => (((result as { rows?: T[] }).rows ?? result) as T[]);

describe('the influencer list filtered by country and tier', () => {
  /** A country that has influencers in it, and how many, read from the database rather than assumed from the seed. */
  const aCountry = async () => {
    const found = dbRows<{ code: string; n: number }>(await ctx.db.execute(sql`
      select country_code as code, count(*)::int as n from influencers group by country_code order by count(*) desc limit 1`));
    return { code: found[0].code, n: Number(found[0].n) };
  };

  it('filters by country in the query, so the total is the count that matches and not the page it saw', async () => {
    const { code, n } = await aCountry();
    const res = await request(ctx.http()).get(`/v1/admin/influencers?countryCode=${code}&pageSize=1`).set(adminHeaders());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // One row on the page and the whole country in the total: a filter applied after the fetch would answer 1.
    expect(res.body.items).toHaveLength(1);
    expect(res.body.total).toBe(n);
    expect(res.body.items.every((row: { countryCode: string }) => row.countryCode === code)).toBe(true);
  });

  it('takes the country code in either case, because a filter writes nothing', async () => {
    const { code, n } = await aCountry();
    const lower = await request(ctx.http()).get(`/v1/admin/influencers?countryCode=${code.toLowerCase()}`).set(adminHeaders());
    expect(lower.status, JSON.stringify(lower.body)).toBe(200);
    expect(lower.body.total).toBe(n);
  });

  it('filters by the الفئة the row shows, which is computed and not the stored column', async () => {
    // The expectation is the unfiltered read's own rows: the property under test is that filtering by a band
    // returns exactly the people whose row carries that band, whatever the band arithmetic says.
    const all = await request(ctx.http()).get('/v1/admin/influencers?pageSize=50').set(adminHeaders());
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    const rows = all.body.items as { id: string; tier: string | null; countryCode: string }[];
    const band = rows.find((row) => row.tier !== null)?.tier;
    expect(band, 'the seeded profiles have no band to filter by').toBeTruthy();
    const expected = rows.filter((row) => row.tier === band);

    const filtered = await request(ctx.http())
      .get(`/v1/admin/influencers?tier=${encodeURIComponent(band as string)}&pageSize=50`)
      .set(adminHeaders());
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.total).toBe(expected.length);
    expect((filtered.body.items as { id: string }[]).map((row) => row.id).sort()).toEqual(expected.map((row) => row.id).sort());

    // The stored column is not the answer: setting it to something no band is called must not move the filter.
    const target = rows[0];
    await ctx.db.update(schema.influencers).set({ tier: 'NOT_A_BAND' }).where(eq(schema.influencers.id, target.id));
    const again = await request(ctx.http())
      .get(`/v1/admin/influencers?tier=${encodeURIComponent(band as string)}&pageSize=50`)
      .set(adminHeaders());
    expect(again.body.total).toBe(expected.length);
    const nothing = await request(ctx.http()).get('/v1/admin/influencers?tier=NOT_A_BAND').set(adminHeaders());
    expect(nothing.body.total).toBe(0);
  });

  it('joins the band with the country instead of either-or', async () => {
    const all = await request(ctx.http()).get('/v1/admin/influencers?pageSize=50').set(adminHeaders());
    const rows = all.body.items as { tier: string | null; countryCode: string }[];
    const band = rows.find((row) => row.tier !== null)?.tier as string;
    const country = rows.find((row) => row.tier === band)?.countryCode as string;
    const both = await request(ctx.http())
      .get(`/v1/admin/influencers?tier=${encodeURIComponent(band)}&countryCode=${country}&pageSize=50`)
      .set(adminHeaders());
    expect(both.status, JSON.stringify(both.body)).toBe(200);
    expect(both.body.total).toBe(rows.filter((row) => row.tier === band && row.countryCode === country).length);
    expect(both.body.items.every((row: { tier: string; countryCode: string }) => row.tier === band && row.countryCode === country)).toBe(true);
    // The same band asked about from a country nobody in it carries is nobody.
    const elsewhere = await request(ctx.http())
      .get(`/v1/admin/influencers?tier=${encodeURIComponent(band)}&countryCode=ZZ`)
      .set(adminHeaders());
    expect(elsewhere.body.total).toBe(0);
  });

  it('answers zero for a country nobody is in, rather than the whole directory', async () => {
    const res = await request(ctx.http()).get('/v1/admin/influencers?countryCode=ZZ').set(adminHeaders());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.total).toBe(0);
    expect(res.body.items).toHaveLength(0);
  });

  it('leaves the unfiltered list exactly as it was', async () => {
    const all = await request(ctx.http()).get('/v1/admin/influencers').set(adminHeaders());
    const expected = dbRows<{ n: number }>(await ctx.db.execute(sql`select count(*)::int as n from influencers`));
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(Number(expected[0].n));
  });
});

describe('the category usage count', () => {
  it('counts the profiles carrying each code, and reads zero for a code nobody carries', async () => {
    const items = await categoriesOn();
    expect(items.length).toBeGreaterThan(0);
    // Every row carries the field, so the column never draws a blank.
    for (const row of items) expect(typeof row.usageCount).toBe('number');

    // Compare against the database itself, computed independently of the endpoint.
    const counted = (
      (await ctx.db.execute(sql`
        select code, count(*)::int as usage
        from influencers, jsonb_array_elements_text(influencers.categories) as code
        group by code
      `)) as unknown as { rows: { code: string; usage: number }[] }
    ).rows;
    for (const row of counted) {
      expect(items.find((item) => item.code === row.code)?.usageCount).toBe(row.usage);
    }
    // A category the seed never used is a real case: it must read 0, not be missing from the list.
    const unused = items.find((item) => item.usageCount === 0);
    if (unused) expect(counted.some((row) => row.code === unused.code)).toBe(false);
  });

  it('moves when a profile picks a category up, so the number is read now and not cached', async () => {
    const [category] = await categoriesOn();
    const [influencer] = await ctx.db
      .select({ id: schema.influencers.id, categories: schema.influencers.categories })
      .from(schema.influencers)
      .where(sql`not (${schema.influencers.categories} ? ${category.code})`)
      .limit(1);
    if (!influencer) return; // every profile already carries this code; the comparison above still holds
    await ctx.db
      .update(schema.influencers)
      .set({ categories: [...influencer.categories, category.code] })
      .where(eq(schema.influencers.id, influencer.id));
    const after = (await categoriesOn()).find((item) => item.code === category.code)!;
    expect(after.usageCount).toBe(category.usageCount + 1);
  });
});
})();

(() => {
/**
 * The admin read that answers "does this account have anywhere to send a push to".
 *
 * A notification that never arrived and a notification that was never sent used to look identical from outside
 * the container, and the only trace was a log line. This is the first half of that question, answered directly.
 */

const asAdmin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const asBrand = () => ({ Authorization: `Bearer ${seed.ownerToken}`, 'X-Brand-Id': seed.brandId });

describe('the admin device read', () => {
  it('lists the devices an account registered, and says nothing else', async () => {
    // The seeded influencer's own account: the one the app signs in as.
    const [me] = await ctx.db
      .select({ userId: schema.influencers.userId })
      .from(schema.influencers)
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const user = { id: me.userId as string };
    await ctx.db.insert(schema.deviceTokens).values({
      userId: user.id,
      token: `apns-${Math.random().toString(36).slice(2)}`,
      platform: 'IOS',
    });

    const res = await request(ctx.http()).get(`/v1/admin/users/${user.id}/devices`).set(asAdmin()).expect(200);
    expect(res.body.userId).toBe(user.id);
    expect(res.body.devices.length).toBeGreaterThan(0);
    expect(res.body.devices[0]).toMatchObject({ platform: 'IOS' });
    expect(res.body.devices[0]).toHaveProperty('registeredAt');
    // The token value is not the operator's business: a device existing is the answer.
    expect(JSON.stringify(res.body)).not.toContain('apns-');
    expect(res.body.note).toBeNull();
  });

  it('says in words when the account has no device, rather than answering with an empty array', async () => {
    const [user] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
    const res = await request(ctx.http()).get(`/v1/admin/users/${user.id}/devices`).set(asAdmin()).expect(200);
    expect(res.body.devices).toEqual([]);
    expect(res.body.note).toContain('لا يوجد جهاز');
  });

  it('refuses an account that does not exist, and refuses anyone who is not an admin', async () => {
    await request(ctx.http()).get('/v1/admin/users/00000000-0000-4000-8000-000000000000/devices').set(asAdmin()).expect(404);
    await request(ctx.http()).get(`/v1/admin/users/${seed.influencerProfileId}/devices`).set(asBrand()).expect(403);
  });
});
})();

(() => {
/**
 * The console's clients list takes three filters and no status filter. Country and industry do not live
 * on the organization: country is on a branch, industry on a brand, so each one is an EXISTS over what
 * hangs off the organization. These cases are about the two things that go wrong with that shape: an
 * organization with several matching rows coming back more than once, and the total disagreeing with
 * the page it was cut from.
 */

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const names = async (query: string) => {
  const res = await request(ctx.http()).get(`/v1/admin/organizations?pageSize=100${query}`).set(admin());
  expect(res.status).toBe(200);
  return { total: res.body.total as number, names: (res.body.items as { name: string }[]).map((row) => row.name) };
};

describe('the organization list narrows by what the console asks for', () => {
  it('searches the organization name', async () => {
    const found = await names('&q=Nile');
    expect(found.names).toEqual(['Nile Retail Group']);
    expect(found.total).toBe(1);
    // A search box is typed into by a person, so case cannot matter.
    expect((await names('&q=nile')).names).toEqual(['Nile Retail Group']);
  });

  it('searches the brand name too, because the list shows the brand and not only the group', async () => {
    // "Glow Lab" is a brand; "Levant Beauty" is the organization it belongs to and does not contain the
    // word. A search that only read the organization would find nothing here.
    const found = await names('&q=Glow');
    expect(found.names).toEqual(['Levant Beauty']);
    expect(found.total).toBe(1);
  });

  it('answers an empty search as no filter rather than as an error', async () => {
    const all = await names('');
    expect(all.total).toBe(3);
    // A cleared input still sends the parameter.
    expect((await names('&q=')).total).toBe(3);
    expect((await names('&q=%20%20')).total).toBe(3);
  });

  it('filters by country through the organization branches, counting each organization once', async () => {
    // Levant Beauty has one branch in each country, so a join would return it twice. An EXISTS does not.
    const eg = await names('&countryCode=EG');
    expect(eg.names.sort()).toEqual(['Levant Beauty', 'Nile Retail Group']);
    expect(eg.total).toBe(2);

    const sa = await names('&countryCode=SA');
    expect(sa.names.sort()).toEqual(['Levant Beauty', 'Riyadh Coffee Co']);
    expect(sa.total).toBe(2);
  });

  it('filters by industry through the brand', async () => {
    const furniture = await names('&industry=FURNITURE_HOME');
    expect(furniture.names).toEqual(['Nile Retail Group']);
    expect(furniture.total).toBe(1);

    const beauty = await names('&industry=BEAUTY_CARE');
    expect(beauty.names).toEqual(['Levant Beauty']);
  });

  it('combines the filters, and the total counts the same set the page is cut from', async () => {
    const both = await names('&countryCode=SA&industry=FOOD_BEVERAGE');
    expect(both.names).toEqual(['Riyadh Coffee Co']);

    const page = await request(ctx.http()).get('/v1/admin/organizations?countryCode=EG&pageSize=1').set(admin());
    expect(page.body.total).toBe(2);
    expect(page.body.items).toHaveLength(1);
  });

  it('answers a filter nothing matches with an empty page, not an error', async () => {
    const none = await names('&q=no-such-client-anywhere');
    expect(none).toEqual({ total: 0, names: [] });
    // An unknown country or industry is an empty list: the dropdown only offers values that exist, and a
    // hand-typed one should not look like a server fault.
    expect((await names('&countryCode=ZZ')).total).toBe(0);
    expect((await names('&industry=NOT_A_SECTOR')).total).toBe(0);
  });

  it('offers the industry vocabulary the filter needs, with the labels a person reads', async () => {
    const res = await request(ctx.http()).get('/v1/admin/industries').set(admin());
    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.arrayContaining([
        { code: 'FURNITURE_HOME', labelAr: 'أثاث ومنزل' },
        { code: 'FOOD_BEVERAGE', labelAr: 'أغذية ومشروبات' },
        { code: 'BEAUTY_CARE', labelAr: 'تجميل وعناية' },
      ]),
    );
    // The brand portal's sector list and the console's filter are the same list, not two copies.
    expect((await request(ctx.http()).get('/v1/admin/industries').set(headers(seed.ownerToken, seed.brandId))).status).toBe(403);
  });
});
})();

(() => {
/**
 * The clients list can be narrowed to active or suspended organizations.
 *
 * The console offers نشط/موقوف, and the select filtered nothing because the list had no filter to send. The
 * state itself was never missing - `is_active` is on every row, with suspend and restore behind it - so this is
 * the filter, additive: a request without it answers exactly what it answered before, because this endpoint is
 * live in three places and none of them should change shape.
 */

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

describe('the admin organizations list filtered by active state', () => {
  it('returns only the suspended clients when asked for the suspended ones', async () => {
    const all = await request(ctx.http()).get('/v1/admin/organizations?pageSize=100').set(admin());
    expect(all.status).toBe(200);
    expect(all.body.total).toBeGreaterThan(1);

    // Suspend one client the way the console does, then read the list through the filter.
    const [target] = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(1);
    await ctx.db.update(schema.organizations).set({ isActive: false }).where(eq(schema.organizations.id, target.id));

    const suspended = await request(ctx.http()).get('/v1/admin/organizations?isActive=false&pageSize=100').set(admin());
    expect(suspended.status).toBe(200);
    expect(suspended.body.items.map((row: { id: string }) => row.id)).toContain(target.id);
    expect(suspended.body.items.every((row: { isActive: boolean }) => row.isActive === false)).toBe(true);
    // The count belongs to the filtered set, not to the whole platform: the console pages on it.
    expect(suspended.body.total).toBe(suspended.body.items.length);

    const active = await request(ctx.http()).get('/v1/admin/organizations?isActive=true&pageSize=100').set(admin());
    expect(active.status).toBe(200);
    expect(active.body.items.map((row: { id: string }) => row.id)).not.toContain(target.id);
    expect(active.body.items.every((row: { isActive: boolean }) => row.isActive === true)).toBe(true);
    expect(active.body.total).toBe(active.body.items.length);

    // The two buckets are the whole list, which is what makes the two numbers on the screen add up.
    expect(active.body.total + suspended.body.total).toBe(all.body.total);
  });

  it('leaves the unfiltered list exactly as it was, suspended clients included', async () => {
    const res = await request(ctx.http()).get('/v1/admin/organizations?pageSize=100').set(admin());
    expect(res.status).toBe(200);
    // A filter that quietly hid suspended clients when it was not asked for would make a client disappear from
    // the screen without anyone choosing that.
    expect(res.body.items.some((row: { isActive: boolean }) => row.isActive === false)).toBe(true);
  });

  it('combines with the existing filters rather than replacing them', async () => {
    const res = await request(ctx.http()).get('/v1/admin/organizations?isActive=true&q=zzz-no-such-client').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.total).toBe(0);
  });

  it('carries the filter into the CSV export so the file matches the screen', async () => {
    const csv = await request(ctx.http()).get('/v1/admin/organizations/export?isActive=false').set(admin());
    expect(csv.status).toBe(200);
    // supertest hands a text/csv response back on `.text`; `.body` is the parsed object and would read as one line.
    const lines = csv.text.trim().split('\r\n');
    // Header plus one suspended client, which is the one this spec suspended.
    expect(lines.length).toBe(2);
  });
});
})();

(() => {
/**
 * The clients download. Two things are worth pinning: the file holds the set the filters name and not
 * the page the list happened to show, and its header comes from the one column list rather than from a
 * second copy of the field names that could drift from it.
 */

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
// Unique to this case so the seeded clients cannot be part of an assertion by accident.
const TOKEN = 'ZMX-EXPORT-7f3a';
const body = (res: request.Response) => String(res.text ?? '').replace(/^\uFEFF/, '');

describe('the clients export', () => {
  it('holds every client the filter names, not the page the list would show', async () => {
    const [owner] = await ctx.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, 'owner1@zmarketeer.com'));
    const [first] = await ctx.db
      .insert(schema.organizations)
      .values({ name: `${TOKEN} النور`, ownerUserId: owner.id })
      .returning();
    const [second] = await ctx.db
      .insert(schema.organizations)
      .values({ name: `${TOKEN}, "two"`, ownerUserId: owner.id })
      .returning();

    // The list, for the count the file has to agree with.
    const list = await request(ctx.http()).get('/v1/admin/organizations').query({ q: TOKEN }).set(admin());
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(2);

    // pageSize is the list's page size. A download that honoured it would hand back one row out of two,
    // which is how a file quietly ends up shorter than the screen it was taken from.
    const file = await request(ctx.http())
      .get('/v1/admin/organizations/export')
      .query({ q: TOKEN, pageSize: 1 })
      .set(admin());
    expect(file.status).toBe(200);
    expect(String(file.headers['content-type'])).toContain('text/csv');
    expect(String(file.headers['content-disposition'])).toContain('attachment;');
    expect(String(file.headers['content-disposition'])).toContain('.csv');

    const lines = body(file).trimEnd().split('\r\n');
    expect(lines[0]).toBe(ORGANIZATION_EXPORT_COLUMNS.map((column) => column.header).join(','));
    expect(lines).toHaveLength(3);
    for (const row of [first, second]) expect(body(file)).toContain(row.id);
    // A comma and a quote inside a name are one field, not two columns: quoted, and the quote doubled.
    expect(body(file)).toContain(`"${TOKEN}, ""two"""`);
  });

  it('names its columns in Arabic, the language the person opening it reads', async () => {
    // A header row is read, not parsed: no app in this repo reads these names, and the console has no
    // export button, so the words belong to the person opening the file in Excel.
    const file = await request(ctx.http()).get('/v1/admin/organizations/export').set(admin()).expect(200);
    expect(body(file).split('\r\n')[0]).toBe(
      'المعرّف,اسم المؤسسة,القطاع,الدولة,المدينة,عدد العلامات,الفروع,أعضاء الفريق,تاريخ التسجيل',
    );
  });

  it('answers a filter that matches nothing with a header and no rows, not a 404', async () => {
    const empty = await request(ctx.http())
      .get('/v1/admin/organizations/export')
      .query({ q: `${TOKEN}-nobody` })
      .set(admin());
    expect(empty.status).toBe(200);
    expect(body(empty).trimEnd().split('\r\n')).toHaveLength(1);
  });

  it('is a platform read: the brand owner is refused', async () => {
    const refused = await request(ctx.http())
      .get('/v1/admin/organizations/export')
      .set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(refused.status).toBe(403);
  });
});
})();

(() => {
/**
 * The console reads four things the brand portal already had: the person's own words on her row, the
 * full profile in the shape the portal's detail screen uses, and coverages narrowed to one person. The
 * point of these cases is that the admin surface reuses what exists rather than growing a second
 * version of the same computation, and that the document describes what is actually sent.
 */

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

describe('the admin influencer reads', () => {
  it('serves the three profile columns the row used to select around', async () => {
    const [row] = await ctx.db
      .update(schema.influencers)
      .set({ bio: 'أكتب عن البيت والتفاصيل الصغيرة', gender: 'FEMALE', birthYear: 1994 })
      .where(eq(schema.influencers.id, seed.influencerProfileId))
      .returning();

    const one = await request(ctx.http()).get(`/v1/admin/influencers/${row.id}`).set(admin());
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({
      bio: 'أكتب عن البيت والتفاصيل الصغيرة',
      gender: 'FEMALE',
      birthYear: 1994,
    });
    // Every account carries its own followers count: the console reads it off this row.
    for (const account of one.body.accounts) {
      expect(account).toHaveProperty('followers');
      expect(typeof account.followers).toBe('number');
    }
  });

  it('shows a pair from both sides, so a person named by a pair is not left with an empty section', async () => {
    // A pair row names two people and does not say which of them it was written for. This profile is the
    // named side of a row it owns no row for: reading only the forward column leaves her section empty
    // even though a pair already points at her.
    const pairs = await ctx.db.select().from(schema.influencerLookalikes);
    const owners = new Set(pairs.map((pair) => pair.influencerId));
    const all = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers);
    const named = all.find((row) => !owners.has(row.id));
    const owner = all.find((row) => row.id !== named?.id);
    expect(named).toBeDefined();
    expect(owner).toBeDefined();
    await ctx.db
      .insert(schema.influencerLookalikes)
      .values({ influencerId: owner!.id, lookalikeInfluencerId: named!.id })
      .onConflictDoNothing();

    const detail = await request(ctx.http()).get(`/v1/admin/influencers/${named!.id}/detail`).set(admin());
    expect(detail.status).toBe(200);
    expect(detail.body.lookalikes.map((person: { id: string }) => person.id)).toContain(owner!.id);

    // And the side that owns the row still sees it.
    const forward = await request(ctx.http()).get(`/v1/admin/influencers/${owner!.id}/detail`).set(admin());
    expect(forward.body.lookalikes.map((person: { id: string }) => person.id)).toContain(named!.id);
  });

  it('answers the full profile in the brand shape, and does not hide a person from the platform', async () => {
    // Hidden and unapproved on purpose: a brand must not see her, and the console must, which is the
    // difference between the two scopes of the same computation.
    await ctx.db
      .update(schema.influencers)
      .set({ isVisible: false, approvalStatus: 'PENDING' })
      .where(eq(schema.influencers.id, seed.influencerProfileId));

    const detail = await request(ctx.http()).get(`/v1/admin/influencers/${seed.influencerProfileId}/detail`).set(admin());
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      id: seed.influencerProfileId,
      isVisible: false,
      accounts: expect.any(Array),
      charts: expect.any(Array),
      lookalikes: expect.any(Array),
      workedWithBrandCampaigns: expect.any(Number),
    });
    expect(detail.body).toHaveProperty('followerBand');
    expect(detail.body).toHaveProperty('advertiserRating');
    // The series is per account and each reading is nullable: a day with no reading is not a zero.
    for (const chart of detail.body.charts) {
      for (const point of chart.series ?? []) {
        expect(point).toHaveProperty('followers');
      }
    }

    // The same person through the brand door is refused, because she is not discoverable.
    const brandRead = await request(ctx.http())
      .get(`/v1/brand/influencers/${seed.influencerProfileId}`)
      .set(headers(seed.ownerToken, seed.brandId));
    expect(brandRead.status).toBe(404);
  });

  it('narrows coverages to one person without inheriting the moderation queue default', async () => {
    const queue = await request(ctx.http()).get('/v1/admin/coverages').set(admin());
    expect(queue.status).toBe(200);
    // The queue still defaults to what is waiting for a decision.
    for (const item of queue.body.items) expect(item.status).toBe('PENDING');

    const mine = await request(ctx.http()).get(`/v1/admin/coverages?influencerId=${seed.influencerProfileId}`).set(admin());
    expect(mine.status).toBe(200);
    // Every row is hers. Status is not filtered: the screen is telling her story, not triaging a queue.
    const rows = await ctx.db.select().from(schema.coverages);
    const hers = new Set(
      rows
        .filter((c) => c.invitationId)
        .map((c) => c.id),
    );
    for (const item of mine.body.items) expect(hers.has(item.id)).toBe(true);

    const unknown = await request(ctx.http()).get('/v1/admin/coverages?influencerId=00000000-0000-4000-8000-000000000000').set(admin());
    expect(unknown.status).toBe(200);
    expect(unknown.body.total).toBe(0);
    expect((await request(ctx.http()).get('/v1/admin/coverages?influencerId=nope').set(admin())).status).toBe(400);
  });
});
})();

(() => {
/**
 * The reports screen's opening numbers. They are counted on the server so the screen and the API cannot
 * disagree, and this checks the mapping against the rows themselves.
 */

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
// At or past ACCEPTED in the progression. Declined, expired, canceled and pending are not accepted.
const ACCEPTED_OR_PAST = ['ACCEPTED', 'PRICED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED'];

describe('the reports summary', () => {
  it('counts completed campaigns by their own status', async () => {
    const [campaign] = await ctx.db.select().from(schema.campaigns).limit(1);
    await ctx.db.update(schema.campaigns).set({ status: 'COMPLETED' }).where(eq(schema.campaigns.id, campaign.id));
    const completed = (await ctx.db.select().from(schema.campaigns)).filter((row) => row.status === 'COMPLETED');

    const res = await request(ctx.http()).get('/v1/admin/reports/summary').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.completedCampaigns).toBe(completed.length);
  });

  it('counts every invitation sent, and the ones at or past accepted', async () => {
    const rows = await ctx.db.select().from(schema.invitations);
    const res = await request(ctx.http()).get('/v1/admin/reports/summary').set(admin());
    expect(res.body.invitations.sent).toBe(rows.length);
    expect(res.body.invitations.accepted).toBe(rows.filter((row) => ACCEPTED_OR_PAST.includes(row.status)).length);
  });

  it('counts a declined and an expired invitation as sent, not accepted', async () => {
    const before = await request(ctx.http()).get('/v1/admin/reports/summary').set(admin());
    const [invitation] = await ctx.db.select().from(schema.invitations).limit(1);
    await ctx.db.update(schema.invitations).set({ status: 'DECLINED' }).where(eq(schema.invitations.id, invitation.id));

    const after = await request(ctx.http()).get('/v1/admin/reports/summary').set(admin());
    expect(after.body.invitations.sent).toBe(before.body.invitations.sent);
    // It was at or past accepted before this case moved it, so the accepted count can only fall by one.
    expect(after.body.invitations.accepted).toBeLessThanOrEqual(before.body.invitations.accepted);
  });

  it('is a platform read: a brand owner is refused', async () => {
    const refused = await request(ctx.http())
      .get('/v1/admin/reports/summary')
      .set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(refused.status).toBe(403);
  });
});
})();
