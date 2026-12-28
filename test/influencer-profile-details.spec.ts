import request from 'supertest';
import { beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The ten fields her profile screen asks her for.
 *
 * They are personal facts only she knows, so she writes them and the console reads them; nothing here is
 * filled in by an operator. Each case is about what a person sees: the value she saved coming back, and the
 * sentence she reads when she types something that is not an answer.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const asHer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  // Every case starts from a profile with none of these answers, so a value left by the previous case can
  // never be mistaken for the one this case saved.
  await ctx.db
    .update(schema.influencers)
    .set({
      birthDate: null,
      address: null,
      maritalStatus: null,
      religion: null,
      childrenCount: null,
      nationalities: [],
      languages: [],
      profession: null,
      socialSinceYear: null,
      // The professional information has its own cases below; clearing it here keeps a value from one of them
      // from being read back as if this case had saved it.
      hasRate: false,
      minVoucherValue: null,
      collaborationTypes: [],
      hasLicense: false,
      licenseCategory: null,
    })
    .where(eq(schema.influencers.id, seed.influencerProfileId));
});

const patch = (body: Record<string, unknown>) => request(ctx.http()).patch('/v1/influencer/me').set(asHer()).send(body);
const me = () => request(ctx.http()).get('/v1/influencer/me').set(asHer());

describe('her profile details', () => {
  it('saves all ten answers and reads them back', async () => {
    const saved = await patch({
      birthDate: '1996-04-17',
      gender: 'FEMALE',
      address: '١٢ شارع التحرير، الدقي، الجيزة',
      maritalStatus: 'MARRIED',
      religion: 'مسلمة',
      childrenCount: 2,
      nationalities: ['EG', 'sa'],
      languages: ['العربية', 'English'],
      profession: 'صيدلانية',
      socialSinceYear: 2015,
    }).expect(200);

    expect(saved.body).toMatchObject({
      birthDate: '1996-04-17',
      address: '١٢ شارع التحرير، الدقي، الجيزة',
      maritalStatus: 'MARRIED',
      religion: 'مسلمة',
      childrenCount: 2,
      nationalities: ['EG', 'SA'],
      languages: ['العربية', 'English'],
      profession: 'صيدلانية',
      socialSinceYear: 2015,
    });

    const read = await me().expect(200);
    expect(read.body).toMatchObject({ birthDate: '1996-04-17', childrenCount: 2, profession: 'صيدلانية' });
  });

  it('keeps the birth year in step with the birth date, so she never answers two ages', async () => {
    const saved = await patch({ birthDate: '1996-04-17' }).expect(200);
    expect(saved.body.birthYear).toBe(1996);
  });

  it('treats an emptied field as unanswered rather than as an answer', async () => {
    await patch({ address: 'الجيزة', profession: 'صيدلانية' }).expect(200);
    const cleared = await patch({ address: '', profession: '   ' }).expect(200);
    expect(cleared.body.address).toBeNull();
    expect(cleared.body.profession).toBeNull();
  });

  it('lets her clear a chosen answer, which a fixed list could not do before', async () => {
    // She taps MARRIED, then sees it was the wrong row. There is no other way to take it back: an empty string is not
    // one of the five choices, so before this the value could be replaced but never unset.
    await patch({ maritalStatus: 'MARRIED', childrenCount: 2 }).expect(200);
    const cleared = await patch({ maritalStatus: null, childrenCount: null }).expect(200);
    expect(cleared.body.maritalStatus).toBeNull();
    expect(cleared.body.childrenCount).toBeNull();

    // And it stays cleared on the read, rather than falling back to a default.
    const read = await me().expect(200);
    expect(read.body.maritalStatus).toBeNull();
    expect(read.body.childrenCount).toBeNull();
  });

  it('keeps a zero child count as an answer, not as an unanswered field', async () => {
    // Zero is a fact she stated; null is the absence of one. Both have to survive the write, or the app cannot tell
    // a woman with no children from one who has not reached the question.
    const zero = await patch({ childrenCount: 0 }).expect(200);
    expect(zero.body.childrenCount).toBe(0);
    expect((await me().expect(200)).body.childrenCount).toBe(0);

    const cleared = await patch({ childrenCount: null }).expect(200);
    expect(cleared.body.childrenCount).toBeNull();
  });

  it('leaves a field she did not send exactly as it was', async () => {
    // Absent is not null: a screen that saves one field must not wipe the others.
    await patch({ maritalStatus: 'SINGLE', childrenCount: 1 }).expect(200);
    const saved = await patch({ profession: 'صيدلانية' }).expect(200);
    expect(saved.body.maritalStatus).toBe('SINGLE');
    expect(saved.body.childrenCount).toBe(1);
  });

  it('clears a chosen gender, a start year and the pricing switch, and keeps a real "no" a real "no"', async () => {
    // Three fields whose types have no empty-string spelling: an enum, a year, and a switch.
    await patch({ gender: 'FEMALE', socialSinceYear: 2015, hasRate: true }).expect(200);
    const cleared = await patch({ gender: null, socialSinceYear: null, hasRate: null }).expect(200);
    expect(cleared.body.gender).toBeNull();
    expect(cleared.body.socialSinceYear).toBeNull();
    expect(cleared.body.hasRate).toBeNull();
    const read = await me().expect(200);
    expect([read.body.gender, read.body.socialSinceYear, read.body.hasRate]).toEqual([null, null, null]);

    // false is an answer - "I do not price" - and must survive as one, not collapse into the unanswered state.
    const no = await patch({ hasRate: false }).expect(200);
    expect(no.body.hasRate).toBe(false);
    expect((await me().expect(200)).body.hasRate).toBe(false);
  });

  it('clears the birth year with the birth date, in the same write', async () => {
    // The year is derived from the date, so it cannot outlive it: leaving it behind would keep the age filter
    // filtering her by a date she withdrew.
    await patch({ birthDate: '1996-04-17' }).expect(200);
    const cleared = await patch({ birthDate: null }).expect(200);
    expect(cleared.body.birthDate).toBeNull();
    expect(cleared.body.birthYear).toBeNull();
    const read = await me().expect(200);
    expect([read.body.birthDate, read.body.birthYear]).toEqual([null, null]);
  });

  it('handles the rows that hold only one of the pair', async () => {
    // Rows written before the date existed hold a year and no date. Clearing that year is its own answer, and it
    // must not need a date to be present first.
    await ctx.db
      .update(schema.influencers)
      .set({ birthDate: null, birthYear: 1990 })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const clearedYear = await patch({ birthYear: null }).expect(200);
    expect(clearedYear.body.birthYear).toBeNull();
    expect(clearedYear.body.birthDate).toBeNull();

    // The other way round: a date with no year. Saving an unrelated field must not invent a year, and saving the
    // date derives it.
    await ctx.db
      .update(schema.influencers)
      .set({ birthDate: '1994-02-03', birthYear: null })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const untouched = await patch({ profession: 'صيدلانية' }).expect(200);
    expect(untouched.body.birthYear).toBeNull();
    expect(untouched.body.birthDate).toBe('1994-02-03');
    const derived = await patch({ birthDate: '1994-02-03' }).expect(200);
    expect(derived.body.birthYear).toBe(1994);
  });

  it('refuses a date that is not a date, in words she can act on', async () => {
    const shape = await patch({ birthDate: '17/04/1996' }).expect(400);
    expect(shape.body.issues[0].message).toContain('سنة-شهر-يوم');
    const missing = await patch({ birthDate: '2026-02-30' }).expect(400);
    expect(missing.body.issues[0].message).toContain('مش موجود في التقويم');
    // A year zero round-trips through Date fine, and Postgres has no year zero: the shape check alone let it reach
    // the database and came back as a 500 on a date the schema had approved.
    const zeroYear = await patch({ birthDate: '0000-01-01' }).expect(400);
    expect(zeroYear.body.issues[0].message).toContain('مش يوم حقيقي');
  });

  it('refuses a birth date in the future, and one that would make her younger than thirteen', async () => {
    const nextYear = new Date(Date.now() + 400 * 86_400_000).toISOString().slice(0, 10);
    const future = await patch({ birthDate: nextYear }).expect(400);
    expect(future.body.issues[0].message).toContain('في المستقبل');

    const lastYear = new Date();
    lastYear.setUTCFullYear(lastYear.getUTCFullYear() - 1);
    const child = await patch({ birthDate: lastYear.toISOString().slice(0, 10) }).expect(400);
    expect(child.body.issues[0].message).toContain('١٣');
  });

  it('refuses a marital state that is not one of the ones the screen offers', async () => {
    const res = await patch({ maritalStatus: 'COMPLICATED' }).expect(400);
    expect(res.body.issues[0].message).toContain('الحالة الاجتماعية');
  });

  it('refuses a nationality that is not a country code, and a year that has not happened', async () => {
    const nationality = await patch({ nationalities: ['Egyptian'] }).expect(400);
    expect(nationality.body.issues[0].message).toContain('كود الدولة');
    const year = await patch({ socialSinceYear: new Date().getUTCFullYear() + 1 }).expect(400);
    expect(year.body.issues[0].message).toContain('ما جاتش');
  });
});

