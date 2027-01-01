import { eq, sql } from 'drizzle-orm';
import { hashPassword } from '../common/password.js';
import { statusForVisit } from '../common/visit-status.js';
import { coverageStatusFor, type CoverageStatus } from '../common/coverage-status.js';
import { asHHMM, endOfDayInZone, instantInZone, todayInOperatingZone, zonedVisitSlot } from '../common/local-day.js';
import { ALL_PERMISSIONS, BRANCH_STAFF_PERMISSIONS, PERMISSIONS, type Permission } from '../common/permissions.js';
import { DEFAULT_SETTINGS } from '../modules/platform/settings.service.js';
import { schema, type Db } from './db.js';
import { deriveVisitWindows } from '../modules/brands/visit-windows.js';
import { seedCmsDefaults } from '../modules/cms/cms-seed.js';

/**
 * The grants each demo role is seeded with.
 *
 * Until now every seeded account held `[]`, and an empty array is read as "no answer, so draw everything" - so the
 * permission gate looked enforced and was not: the owner, the branch staff member and the platform admin all saw
 * every screen, and the only genuinely restricted person was branch staff, restricted by a constant in the portal
 * rather than by anything the server granted her.
 *
 * Two rules decide this list, and both are about not inventing a second policy beside the role guards:
 *
 * 1. **`conversations.read` and `conversations.write` are never on a brand role.** They read and write the
 *    platform's own WhatsApp line, which is PLATFORM_ADMIN work; a demo owner holding them would be looking at the
 *    platform's inbox. They are excluded here by name rather than by "everything except", so the next person does
 *    not "fix" the gap by adding them back.
 * 2. **A code is seeded only where a code names the route.** Chat and storage are reached by role today and have no
 *    code of their own, so they stay reached by role: a code that exists only to make this list look exhaustive
 *    would be a second guard beside the real one, and the day the two disagree nobody knows which is authoritative.
 *    The routes still outside the list are named in the PR that added this.
 *
 * The codes are the ones the portal's rail and controls ask for, which is the same set the API's guards imply:
 * `dashboard.view`, `campaigns.view`, `campaigns.manage`, `branches.view`, `branches.manage`, `team.manage`,
 * `billing.view`, `billing.manage`, `checkin.record`.
 */
const BRAND_FACING_PERMISSIONS: Permission[] = ALL_PERMISSIONS.filter(
  (code) => code !== PERMISSIONS.CONVERSATIONS_READ && code !== PERMISSIONS.CONVERSATIONS_WRITE,
);

export const DEMO_PERMISSIONS: Record<string, Permission[]> = {
  // The owner and the manager reach the same screens by role; the routes only the owner may reach (brand deletion,
  // the closure request) are named by a role guard and by no code, so no grant can express the difference.
  ORG_OWNER: [...BRAND_FACING_PERMISSIONS],
  BRAND_MANAGER: [...BRAND_FACING_PERMISSIONS],
  // Marketing authors campaigns and reads the branch list to choose one; the brand profile is not hers to edit.
  MARKETING_MANAGER: ['dashboard.view', 'campaigns.view', 'campaigns.manage', 'branches.view'],
  // Finance owns the money and reads the campaigns it is spent on.
  FINANCE_MANAGER: ['dashboard.view', 'campaigns.view', 'billing.view', 'billing.manage'],
  // The four BRANCH-scoped codes, from the same derivation a new branch-staff account gets.
  BRANCH_STAFF: [...BRANCH_STAFF_PERMISSIONS],
  // The console account. The two conversation codes are the platform's own line, and the console's conversations
  // screen asks for them by name (`admin/src/app/(app)/whatsapp/conversations/page.tsx` reads `conversations.write`
  // to draw the reply box), so this is the one account they belong on. No brand code: the console is not a brand.
  PLATFORM_ADMIN: [PERMISSIONS.CONVERSATIONS_READ, PERMISSIONS.CONVERSATIONS_WRITE],
};

/**
 * The demo accounts' password comes from the environment and has no literal here: this repository is
 * public, so a literal would be a working password on every deployment that ran the seed.
 */
export const SEED_PASSWORD_ENV = 'SEED_DEMO_PASSWORD';

/** The password to seed the demo accounts with, or null when the environment does not supply one. */
export function seedPassword(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = (env[SEED_PASSWORD_ENV] ?? '').trim();
  return value.length >= 8 ? value : null;
}

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rnd: () => number, list: readonly T[]): T => list[Math.floor(rnd() * list.length)];
const between = (rnd: () => number, min: number, max: number) => Math.floor(min + rnd() * (max - min));
// The seed's days are the operating zone's days, not the server's. Built from the UTC day it wrote a demo
// campaign starting "today" at 02:00 Cairo, which put it on the wrong side of the day boundary for two hours
// every night and left the seeded coverage queue empty.
const dayOffset = (days: number) => {
  const [year, month, day] = todayInOperatingZone().split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days));
};
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Days the demo branches keep open for visits: every day but Friday. The visit hours, the windows
 * that hold bookings and the day a seeded visit lands on all read this one list, so they cannot drift. */
const VISIT_DAYS = [0, 1, 2, 3, 4, 6] as const;

/**
 * A day offset whose local weekday the branch keeps open for visits. A visit on a closed day would be
 * data the booking rule itself refuses, so the seed never writes one.
 */
const visitDayOffset = (rnd: () => number, country: string, when: 'any' | 'past' | 'ahead' = 'any'): number => {
  // A campaign that has closed cannot hold a visit that is still ahead, so its visits land behind us,
  // and the demo's booked visit has to be ahead of us or the QR screen has nothing to show.
  const start = when === 'past' ? between(rnd, -6, -1) : when === 'ahead' ? between(rnd, 1, 6) : between(rnd, -5, 6);
  for (let offset = start; offset <= start + 7; offset++) {
    const { dayOfWeek } = zonedVisitSlot(country, instantInZone({ countryCode: country, daysFromNow: offset, hour: 16 }));
    if ((VISIT_DAYS as readonly number[]).includes(dayOfWeek)) return offset;
  }
  return start;
};

// The name and the gender are one fact about a person, so the seed keeps two lists and picks from
// the one that matches the gender it assigned. A profile whose name reads masculine and whose gender
// reads female is the first thing a client sees on the profile screen.
export const FIRST_NAMES_MALE = ['أحمد', 'يوسف', 'عمر', 'كريم', 'طارق', 'فيصل', 'خالد', 'مصطفى', 'حسن', 'عمرو'];
export const FIRST_NAMES_FEMALE = ['منى', 'سلمى', 'نور', 'هنا', 'دينا', 'ريم', 'آية', 'يارا', 'مريم', 'ليلى'];
const LAST_NAMES = ['زيدان', 'حسن', 'إبراهيم', 'السيد', 'فهمي', 'مصطفى', 'كمال', 'عادل', 'فاروق', 'شريف', 'القحطاني', 'الحربي', 'العتيبي', 'ناصر', 'صبري'];
const CATEGORIES = ['FASHION', 'BEAUTY', 'FOOD', 'TRAVEL', 'TECH', 'FITNESS', 'PARENTING', 'AUTOMOTIVE', 'HOME', 'ENTERTAINMENT'] as const;
const CONTENT_PROFILES = ['LIFESTYLE', 'REVIEWS', 'TUTORIALS', 'VLOG', 'COMEDY', 'PHOTOGRAPHY', 'UNBOXING', 'RECIPES'] as const;

/**
 * The shapes an account on this platform publishes, as the discovery rail draws them.
 *
 * This list is the data side of the portal's `PLATFORM_FORMATS` in `src/lib/discovery-platforms.ts`, and the two
 * have to say the same thing platform by platform. A shape the rail draws with no account behind it is a chip
 * that returns nobody, and an account carrying a shape its platform's rail never draws is a row no chip can
 * reach; both read as a broken filter rather than as missing data.
 *
 * The four shapes are the campaign deliverable vocabulary - منشورات, ستوري, ريلز, فيديو - and video is here
 * because YouTube's real shape is video. Discovery drew three chips when this list was written and YouTube was
 * given a shape it does not really publish to stay reachable; the rail now draws فيديو for it, so the data says
 * what the platform actually makes.
 */
export const FORMATS_BY_PLATFORM: Record<(typeof PLATFORMS)[number], readonly string[]> = {
  INSTAGRAM: ['STORY', 'POST', 'REEL'],
  FACEBOOK: ['POST', 'REEL'],
  TIKTOK: ['STORY', 'POST'],
  SNAPCHAT: ['STORY'],
  X: ['POST'],
  YOUTUBE: ['VIDEO'],
};

/** Every shape discovery draws a chip for, across all platforms. */
export const DISCOVERY_FORMATS = ['POST', 'STORY', 'REEL', 'VIDEO'] as const;

/** One to three of that platform's shapes, never an empty list. */
function pickFormats(rnd: () => number, platform: string): string[] {
  const shapes = FORMATS_BY_PLATFORM[platform as (typeof PLATFORMS)[number]] ?? ['POST'];
  const count = Math.min(shapes.length, 1 + Math.floor(rnd() * 3));
  return [...new Set(Array.from({ length: count }, () => pick(rnd, shapes)))];
}
const PLATFORMS = ['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK'] as const;
// City names are place names a person reads on screen, so they are Arabic.
// Brand, person, platform and currency names stay Latin, as they would in a real account.
const CITIES = {
  EG: ['القاهرة', 'الجيزة', 'الإسكندرية', 'المنصورة', 'الأقصر'],
  SA: ['الرياض', 'جدة', 'الدمام', 'مكة المكرمة', 'المدينة المنورة'],
} as const;

/** Bios are read on screen, so they are Arabic and never carry the wire code of a content profile. */
const BIO_BY_PROFILE: Record<(typeof CONTENT_PROFILES)[number], string> = {
  LIFESTYLE: 'محتوى أسلوب حياة من {city}: يوميات وأماكن وتجارب صغيرة.',
  REVIEWS: 'مراجعات صادقة من {city} لتجارب ومنتجات أجرّبها بنفسي أولًا.',
  TUTORIALS: 'شروحات قصيرة من {city} خطوة بخطوة.',
  VLOG: 'فلوقات من {city} عن اليوم العادي وتفاصيله.',
  COMEDY: 'محتوى كوميدي قصير من {city}.',
  PHOTOGRAPHY: 'تصوير من {city} بتركيز على الضوء والتفاصيل.',
  UNBOXING: 'فتح صناديق وتجربة أولى من {city}.',
  RECIPES: 'وصفات سريعة من مطبخي في {city}.',
};

const bioFor = (profile: (typeof CONTENT_PROFILES)[number], city: string) => BIO_BY_PROFILE[profile].replace('{city}', city);

/** A brand's own site, so a demo landing page is not example.com. */
const brandSite = (brand: string) => `https://${brand.toLowerCase().replace(/[^a-z0-9]/g, '')}.com/offers`;

/** Coverage links look like a real post on the platform they claim, so a reviewer reads a real URL shape. */
const coverageUrlFor = (platform: (typeof PLATFORMS)[number], rnd: () => number): string => {
  const digits = (n: number) => Array.from({ length: n }, () => between(rnd, 0, 9)).join('');
  const token = (n: number) => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    return Array.from({ length: n }, () => alphabet[between(rnd, 0, alphabet.length)]).join('');
  };
  switch (platform) {
    case 'INSTAGRAM':
      return `https://www.instagram.com/p/C${token(9)}/`;
    case 'TIKTOK':
      return `https://www.tiktok.com/@creator/video/${digits(19)}`;
    case 'SNAPCHAT':
      return `https://www.snapchat.com/add/creator_${digits(4)}`;
    case 'YOUTUBE':
      return `https://www.youtube.com/watch?v=${token(11)}`;
    case 'X':
      return `https://x.com/creator/status/${digits(19)}`;
    default:
      return `https://www.facebook.com/creator/posts/${digits(16)}`;
  }
};

const chunk = <T>(rows: T[], size = 400): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
};

/**
 * The addresses this seed creates. Anything else in `users` was made by a person, not by this script.
 */
const SEED_EMAIL_DOMAINS = ['@zmarketeer.com', '@example.com'];

/** The rows of a raw execute, whichever shape the driver hands back. */
const rowsOf = <T>(result: unknown): T[] => (((result as { rows?: T[] }).rows ?? result) as T[]);

/**
 * Refuse to empty a database that is not obviously disposable.
 *
 * `resetAll` deletes every row in the tables below, including users, campaigns, invitations, branches
 * and platform settings. On a seeded demo box that is the point; on production it takes real accounts,
 * real campaigns and the platform's transfer account with it. The guard is here rather than in the
 * caller because the next person to want demo data will not read this file first.
 *
 * Three signals, each one a fact a seed never produces: the environment saying it is production, a user
 * with an address this seed does not create, and a configured bank account. `force` is the deliberate
 * way past all three.
 */
async function assertDisposable(db: Db) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'Refusing to seed: NODE_ENV is production. The seed deletes every row in the tables it knows about. Pass force to mean it.',
    );
  }
  const foreign = rowsOf<{ email: string }>(
    await db.execute(sql`select email from users where not (${sql.join(
      SEED_EMAIL_DOMAINS.map((domain) => sql`email ilike ${'%' + domain}`),
      sql` or `,
    )}) limit 5`),
  );
  if (foreign.length > 0) {
    throw new Error(
      `Refusing to seed: ${foreign.length === 5 ? 'at least 5' : foreign.length} user account(s) were not created by this seed (for example ${foreign[0].email}). Pass force to mean it.`,
    );
  }
  const [billing] = rowsOf<{ iban: string | null }>(
    await db.execute(sql`select value->'bank'->>'iban' as iban from platform_settings where key = 'billing'`),
  );
  if (billing?.iban) {
    throw new Error('Refusing to seed: the platform has a transfer account configured. Pass force to mean it.');
  }
}

async function resetAll(db: Db) {
  for (const table of [
    schema.coverages,
    schema.campaignDailyMetrics,
    schema.brandSnapshots,
    schema.invitations,
    schema.campaignBranches,
    schema.campaigns,
    schema.metricSnapshots,
    schema.influencerLookalikes,
    schema.influencerAccounts,
    schema.influencers,
    schema.inviteAcceptances,
    schema.teamInvites,
    schema.brandMemberBranches,
    schema.brandMembers,
    schema.refreshTokens,
    schema.branches,
    schema.branchWorkingHours,
    schema.visitWindows,
    schema.brands,
    schema.organizations,
    schema.users,
    schema.platformSettings,
    schema.countries,
  ]) {
    await db.delete(table);
  }
}

export interface SeedOptions {
  reset?: boolean;
  influencerCount?: number;
  seed?: number;
  /**
   * Delete a database that does not look disposable. The seed empties every table it knows about, so
   * running it against a live one is an outage with a demo at the end of it. Someone who means it says
   * so with `--force`.
   */
  force?: boolean;
  /**
   * Write the demo's push rows. On by default, because the push-delivery screen is part of the demo.
   * A test turns it off when it needs a delivery table that starts empty - the seeded rows are for a
   * person looking at the screen, and a test that counts deliveries should not count them.
   */
  demoPush?: boolean;
}

/**
 * Demo-ready seed: only the countries enabled for campaigns (Egypt and Saudi Arabia), platform
 * settings, advertisers with brands and branches, 200+ varied influencers with 15-day history,
 * campaigns across every state, invitations, coverages and daily metrics.
 */