describe('her own pricing and visibility', () => {
  it('lets her set whether she prices, her floor and the work she takes, and reads them back', async () => {
    const saved = await patch({
      hasRate: true,
      minVoucherValue: 2500,
      collaborationTypes: ['PAID_CAMPAIGNS', 'VOUCHERS'],
    }).expect(200);
    expect(saved.body).toMatchObject({ hasRate: true, minVoucherValue: 2500, collaborationTypes: ['PAID_CAMPAIGNS', 'VOUCHERS'] });

    // The read she actually sees, not only the write's echo: the same three answers come back from /me.
    const profile = await me().expect(200);
    expect(profile.body).toMatchObject({ hasRate: true, minVoucherValue: 2500, collaborationTypes: ['PAID_CAMPAIGNS', 'VOUCHERS'] });
  });

  it('refuses a floor below zero and a collaboration type that is not one of the four', async () => {
    const negative = await patch({ minVoucherValue: -1 });
    expect(negative.status).toBe(400);
    const unknown = await patch({ collaborationTypes: ['PAID_CAMPAIGNS', 'SOMETHING_ELSE'] });
    expect(unknown.status).toBe(400);

    // Neither refusal wrote anything: a rejected field must not leave the previous value overwritten.
    const profile = await me().expect(200);
    expect(profile.body).toMatchObject({ minVoucherValue: null, collaborationTypes: [] });
  });

  it('ignores a licence she declares about herself, because a licence is verified rather than claimed', async () => {
    await ctx.db
      .update(schema.influencers)
      .set({ hasLicense: false, licenseCategory: null })
      .where(eq(schema.influencers.id, seed.influencerProfileId));

    const saved = await patch({ hasLicense: true, licenseCategory: 'ADVERTISING_COMPANY', hasRate: true }).expect(200);
    // The field she may set took effect; the two she may not stayed exactly as the operator left them.
    expect(saved.body.hasRate).toBe(true);
    expect(saved.body.hasLicense).toBe(false);
    expect(saved.body.licenseCategory).toBeNull();

    const [row] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.id, seed.influencerProfileId));
    expect(row.hasLicense).toBe(false);
    expect(row.licenseCategory).toBeNull();
  });
});