// The seed plans its invitations in the words of the old single chain. These two functions turn that
// one word into the two axes the product now keeps: the agreement the chain implied, and the stage of
// the work it had reached. Accepting a fixed offer is the agreement itself, so an accepted invitation
// is an agreed one with nothing performed yet.
function agreementForLegacy(status: string): string {
  if (['ACCEPTED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED'].includes(status)) return 'COMPLETED';
  return status;
}

function executionForLegacy(status: string): string {
  if (status === 'VISIT_BOOKED') return 'BOOKED';
  if (status === 'CHECKED_IN') return 'CHECKED_IN';
  if (status === 'CONTENT_SUBMITTED') return 'CONTENT_SUBMITTED';
  if (status === 'PUBLISHED' || status === 'COMPLETED') return 'CONTENT_APPROVED';
  return 'NOT_BOOKED';
}

/** The execution states that hold a place in a visit window, the way bookVisit counts capacity. */
const OCCUPIED_EXECUTION = ['BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'CONTENT_APPROVED'];

export async function seedDemo(db: Db, options: SeedOptions = {}) {
  const { reset = true, influencerCount = 210, seed = 20261207, force = false } = options;
  // Refuse before touching a row. The seed creates sign-in accounts, so without a password from the
  // environment it would have to invent one, and an invented one is a published one.
  const password = seedPassword();
  if (!password) {
    throw new Error(
      `${SEED_PASSWORD_ENV} is not set, or is shorter than 8 characters. The demo seed creates sign-in accounts, so it will not run without a password supplied by the environment. Nothing was written.`,
    );
  }
  if (reset) {
    if (!force) await assertDisposable(db);
    await resetAll(db);
  }
  const rnd = mulberry32(seed);
  const passwordHash = await hashPassword(password);

  await db
    .insert(schema.countries)
    .values([
      { code: 'EG', nameAr: 'مصر', nameEn: 'Egypt', currency: 'EGP', campaignsEnabled: true },
      { code: 'SA', nameAr: 'السعودية', nameEn: 'Saudi Arabia', currency: 'SAR', campaignsEnabled: true },
    ])
    .onConflictDoNothing();

  await db
    .insert(schema.platformSettings)
    .values(Object.entries(DEFAULT_SETTINGS).map(([key, value]) => ({ key, value: value as never })))
    .onConflictDoNothing();

  const [admin] = await db
    .insert(schema.users)
    .values({
      email: 'admin@zmarketeer.com',
      passwordHash,
      fullName: 'مدير المنصة',
      role: 'PLATFORM_ADMIN',
      permissions: DEMO_PERMISSIONS.PLATFORM_ADMIN,
    })
    .returning();

  // The design's branch grid shows one card suspended among the active ones, and a state no seed reaches
  // is a state nobody has ever seen render. One branch ships closed for visits; everything else about it
  // is ordinary, so the card exercises both the chip and the suspend control.
  const suspendedBranchNames = new Set(['فرع الدمام']);

  const advertisers = [
    {
      org: 'Nile Retail Group',
      brand: 'Nile Home',
      industry: 'FURNITURE_HOME',
      branches: [
        { name: 'فرع القاهرة الرئيسي', country: 'EG', city: 'القاهرة', address: '56 شارع التسعين، القاهرة الجديدة' },
        { name: 'مول الجيزة', country: 'EG', city: 'الجيزة', address: 'مول العرب، طريق القاهرة الإسكندرية الصحراوي' },
      ],
    },
    {
      org: 'Riyadh Coffee Co',
      brand: 'Qahwa House',
      industry: 'FOOD_BEVERAGE',
      branches: [
        { name: 'فرع العليا', country: 'SA', city: 'الرياض', address: 'طريق العليا العام، حي العليا' },
        { name: 'كورنيش جدة', country: 'SA', city: 'جدة', address: 'كورنيش جدة، حي الشاطئ' },
      ],
    },
    {
      org: 'Levant Beauty',
      brand: 'Glow Lab',
      industry: 'BEAUTY_CARE',
      branches: [
        { name: 'فرع الإسكندرية', country: 'EG', city: 'الإسكندرية', address: '27 شارع سعد زغلول، محطة الرمل' },
        { name: 'فرع الدمام', country: 'SA', city: 'الدمام', address: 'شارع الأمير محمد بن فهد، حي الشاطئ' },
      ],
    },
  ] as const;

  const brandRows: { name: string; id: string; branchIds: string[]; currencies: string[]; ownerId: string }[] = [];
  // Which country each branch sits in, so a seeded visit can be read on the branch's own clock.
  const branchCountry = new Map<string, string>();
  for (const [index, advertiser] of advertisers.entries()) {
    const [owner] = await db
      .insert(schema.users)
      .values({
        email: `owner${index + 1}@zmarketeer.com`,
        passwordHash,
        fullName: `${advertiser.brand} Owner`,
        role: 'ORG_OWNER',
        permissions: DEMO_PERMISSIONS.ORG_OWNER,
      })
      .returning();
    const [org] = await db.insert(schema.organizations).values({ name: advertiser.org, ownerUserId: owner.id }).returning();
    const [brand] = await db
      .insert(schema.brands)
      .values({ organizationId: org.id, name: advertiser.brand, industry: advertiser.industry })
      .returning();
    await db.insert(schema.brandMembers).values({ userId: owner.id, brandId: brand.id, role: 'ORG_OWNER' });
    // Where the organization publishes. The demo needs one because a brand snapshot names the accounts it
    // measured, and a growth figure over no accounts would be a number with nothing behind it.
    await db
      .insert(schema.organizationAccounts)
      .values({ organizationId: org.id, platform: 'INSTAGRAM', handle: advertiser.brand.toLowerCase().replace(/[^a-z0-9]+/g, '') });

    const branchIds: string[] = [];
    for (const branch of advertiser.branches) {
      const [row] = await db
        .insert(schema.branches)
        .values({
          brandId: brand.id,
          name: branch.name,
          countryCode: branch.country,
          city: branch.city,
          address: branch.address,
          currency: branch.country === 'EG' ? 'EGP' : 'SAR',
          isDefault: branchIds.length === 0,
          isActive: !suspendedBranchNames.has(branch.name),
        })
        .returning();
      branchIds.push(row.id);
      branchCountry.set(row.id, branch.country);
      // Opening hours for the branch, plus the influencer visit window inside them.
      await db.insert(schema.branchWorkingHours).values([
        ...[0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
          branchId: row.id,
          kind: 'OPENING',
          dayOfWeek,
          isClosed: dayOfWeek === 5,
          opensAt: dayOfWeek === 5 ? null : '10:00',
          closesAt: dayOfWeek === 5 ? null : '23:00',
        })),
        ...VISIT_DAYS.map((dayOfWeek) => ({
          branchId: row.id,
          kind: 'VISIT',
          dayOfWeek,
          isClosed: false,
          opensAt: '16:00',
          closesAt: '19:00',
        })),
        { branchId: row.id, kind: 'VISIT', dayOfWeek: 5, isClosed: true, opensAt: null, closesAt: null },
      ]);
      // Bookings are held against visit windows, so the demo needs them, not only the visit hours.
      // They come from the same derivation the hours save and campaign publish use, so demo data
      // cannot drift from what a real branch would get.
      const derivedWindows = deriveVisitWindows([
        ...VISIT_DAYS.map((dayOfWeek) => ({ kind: 'VISIT', dayOfWeek, isClosed: false, opensAt: '16:00', closesAt: '19:00' })),
        { kind: 'VISIT', dayOfWeek: 5, isClosed: true, opensAt: null, closesAt: null },
      ]);
      await db.insert(schema.visitWindows).values(derivedWindows.map((w) => ({ branchId: row.id, ...w })));
    }

    // Branch staff for the first branch, so QR check-in has a real account to use.
    const [staff] = await db
      .insert(schema.users)
      .values({
        email: `staff${index + 1}@zmarketeer.com`,
        passwordHash,
        fullName: `${advertiser.brand} Branch Staff`,
        role: 'BRANCH_STAFF',
        permissions: DEMO_PERMISSIONS.BRANCH_STAFF,
      })
      .returning();
    const [staffMember] = await db.insert(schema.brandMembers).values({ userId: staff.id, brandId: brand.id, role: 'BRANCH_STAFF' }).returning();
    await db.insert(schema.brandMemberBranches).values({ memberId: staffMember.id, branchId: branchIds[0] });

    // One pending invite per brand. The team table draws a pending invite as a body row with an
    // amber chip, and a brand with none cannot show that row at all, so the demo needs one to read.
    const pendingInvites = [
      { email: 'mona.hassan@example.com', role: 'BRANCH_STAFF' as const, scoped: true },
      { email: 'khalid.otaibi@example.com', role: 'BRAND_MANAGER' as const, scoped: false },
      { email: 'sara.fahmy@example.com', role: 'BRANCH_STAFF' as const, scoped: true },
    ];
    const pending = pendingInvites[index] ?? pendingInvites[0];
    await db.insert(schema.teamInvites).values({
      brandId: brand.id,
      email: pending.email,
      role: pending.role,
      // One invite covers a branch, the others cover all of them, so both shapes of the column show.
      branchIds: pending.scoped ? [branchIds[branchIds.length - 1]] : [],
      tokenHash: `seed-pending-invite-${index + 1}`,
      expiresAt: new Date(Date.now() + 6 * 86_400_000),
    });

    brandRows.push({
      name: advertiser.brand,
      id: brand.id,
      branchIds,
      currencies: [...new Set(advertiser.branches.map((b) => (b.country === 'EG' ? 'EGP' : 'SAR')))],
      ownerId: owner.id,
    });
  }

  // Two people can draw the same name from these pools, and a real influencer list does hold two people
  // with the same name - so the seed keeps the collision and makes the two readable instead of removing
  // it: the second person of a name carries a middle (father's) name, which is how a real list separates
  // them. Resolved from the same pools without a draw, because this generator is a single stream: one
  // extra draw reshuffles every profile, campaign and invitation after it, and a seed whose output moves
  // is a seed nobody can compare against. The first name stays inside the gender's list, so a profile
  // never reads as the other gender.
  const takenNames = new Set<string>();
  const nameHolders = new Map<string, number>();
  const seededName = (gender: 'FEMALE' | 'MALE', first: string, last: string): string => {
    const base = `${first} ${last}`;
    const holders = nameHolders.get(base) ?? 0;
    nameHolders.set(base, holders + 1);
    if (holders === 0 && !takenNames.has(base)) {
      takenNames.add(base);
      return base;
    }
    // A middle name is a man's name in these families, so the pool is the male one whatever her gender.
    for (const middle of FIRST_NAMES_MALE) {
      const name = `${first} ${middle} ${last}`;
      if (takenNames.has(name)) continue;
      takenNames.add(name);
      return name;
    }
    return base;
  };

  // Influencers: varied country, gender, category mix, platform mix, performance and licensing.
  const influencerValues = Array.from({ length: influencerCount }, () => {
    const country = rnd() < 0.62 ? 'EG' : 'SA';
    const city = pick(rnd, CITIES[country]);
    // The retired score's draw stays, discarded, because this generator is a single stream: removing a
    // draw reshuffles every profile, campaign and invitation after it, and a seed whose output moves is
    // a seed nobody can compare against.
    void between(rnd, 42, 98);
    const categoryCount = between(rnd, 1, 3);
    const categories = [...new Set(Array.from({ length: categoryCount }, () => pick(rnd, CATEGORIES)))];
    const licenseRoll = rnd();
    const gender = (rnd() < 0.55 ? 'FEMALE' : 'MALE') as 'FEMALE' | 'MALE';
    // The same two draws, in the same order, as the name this line used to compose inline.
    const firstDrawn = pick(rnd, gender === 'FEMALE' ? FIRST_NAMES_FEMALE : FIRST_NAMES_MALE);
    const lastDrawn = pick(rnd, LAST_NAMES);
    return {
      displayName: seededName(gender, firstDrawn, lastDrawn),
      countryCode: country,
      city,
      gender,
      birthYear: between(rnd, 1980, 2003),
      bio: bioFor(pick(rnd, CONTENT_PROFILES), city),
      categories,
      contentProfile: [...new Set(Array.from({ length: between(rnd, 1, 3) }, () => pick(rnd, CONTENT_PROFILES)))],
      isVerified: rnd() < 0.35,
      // Neither the score nor the tier is seeded any more. The tier is derived at read time from the
      // bands and the channel numbers, so a seeded letter would be a third writer on the same word.
      licenseStatus: (licenseRoll < 0.45 ? 'VERIFIED' : licenseRoll < 0.7 ? 'PENDING' : 'NONE') as 'VERIFIED' | 'PENDING' | 'NONE',
      ratePerCampaignNet: between(rnd, 3, 120) * 1000,
      rateCurrency: country === 'EG' ? 'EGP' : 'SAR',
      isVisible: true,
      userId: null as string | null,
    };
  });

  // A few influencer accounts can sign in, so the app has a working demo login.
  for (let i = 0; i < Math.min(8, influencerValues.length); i += 1) {
    const [user] = await db
      .insert(schema.users)
      .values({
        email: `influencer${i + 1}@example.com`,
        passwordHash,
        fullName: influencerValues[i].displayName,
        role: 'INFLUENCER',
      })
      .returning();
    influencerValues[i].userId = user.id;
  }

  const influencers: { id: string; countryCode: string | null }[] = [];
  for (const rows of chunk(influencerValues)) {
    const inserted = await db.insert(schema.influencers).values(rows).returning({ id: schema.influencers.id, countryCode: schema.influencers.countryCode });
    influencers.push(...inserted);
  }

  const accountValues: {
    influencerId: string;
    platform: string;
    handle: string;
    followers: number;
    engagementRate: number;
    formats: string[];
  }[] = [];
  for (const [index, influencer] of influencers.entries()) {
    const platformCount = between(rnd, 1, 3);
    const platforms = [...new Set(Array.from({ length: platformCount }, () => pick(rnd, PLATFORMS)))];
    for (const platform of platforms) {
      const followers = between(rnd, 5, 1800) * 1000;
      accountValues.push({
        influencerId: influencer.id,
        platform,
        handle: `creator_${index + 1}_${platform.toLowerCase()}`,
        followers,
        engagementRate: Number((0.4 + rnd() * 8.6).toFixed(2)),
        // What this account publishes, per platform, because the discovery rail filters content type *inside* a
        // platform and an empty list makes every chip return nobody. Left empty the panel reads as a filter that
        // filters everything out, which looks broken while behaving exactly as written.
        formats: pickFormats(rnd, platform),
      });
    }
  }
  const accounts: { id: string; followers: number; engagementRate: number | null }[] = [];
  for (const rows of chunk(accountValues)) {
    const inserted = await db
      .insert(schema.influencerAccounts)
      .values(rows as never)
      .returning({ id: schema.influencerAccounts.id, followers: schema.influencerAccounts.followers, engagementRate: schema.influencerAccounts.engagementRate });
    accounts.push(...inserted);
  }

  // 15 days of history per account, with a per-account growth trend.
  const snapshotValues: {
    accountId: string;
    day: string;
    followers: number;
    avgViews: number;
    avgLikes: number;
    avgComments: number;
    source: 'DEMO';
  }[] = [];
  for (const account of accounts) {
    const dailyGrowth = Math.round(account.followers * (0.001 + rnd() * 0.004));
    for (let d = 14; d >= 0; d -= 1) {
      const followers = account.followers - dailyGrowth * d;
      snapshotValues.push({
        accountId: account.id,
        day: isoDay(dayOffset(-d)),
        followers: Math.max(0, followers),
        avgViews: Math.round(followers * (0.08 + rnd() * 0.12)),
        avgLikes: Math.round(followers * (0.02 + rnd() * 0.04)),
        avgComments: Math.round(followers * (0.001 + rnd() * 0.003)),
        // Stated here rather than left to the default: demo data says it is demo data where it is created, so a
        // screen can say so and nobody has to infer it later from a column that did not exist.
        source: 'DEMO' as const,
      });
    }
  }
  for (const rows of chunk(snapshotValues, 800)) {
    await db.insert(schema.metricSnapshots).values(rows).onConflictDoNothing();
  }

  // Lookalike pairs by shared category.
  const lookalikePairs: { influencerId: string; lookalikeInfluencerId: string }[] = [];
  for (let i = 0; i < Math.min(60, influencers.length - 1); i += 1) {
    lookalikePairs.push({ influencerId: influencers[i].id, lookalikeInfluencerId: influencers[influencers.length - 1 - i].id });
  }
  await db.insert(schema.influencerLookalikes).values(lookalikePairs).onConflictDoNothing();

  // Campaign names and briefs are what a person reads in the demo, so both are Arabic;
  // only brand, person, platform and currency names stay Latin.
  const campaignPlans = [
    {
      name: 'تجديد المنزل الشتوي',
      brand: 'Nile Home',
      status: 'ACTIVE',
      // What the campaign asks for. The demo carried none until now, so every kind chip in the portal
      // drew on an empty set: the field was returned and the mapping was right, the seed just never
      // wrote a kind. These match the briefs beside them, from the enum and nothing invented.
      types: ['POST_PUBLISH'],
      budget: 180000,
      brief: 'حملة تجديد المنزل الشتوية: ثلاث قطع أساسية من كل مجموعة، ومحتوى بصيغة ريل لكل مؤثر مع كود خصم خاص به.',
    },
    {
      name: 'هدايا رمضان',
      brand: 'Qahwa House',
      status: 'COMPLETED',
      types: ['POST_PUBLISH'],
      budget: 260000,
      brief: 'هدايا رمضان: تصوير صندوق الهدايا قبل الإفطار، ومنشور واحد وصورة ستوري مع وسم العلامة والفرع.',
    },
    {
      name: 'إطلاق القهوة',
      brand: 'Qahwa House',
      status: 'DRAFT',
      // Coverage of a launch day at one branch, so the branch is the mechanic, not a post.
      types: ['BRANCH_VISIT'],
      budget: 90000,
      brief: 'إطلاق نكهة القهوة الجديدة في فرع العليا: تغطية يوم الإطلاق ومراجعة صادقة للمذاق.',
    },
    {
      name: 'إطلاق سيروم Glow Lab',
      brand: 'Glow Lab',
      status: 'ACTIVE',
      // The one campaign the invitation walk sends to. An invitation expires no later than the campaign
      // starts, so a campaign that began in the past refuses every invite; this one starts a few days
      // after whenever the seed runs, relative to now and never a fixed date.
      startsInDays: 3,
      types: ['POST_PUBLISH'],
      budget: 150000,
      brief: 'إطلاق سيروم الإشراق: فيديو تجربة أسبوعين مع قبل وبعد، وذكر أن النتيجة تختلف من شخص لآخر.',
    },
    {
      name: 'افتتاح الفرع',
      brand: 'Glow Lab',
      status: 'PAUSED',
      types: ['BRANCH_VISIT'],
      budget: 70000,
      brief: 'افتتاح الفرع الجديد: حضور يوم الافتتاح، تصوير المساحة، ودعوة المتابعين لزيارة الفرع.',
    },
    {
      name: 'العودة للمدارس',
      brand: 'Nile Home',
      status: 'COMPLETED',
      types: ['POST_PUBLISH'],
      budget: 120000,
      brief: 'العودة للمدارس: قائمة مستلزمات مختارة، ومحتوى مشترك مع أولياء الأمور.',
    },
    // The two card states the demo could not reach: a campaign waiting for approval, and a draft with
    // an invitation list and no acceptances. Each runs on its own generator so it cannot move the
    // shared stream, and neither books a visit, so the capacity fill below still lands on the branch
    // it fills. They sit at the end so the plans before them keep their positions.
    {
      name: 'عرض نهاية العام',
      brand: 'Qahwa House',
      status: 'AWAITING_APPROVAL',
      types: ['POST_PUBLISH'],
      budget: 110000,
      brief: 'عرض نهاية العام: صندوق هدايا مع كل طلب فوق حد معين، ومحتوى مشترك مع ثلاثة مؤثرين في كل مدينة.',
      ownRnd: 4177,
    },
    {
      name: 'حملة الربيع',
      brand: 'Glow Lab',
      status: 'DRAFT',
      types: ['POST_PUBLISH'],
      budget: 60000,
      brief: 'حملة الربيع: قائمة الروتين الصباحي، ومنشور واحد لكل مؤثر مع كود خصم خاص به.',
      ownRnd: 5233,
    },
  ] as const;

  // Campaigns that exist to show a card state rather than to hold bookings. The branch fill below
  // seats every unvisited invitation it can find, so these are collected here and skipped there:
  // their invitations stay PENDING with no visit, which is the state their cards show.
  const cardStateCampaignIds = new Set<string>();

  const invitationStatuses = ['COMPLETED', 'CHECKED_IN', 'VISIT_BOOKED', 'ACCEPTED', 'PENDING', 'DECLINED', 'EXPIRED'] as const;

  // The demo login has to reach every step state the workspace can show without a reviewer acting
  // first. The workspace's step 2 carries a "مطلوب تعديل 1" chip, so one demo invitation sits after
  // its visit with a coverage the brand sent back.
  let demoRevisionTaken = false;
  // The coverages screen draws its note box and its approve, request-edit and reject controls only on a
  // coverage that is still waiting for the brand. The status below is a roll, so a brand can legitimately
  // end up with none; the demo login gets one that is not a roll, in its own running campaign.
  let demoPendingTaken = false;
  const demoPendingPlan = campaignPlans
    .map((plan, position) => ({ plan, position }))
    .find((entry) => entry.plan.status === 'ACTIVE' && entry.plan.brand === advertisers[0].brand)?.position;
  // The revision lives in the last running campaign rather than the first: the first running
  // campaign's branch is the one the seed fills to capacity for the picker's full state, and a
  // booked visit there would take away the invitation that state needs.
  const demoRevisionPlan = campaignPlans.map((plan, position) => ({ plan, position })).filter((entry) => entry.plan.status === 'ACTIVE').at(-1)?.position;
  // The QR screen is the design's post-booking screen, so the demo login keeps a visit that is still
  // ahead of it, in a different running campaign from the revision.
  const demoBookedPlan = campaignPlans.map((plan, position) => ({ plan, position })).find((entry) => entry.plan.status === 'ACTIVE')?.position;

  for (const [index, plan] of campaignPlans.entries()) {
    // A plan that carries its own seed draws from its own stream, so the campaigns that were already
    // here keep the exact numbers they had and the capacity fill below sees the stream it expects.
    const planRnd = 'ownRnd' in plan ? mulberry32(plan.ownRnd) : rnd;
    // Those two plans exist to show a card, not to hold places: their invitations stay PENDING and
    // never book a visit, which is also what keeps the branch the seed fills to capacity untouched.
    const unbooked = 'ownRnd' in plan;
    const brand = brandRows.find((row) => row.name === plan.brand);
    if (!brand) throw new Error(`no seeded brand ${plan.brand}`);
    const branchId = brand.branchIds[0];
    const [branch] = await db.select().from(schema.branches).where(sql`${schema.branches.id} = ${branchId}`);
    const [campaign] = await db
      .insert(schema.campaigns)
      .values({
        brandId: brand.id,
        // The city in the name always matches the branch, so the currency shown with it is right.
        name: `${plan.name} - ${branch.city ?? branch.countryCode}`,
        status: plan.status,
        startsOn: isoDay(dayOffset('startsInDays' in plan ? plan.startsInDays : -20 + index)),
        // A campaign marked completed cannot still be running: a closed campaign with a future end
        // date is a state the product never produces.
        endsOn: isoDay(dayOffset(plan.status === 'COMPLETED' ? -2 : 10 + index)),
        currency: branch.currency,
        budget: plan.budget,
        brief: plan.brief,
        landingUrl: brandSite(brand.name),
      })
      .returning();
    await db.insert(schema.campaignBranches).values({ campaignId: campaign.id, branchId });
    await db
      .insert(schema.campaignTypes)
      .values(plan.types.map((type) => ({ campaignId: campaign.id, type })))
      .onConflictDoNothing();
    if (unbooked) cardStateCampaignIds.add(campaign.id);

    const inviteCount = Math.min(unbooked ? 20 : between(planRnd, 10, 18), influencers.length);
    // The first eight influencers are the demo logins, so they always get invitations.
    const chosen = new Set<number>();
    for (let i = 0; i < Math.min(8, influencers.length); i += 1) chosen.add(i);
    for (let attempt = 0; chosen.size < inviteCount && attempt < influencers.length * 20; attempt += 1) {
      chosen.add(between(planRnd, 0, influencers.length - 1));
    }

    const invites = [...chosen].map((idx, position) => {
      // The demo logins sit at positions 0-7, so the first three get an actionable offer.
      const demoStatuses = ['PENDING', 'ACCEPTED', 'VISIT_BOOKED'] as const;
      const demoRevision = idx === 0 && demoRevisionPlan === index && !demoRevisionTaken;
      if (demoRevision) demoRevisionTaken = true;
      const demoBooked = idx === 0 && demoBookedPlan === index && !demoRevision;
      const status = demoRevision
        ? 'CONTENT_SUBMITTED'
        : demoBooked
          ? 'VISIT_BOOKED'
          : plan.status === 'COMPLETED'
          ? 'COMPLETED'
          : position < demoStatuses.length
            ? demoStatuses[position]
            : invitationStatuses[position % invitationStatuses.length];
      const booked = !unbooked && ['VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'COMPLETED'].includes(status);
      // Some visits are behind us and some ahead, so both states exist in the demo.
      // A visit is booked inside the branch's visit window (16:00 to 19:00, end exclusive), so a
      // seeded visit never sits at the boundary the booking rule refuses.
      // The visit is written on the branch's own clock, inside the 16:00-19:00 window it publishes,
      // so a seeded visit can never sit outside the window a new booking is held to.
      const visitCountry = branchCountry.get(branchId);
      const visitAt =
        booked && visitCountry
          ? instantInZone({
              countryCode: visitCountry,
              daysFromNow: visitDayOffset(planRnd, visitCountry, demoRevision || plan.status === 'COMPLETED' ? 'past' : demoBooked ? 'ahead' : 'any'),
              hour: between(planRnd, 16, 18),
            })
          : null;
      // The status follows the visit date; it is never seeded as an independent claim. The one
      // exception is the demo revision, whose invitation sits past check-in by construction.
      const finalStatus = demoRevision ? 'CONTENT_SUBMITTED' : visitAt ? statusForVisit(visitAt, new Date()) : unbooked ? 'PENDING' : status;
      return {
        campaignId: campaign.id,
        influencerId: influencers[idx].id,
        branchId,
        status: agreementForLegacy(finalStatus) as never,
        executionStatus: executionForLegacy(finalStatus) as never,
        offerNet: 8500,
        // Each invitation expires on its own campaign's clock, so a card's countdown matches the dates it shows.
        // The deadline is the end of a day on the branch's clock, the way the campaign service writes
        // it. A bare midnight UTC here read as two in the morning in Cairo, which is a different day.
        expiresAt: endOfDayInZone(visitCountry ?? null, status === 'EXPIRED' ? -1 : 2 + index),
        visitAt,
        qrToken: booked ? `qr-${campaign.id.slice(0, 8)}-${position}` : null,
        couponCode: booked ? `ZM-${campaign.id.slice(0, 4).toUpperCase()}${position}` : null,
        trackingCode: booked ? `trk-${campaign.id.slice(0, 8)}-${position}` : null,
        checkedInAt: ['CHECKED_IN', 'CONTENT_SUBMITTED', 'COMPLETED'].includes(status) ? dayOffset(0) : null,
      };
    });
    const insertedInvites = await db.insert(schema.invitations).values(invites).onConflictDoNothing().returning();

    const coverageRows = insertedInvites
      .filter((i) => ['CHECKED_IN', 'CONTENT_SUBMITTED', 'CONTENT_APPROVED'].includes(i.executionStatus))
      .flatMap((invitation) => {
        // A closed campaign cannot leave a coverage undecided. The demo revision is the one row that
        // has to be undecided: it is the state the workspace's step 2 chip shows.
        const revision =
          invitation.influencerId === influencers[0]?.id && invitation.executionStatus === 'CONTENT_SUBMITTED';
        // The pending coverage the console moderates is seeded on purpose rather than left to a roll. It used to
        // also require the invitation to have reached CONTENT_SUBMITTED, which depended on a visit landing in the
        // past: after midnight the queue came up empty and four admin tests failed with it. Any submitted
        // coverage on the demo campaign can be the one still waiting, so the row is chosen here and says so.
        const demoPending = !revision && !demoPendingTaken && index === demoPendingPlan;
        if (demoPending) demoPendingTaken = true;
        const status: CoverageStatus = revision
          ? 'REVISION_REQUESTED'
          : demoPending
            ? 'PENDING'
            : coverageStatusFor(plan.status, planRnd());
        const platform = pick(planRnd, PLATFORMS);
        const format = pick(planRnd, ['POST', 'STORY', 'REEL', 'VIDEO']);
        return [
          {
            invitationId: invitation.id,
            platform: platform,
            format,
            deliverableKey: `${platform}:${format}`,
            url: coverageUrlFor(platform, planRnd),
            status: status as never,
            // A coverage nobody has decided yet carries no reviewer's note; the box is empty for them to write in.
            feedback: status === 'APPROVED' || status === 'PENDING' ? null : 'عدّل الوصف ووسم العلامة والفرع ثم أعد الإرسال.',
            reviewedAt: status === 'PENDING' ? null : new Date(),
          },
        ];
      });
    // The console moderates the PENDING queue, and the queue route defaults to that status. So the demo has to hold
    // one whatever the rolls said: a demo whose moderation queue is empty is a screen with nothing on it, and four
    // admin tests that assert on that screen's shape go red for a reason nobody can see from the test.
    if (coverageRows.length > 0 && !coverageRows.some((row) => row.status === 'PENDING')) {
      const first = coverageRows.find((row) => row.status !== 'REVISION_REQUESTED') ?? coverageRows[0];
      first.status = 'PENDING' as never;
      first.reviewedAt = null;
      first.feedback = null;
    }
    if (coverageRows.length) await db.insert(schema.coverages).values(coverageRows);

    // Every row the seed writes says DEMO, because it is one: a demo campaign's history, invented with a trend so
    // the report screen has something to draw. The label is stated here rather than defaulted in the schema, so a
    // writer that forgets it leaves an unknown row instead of a row that quietly claims to be a measurement.
    const metricRows = Array.from({ length: 14 }, (_, d) => ({
      campaignId: campaign.id,
      day: isoDay(dayOffset(-13 + d)),
      reach: between(planRnd, 2000, 45000),
      clicks: between(planRnd, 40, 1800),
      couponRedemptions: between(planRnd, 0, 60),
      visits: between(planRnd, 0, 45),
      source: 'DEMO' as const,
    }));
    await db.insert(schema.campaignDailyMetrics).values(metricRows).onConflictDoNothing();

    // Both ends carry the same account set, because the demo's growth figure has to be a comparison of like for
    // like: a pair whose coverage differs is reported as incomparable rather than subtracted.
    const snapshotAccounts = await db
      .select({ id: schema.organizationAccounts.id })
      .from(schema.organizationAccounts)
      .innerJoin(schema.brands, eq(schema.brands.organizationId, schema.organizationAccounts.organizationId))
      .where(eq(schema.brands.id, campaign.brandId));
    const orgAccountIds = snapshotAccounts.map((account) => account.id);
    await db.insert(schema.brandSnapshots).values([
      { campaignId: campaign.id, kind: 'BEFORE', followers: between(planRnd, 40000, 90000), accountIds: orgAccountIds, capturedAt: dayOffset(-21) },
      { campaignId: campaign.id, kind: 'AFTER', followers: between(planRnd, 91000, 140000), accountIds: orgAccountIds, capturedAt: dayOffset(-1) },
    ]);
  }

  // Bookings are held against visit windows, so the demo must not ship a window that is already
  // over capacity. Every seeded visit inside a window raises that window's cap to the visits it
  // holds plus one free place: the data then obeys the rule a new booking is held to, and the demo
  // still has something to book. A window that is exactly full makes every slot read "ممتلئ" and
  // leaves nothing to demonstrate.
  const windows = await db.select().from(schema.visitWindows);
  const bookedInvites = await db
    .select({
      visitAt: schema.invitations.visitAt,
      branchId: schema.invitations.branchId,
      executionStatus: schema.invitations.executionStatus,
    })
    .from(schema.invitations);
  // Capacity is held per window per date, the way bookVisit counts it, so the seed counts the same
  // way: the peak of a single day, not the total across the week, which would leave every day
  // looking half empty and no window ever full.
  const occupancy = new Map<string, Map<string, number>>();
  for (const invitation of bookedInvites) {
    if (!invitation.visitAt || !invitation.branchId) continue;
    if (!OCCUPIED_EXECUTION.includes(invitation.executionStatus)) continue;
    const country = branchCountry.get(invitation.branchId);
    if (!country) continue;
    const slot = zonedVisitSlot(country, new Date(invitation.visitAt));
    const match = windows.find(
      (w) => w.branchId === invitation.branchId && w.dayOfWeek === slot.dayOfWeek && asHHMM(w.startsAt) <= slot.hhmm && slot.hhmm < asHHMM(w.endsAt),
    );
    if (!match) continue;
    const byDate = occupancy.get(match.id) ?? new Map<string, number>();
    byDate.set(slot.dateKey, (byDate.get(slot.dateKey) ?? 0) + 1);
    occupancy.set(match.id, byDate);
  }
  // One window per branch ships exactly full, where its busiest day falls inside the picker's
  // seven-day horizon, and the rest leave two places, so the demo shows both states the picker has
  // to handle: a slot that can be taken and a window that says it is full.
  const byBranch = new Map<string, string[]>();
  for (const id of occupancy.keys()) {
    const window = windows.find((w) => w.id === id);
    if (window) byBranch.set(window.branchId, [...(byBranch.get(window.branchId) ?? []), id]);
  }
  // The picker lists the branch's next seven days and nothing else, so "exactly full" only means
  // something if the busy day sits inside that horizon. A full day in the past is a state no
  // screen can show, which is how the first version of this shipped with zero full slots.
  const horizonKeys = (branchId: string): Set<string> => {
    const country = branchCountry.get(branchId);
    if (!country) return new Set();
    return new Set(Array.from({ length: 7 }, (_, i) => zonedVisitSlot(country, new Date(Date.now() + (i + 1) * 86_400_000)).dateKey));
  };
  const fullByBranch = new Map<string, string>();
  for (const [branchId, ids] of byBranch) {
    const horizon = horizonKeys(branchId);
    const peakVisible = (id: string) =>
      Math.max(0, ...[...(occupancy.get(id) ?? new Map<string, number>())].filter(([date]) => horizon.has(date)).map(([, count]) => count));
    // The full window is the one whose busiest day both sits in the horizon and is the window's own
    // peak, so capacity = peak leaves that day exactly full and no other day over capacity.
    const ordered = ids.sort((a, b) => {
      const visible = peakVisible(b) - peakVisible(a);
      if (visible !== 0) return visible;
      return (windows.find((w) => w.id === a)?.dayOfWeek ?? 0) - (windows.find((w) => w.id === b)?.dayOfWeek ?? 0);
    });
    const full = ordered.find((id) => peakVisible(id) > 0);
    if (full) fullByBranch.set(branchId, full);
    for (const id of ordered) {
      const window = windows.find((w) => w.id === id);
      if (!window) continue;
      // Only days that can still be booked set a window's size: a place held for a day that has
      // passed is history, and counting it inflates capacity until no visible day is exactly full.
      const taken = peakVisible(id);
      const capacity = id === full ? taken : Math.max(window.maxVisitors, taken + 2);
      if (capacity !== window.maxVisitors) {
        await db.update(schema.visitWindows).set({ maxVisitors: capacity }).where(eq(schema.visitWindows.id, id));
      }
    }
  }

  // One branch ships with nothing left to book, so the picker's "every slot is full" state is
  // reachable in the demo instead of existing only in the component. Each of its windows needs a
  // visit on the one day the picker lists for that weekday; the branch is filled from its own
  // invitations, and capacity follows the visits, so the data still obeys the booking rule.
  const BOOKED = OCCUPIED_EXECUTION;
  // The demo account has to be able to walk into that state, so the filled branch is one where it
  // holds an invitation with no visit yet: a branch whose own invitations are all booked shows the
  // visits tab, never the picker, and the notice would be unreachable again.
  const demoInfluencer = influencers[0]?.id;
  const closedCampaigns = new Set(
    (await db.select({ id: schema.campaigns.id, status: schema.campaigns.status }).from(schema.campaigns))
      .filter((row) => row.status === 'COMPLETED')
      .map((row) => row.id),
  );
  const usable = new Map<string, { id: string; visitAt: Date | null; executionStatus: string; influencerId: string }[]>();
  for (const row of await db
    .select({
      id: schema.invitations.id,
      visitAt: schema.invitations.visitAt,
      status: schema.invitations.status,
      executionStatus: schema.invitations.executionStatus,
      branchId: schema.invitations.branchId,
      influencerId: schema.invitations.influencerId,
      campaignId: schema.invitations.campaignId,
    })
    .from(schema.invitations)) {
    if (!row.branchId) continue;
    // A closed campaign cannot take a new visit, so filling a branch must leave its history alone.
    if (closedCampaigns.has(row.campaignId)) continue;
    // A card-state campaign never books: seating one of its invitations would replace the very state
    // it was added for, and it would do it silently, on whichever branch the fill happens to pick.
    if (cardStateCampaignIds.has(row.campaignId)) continue;
    if (['DECLINED', 'EXPIRED', 'CANCELED'].includes(row.status)) continue;
    usable.set(row.branchId, [
      ...(usable.get(row.branchId) ?? []),
      { id: row.id, visitAt: row.visitAt, executionStatus: row.executionStatus, influencerId: row.influencerId },
    ]);
  }
  const openForDemo = (rows: { executionStatus: string; influencerId: string }[]) =>
    rows.some((row) => row.influencerId === demoInfluencer && !BOOKED.includes(row.executionStatus));
  const fillable = [...usable.entries()]
    .map(([branchId, rows]) => ({ branchId, rows, windows: windows.filter((w) => w.branchId === branchId).sort((a, b) => a.dayOfWeek - b.dayOfWeek) }))
    .filter((candidate) => candidate.windows.length > 0 && candidate.rows.length > candidate.windows.length)
    .sort((a, b) => Number(openForDemo(b.rows)) - Number(openForDemo(a.rows)) || b.rows.length - a.rows.length)[0];
  if (fillable) {
    const country = branchCountry.get(fillable.branchId);
    const dayByWeekday = new Map<number, number>();
    for (let offset = 1; offset <= 7 && country; offset += 1) {
      const slot = zonedVisitSlot(country, new Date(Date.now() + offset * 86_400_000));
      if (!dayByWeekday.has(slot.dayOfWeek)) dayByWeekday.set(slot.dayOfWeek, offset);
    }
    const taken = new Map<string, number>();
    let index = 0;
    for (const row of fillable.rows) {
      // The demo account's unbooked invitation is left alone: that is the card that still opens the
      // picker on a branch with nothing left to book.
      if (row.influencerId === demoInfluencer && !BOOKED.includes(row.executionStatus)) continue;
      // A row that already carries a visit keeps it: filling a branch seats invitations that have no
      // visit yet, and must not rewrite a visit that has already happened and been submitted.
      if (row.visitAt) continue;
      // Round-robin, so the filled branch looks like a branch with a busy week rather than one
      // impossible day.
      const window = fillable.windows[index % fillable.windows.length];
      const offset = country ? dayByWeekday.get(window.dayOfWeek) : undefined;
      if (offset === undefined) continue;
      index += 1;
      const seated = taken.get(window.id) ?? 0;
      await db
        .update(schema.invitations)
        .set({
          visitAt: instantInZone({ countryCode: country as string, daysFromNow: offset, hour: 16 + (seated % 3) }),
          // Seating an invitation is an agreement that then books: both axes move, so the row never
          // reads as a booked visit nobody agreed to.
          status: 'COMPLETED',
          executionStatus: 'BOOKED',
          qrToken: `qr-${row.id.slice(0, 8)}`,
        })
        .where(eq(schema.invitations.id, row.id));
      taken.set(window.id, seated + 1);
    }
    // Capacity is what that window's one visible day actually holds: the seats this pass placed
    // plus any visit the seed had already put there. Counting only the new seats set a window that
    // already held a visit to a capacity below its own occupancy, so the day stopped reading as
    // exactly full and the picker's all-full notice lost its branch as the date rolled over.
    const seatedThere = await db
      .select({ visitAt: schema.invitations.visitAt })
      .from(schema.invitations)
      .where(eq(schema.invitations.branchId, fillable.branchId));
    for (const window of fillable.windows) {
      const offset = country ? dayByWeekday.get(window.dayOfWeek) : undefined;
      if (offset === undefined) continue;
      const visible = zonedVisitSlot(country as string, instantInZone({ countryCode: country as string, daysFromNow: offset, hour: 16 }));
      const count = seatedThere.filter((row) => {
        if (!row.visitAt) return false;
        const slot = zonedVisitSlot(country as string, new Date(row.visitAt));
        return slot.dateKey === visible.dateKey && asHHMM(window.startsAt) <= slot.hhmm && slot.hhmm < asHHMM(window.endsAt);
      }).length;
      // Written unconditionally: `windows` was read before the loop above changed it, so comparing
      // against window.maxVisitors here compares against a value that may no longer be stored.
      if (count > 0) {
        await db.update(schema.visitWindows).set({ maxVisitors: count }).where(eq(schema.visitWindows.id, window.id));
      }
    }
  }

  // The picker shows two states and the demo has to hold both at any hour: a day that is exactly full,
  // and a day that still has a place. The filled branch above is full by construction. The bookable day
  // used to be left to whichever seeded visit happened to still be ahead of us, and it disappeared as
  // the zone day rolled over, so it is guaranteed here instead: one invitation on another branch is
  // seated inside the same rolling seven-day horizon, in that branch's own zone, on a window that is
  // not that branch's full one, and its window keeps a place free.
  const bookableRow = (row: { influencerId: string; executionStatus: string; visitAt: Date | null }) =>
    !row.visitAt && !(row.influencerId === demoInfluencer && !BOOKED.includes(row.executionStatus));
  const bookable = [...usable.entries()]
    .filter(([branchId]) => branchId !== fillable?.branchId)
    .map(([branchId, rows]) => ({
      branchId,
      rows,
      windows: windows
        .filter((w) => w.branchId === branchId && w.id !== fullByBranch.get(branchId))
        .sort((a, b) => a.dayOfWeek - b.dayOfWeek),
    }))
    .find((candidate) => candidate.windows.length > 0 && candidate.rows.some(bookableRow));
  const bookableCountry = bookable ? branchCountry.get(bookable.branchId) : undefined;
  if (bookable && bookableCountry) {
    const row = bookable.rows.find(bookableRow);
    let seat: { offset: number; windowId: string } | undefined;
    for (let offset = 1; offset <= 7 && !seat; offset += 1) {
      const { dayOfWeek } = zonedVisitSlot(bookableCountry, instantInZone({ countryCode: bookableCountry, daysFromNow: offset, hour: 17 }));
      const window = bookable.windows.find((w) => w.dayOfWeek === dayOfWeek);
      if (window) seat = { offset, windowId: window.id };
    }
    if (row && seat) {
      await db
        .update(schema.invitations)
        .set({
          visitAt: instantInZone({ countryCode: bookableCountry, daysFromNow: seat.offset, hour: 17 }),
          status: 'COMPLETED',
          executionStatus: 'BOOKED',
          qrToken: `qr-${row.id.slice(0, 8)}`,
        })
        .where(eq(schema.invitations.id, row.id));
      const [stored] = await db
        .select({ maxVisitors: schema.visitWindows.maxVisitors })
        .from(schema.visitWindows)
        .where(eq(schema.visitWindows.id, seat.windowId));
      // Two places against the one visit seated here: that day reads as bookable, and the window still
      // ships no day over capacity.
      const capacity = Math.max(stored?.maxVisitors ?? 1, 2);
      if (capacity !== stored?.maxVisitors) {
        await db.update(schema.visitWindows).set({ maxVisitors: capacity }).where(eq(schema.visitWindows.id, seat.windowId));
      }
    }
  }

  // The push-delivery screen reads these two tables, and an empty screen is honest but reads as a
  // feature that never ran. One accepted delivery per platform makes it read as what it is.
  //
  // The tokens are test values and cannot reach a device: each carries the TEST marker and the
  // platform name, so anyone who finds one in a database knows where it came from, and nothing in the
  // seed ever sends a push - these rows are the record of a send, not a send. The provider message id
  // is a test id for the same reason. Idempotent like the rest of the seed: a second run must not add
  // a second pair, so the block runs only while the screen is empty.
  const [pushOwner] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, 'influencer1@example.com'));
  const [alreadyDelivered] = await db.select({ id: schema.pushDeliveries.id }).from(schema.pushDeliveries).limit(1);
  if (options.demoPush !== false && pushOwner && !alreadyDelivered) {
    const demoDevices = [
      { platform: 'ANDROID' as const, token: 'TEST-FCM-ANDROID-0000-not-a-real-token', messageId: 'test-projects/zmarketeer-demo/messages/android-0' },
      { platform: 'IOS' as const, token: 'TEST-APNS-IOS-0000-not-a-real-token', messageId: 'test-projects/zmarketeer-demo/messages/ios-0' },
    ];
    for (const device of demoDevices) {
      const [stored] = await db
        .insert(schema.deviceTokens)
        .values({ userId: pushOwner.id, platform: device.platform, token: device.token, appVersion: 'demo' })
        .onConflictDoNothing()
        .returning();
      if (!stored) continue;
      await db.insert(schema.pushDeliveries).values({
        userId: pushOwner.id,
        deviceId: stored.id,
        platform: device.platform,
        status: 'SENT',
        providerMessageId: device.messageId,
      });
    }
  }

  await seedCmsDefaults(db);

  return {
    countries: 2,
    // Stable handles for tests: index order is the insertion order above, so a
    // seed-language change never breaks a lookup.
    brandIds: brandRows.map((row) => row.id),
    advertisers: brandRows.length,
    influencers: influencers.length,
    accounts: accounts.length,
    campaigns: campaignPlans.length,
    adminId: admin.id,
    passwordSource: SEED_PASSWORD_ENV,
  };
}