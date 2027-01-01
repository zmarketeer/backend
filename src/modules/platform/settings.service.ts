import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { IBAN_SHAPE, ibanChecksumOk, instapayShapeOk, normalizeIban } from '../wallet/wallet.schema.js';
import { DB, schema, type Db } from '../../db/db.js';
import { CATEGORIES, CONTENT_PROFILES, DISCOVERY_SORTS, GENDERS, PLATFORMS, matrixSchema, taxonomySchema } from './settings-shapes.js';

/**
 * The hard ceiling on any upload, in megabytes, whatever the setting says.
 *
 * It exists so the request body's own guard (multer's fileSize, fixed when the route is built) can be
 * generous enough never to refuse a limit an operator raised, while the setting stays the number that
 * decides. The schema above refuses anything above it, so a setting can never exceed what the route
 * will accept.
 */
export const MAX_UPLOAD_MB_CEILING = 500;

/**
 * The hard ceiling on one chat message, whatever the setting says.
 *
 * The zod schema for a message is built once, when the module loads, so it cannot read a stored number.
 * It refuses anything above this, and the send path refuses above the setting with a sentence that names
 * the current number - the same shape the upload ceiling already uses.
 */
export const CHAT_MESSAGE_CEILING = 10_000;

/** The wallet's three page-and-policy numbers, in one place so the schema default and the seed agree. */
const WALLET_LIMITS = { historyLimit: 100, queueLimit: 200, savedDestinations: 10 };

export const tierSchema = z.object({
  // Eight characters, the same ceiling the admin patch enforces on an influencer's tier. Two limits for
  // one field meant the console's form was the only thing refusing a name the settings endpoint took.
  name: z.string().min(1).max(8),
  // A tier is campaigns, followers and engagement. The credibility floor is gone with the score it
  // measured: a band that no number can move is a control that looks like it works.
  minFollowers: z.number().int().min(0),
  minEngagementRate: z.number().min(0).max(100),
});

/** The platform whose band list a platform without one of its own reads. */
export const DEFAULT_BAND_PLATFORM = 'INSTAGRAM';

const followerBandSchema = z.object({
  name: z.string().min(1),
  labelAr: z.string().min(1),
  minFollowers: z.number().int().min(0),
  maxFollowers: z.number().int().min(1).nullable(),
  sortOrder: z.number().int().min(0),
});

/** One platform's bands: ordered, non-overlapping, and each ending above where it starts. */
const followerBandList = z
  .array(followerBandSchema)
  .min(1)
  .refine((rows) => rows.every((r) => r.maxFollowers === null || r.maxFollowers > r.minFollowers), 'A band must end above where it starts')
  .refine((rows) => new Set(rows.map((r) => r.name)).size === rows.length, 'Duplicate band name')
  .refine((rows) => {
    const sorted = [...rows].sort((a, b) => a.minFollowers - b.minFollowers);
    return sorted.every((row, i) => i === 0 || row.minFollowers > (sorted[i - 1].maxFollowers ?? Infinity) - 1);
  }, 'Bands may not overlap');

export type FollowerBand = z.infer<typeof followerBandSchema>;

/**
 * The bands a platform's profiles are measured against: its own, or Instagram's where it has none.
 *
 * One function so the rule cannot be answered two ways in two places - the same reason the operating zone is one
 * function. A platform key that is absent is inheritance, not an empty list: a band list that came back empty
 * would make every profile on that platform band-less without anyone choosing it.
 */
export function bandsForPlatform(bands: Record<string, FollowerBand[]>, platform: string | null | undefined): FollowerBand[] {
  return bands[platform ?? ''] ?? bands[DEFAULT_BAND_PLATFORM] ?? [];
}

export const settingsSchemas = {
  tiers: z.array(tierSchema).min(1).refine((rows) => new Set(rows.map((r) => r.name)).size === rows.length, 'Duplicate tier name'),
  features: z.object({ chat: z.boolean(), supportTicketSystem: z.boolean(), supportContactUrl: z.string().url().nullable() }),
  discovery: z.object({ pageSize: z.number().int().min(1).max(100), defaultSort: z.enum(DISCOVERY_SORTS) }),
  matrix: matrixSchema,
  taxonomies: taxonomySchema,
  // The platform's fee, in basis points, and the account brands transfer to. A null rate means the
  // fee is not configured, and nothing may show a total until it is.
  // The follower bands a profile's الفئة comes from, per platform. Admin-editable like the commission rate,
  // so the boundaries can move without a deploy. maxFollowers null means the band is open-ended.
  //
  // Per platform because the frame asks for it and because follower size means different things on Instagram
  // and TikTok: 100,000 followers is a large account on one and an ordinary one on the other. A platform with no
  // list of its own reads Instagram's - that fallback is deliberate, so a band shown on a TikTok profile means
  // "inherited", not "not configured".
  //
  // A stored value that is a bare list is the shape this setting had before it was per platform, and it is read
  // as Instagram's list: every stored value keeps working, and nothing has to be migrated for a screen to draw.
  followerBands: z
    .union([followerBandList, z.record(z.string().min(1), followerBandList)])
    .transform((value) => (Array.isArray(value) ? { [DEFAULT_BAND_PLATFORM]: value } : value)),
  // The fixed list behind the brand's sector. Codes are Latin and stable, labels are what a person
  // reads; a brand stores the code so a filter chip can never be a typo.
  industries: z
    .array(z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]*$/), labelAr: z.string().min(1) }))
    .min(1)
    .refine((rows) => new Set(rows.map((r) => r.code)).size === rows.length, 'Duplicate industry code'),
  /**
   * Where a brand sends money, per method.
   *
   * `bank` was the only destination the platform ever held, which meant the pay panel could offer four methods and
   * tell a brand where to send for exactly one of them. `instapay` and `wallets` are the other two that need a
   * receiving account; the fourth method is the brand's own wallet balance and needs none.
   *
   * All three start empty and stay empty until the admin fills them in the console: a placeholder IBAN or a made-up
   * wallet number on a live payment screen is worse than an empty field, and these are the platform's own receiving
   * details. Empty is the state that means "this method is not available yet", and both the top-up route and the
   * payment summary say so rather than drawing a destination block with nothing in it.
   *
   * NOT to be confused with `withdrawals.instapayAddress` and `withdrawals.walletPhone`. Those are an influencer's
   * payout destinations - where the platform sends money to her - and reusing them here would point a brand's
   * transfer instructions at the platform's own payout account. Different direction, different owner, different
   * column.
   */
  billing: z
    .object({
      feeRateBp: z.number().int().min(0).max(10_000).nullable(),
      bank: z.object({ bankName: z.string(), accountName: z.string(), iban: z.string() }),
      instapay: z.string().default(''),
      wallets: z
        .array(z.object({ provider: z.enum(['VODAFONE_CASH', 'ORANGE_CASH', 'ETISALAT_CASH', 'WE_PAY', 'BANK_WALLET']), number: z.string().min(1) }))
        .default([]),
    })
    /**
     * Where a brand sends its money is either empty or a whole, valid destination.
     *
     * The panel draws whatever is stored here, and the top-up terms offer `BANK_TRANSFER` as soon as the IBAN field
     * has anything in it - so a typo, a half-filled block or a made-up account becomes a destination a brand is told
     * to transfer to, and nothing downstream would notice. Empty stays allowed: it is the state that means "this
     * method is not available yet". What is refused is the in-between.
     */
    .superRefine((billing, ctx) => {
      const bank = billing.bank;
      const anyBankField = Boolean(bank.bankName.trim() || bank.accountName.trim() || bank.iban.trim());
      if (anyBankField && !(bank.bankName.trim() && bank.accountName.trim() && bank.iban.trim())) {
        ctx.addIssue({ code: 'custom', path: ['bank'], message: 'حساب التحويل لازم يكون كامل: اسم البنك، واسم صاحب الحساب، والآيبان' });
        return;
      }
      if (bank.iban.trim() && !IBAN_SHAPE.test(normalizeIban(bank.iban))) {
        ctx.addIssue({ code: 'custom', path: ['bank', 'iban'], message: 'رقم الآيبان مش مكتمل: حرفين الدولة، وبعدهم الأرقام، من غير مسافات' });
        return;
      }
      if (bank.iban.trim() && !ibanChecksumOk(normalizeIban(bank.iban))) {
        ctx.addIssue({ code: 'custom', path: ['bank', 'iban'], message: 'رقم الآيبان مش متطابق، فيه خانة غلط. راجعه من البنك.' });
        return;
      }
      if (billing.instapay.trim() && !instapayShapeOk(billing.instapay.trim())) {
        ctx.addIssue({ code: 'custom', path: ['instapay'], message: 'عنوان إنستاباي مش صحيح: لازم @ وبعده حاجة، من غير مسافات' });
      }
    }),
  // How long a brand's invitation stays valid by default, in hours. The brand may shorten it per
  // invitation down to an hour; this is the number the panel starts at, and the one an invitation gets
  // when the brand leaves the field out. A setting rather than a constant, so the window can move
  // without a deploy, and never above the ceiling the invitation rule enforces.
  invitations: z.object({ defaultValidityHours: z.number().int().min(1).max(48) }),
  // The floor on a withdrawal request, in the platform's own unit, editable in the console so it can
  // move without a deploy. One number rather than one per currency: the platform pays in the campaign's
  // currency and has one policy, and a per-currency table would be a promise nobody asked for.
  wallet: z.object({
    minimumWithdrawal: z.number().int().min(0),
    // How far back her ledger is read, how far back the console's withdrawal queue is read, and how many
    // payout destinations she may keep. Three page-and-policy numbers that used to be constants.
    // Defaulted rather than required: a wallet row stored before these existed must still parse, or the
    // wallet would 500 on the deploy that added them.
    historyLimit: z.number().int().min(1).max(1000).default(WALLET_LIMITS.historyLimit),
    queueLimit: z.number().int().min(1).max(1000).default(WALLET_LIMITS.queueLimit),
    savedDestinations: z.number().int().min(1).max(50).default(WALLET_LIMITS.savedDestinations),
  }),
  // How long a password-reset link lives, in minutes. A password sitting in a mailbox: shorter is
  // safer, longer is friendlier, and which one the platform wants is a policy call rather than a
  // constant in the file. The mail, the link's expiry and the sentence on two screens all read it.
  // The reset link's life. Capped at the hour the product promises: the auth service reads this for the number the
  // page shows and refuses to go past the cap, so a value saved here can shorten a link and never lengthen it.
  auth: z.object({ passwordResetMinutes: z.number().int().min(5).max(60) }),
  // Self-serve wallet top-ups. Two numbers the platform owns and neither of them is settled yet, so both are
  // settings with a recommended default behind them rather than constants: the floor under one top-up, and how
  // long a submitted top-up may sit before the console marks it stale. Stale is a flag, not a state - money that
  // arrived does not stop being real because a clock passed, so a person still decides.
  walletTopup: z.object({
    minimumAmount: z.number().int().min(0).default(1000),
    // What the floor is denominated in. The platform receives into Egyptian rails and its own refusal has always
    // said EGP; the field exists so the number and its unit are stated in one place a client can read, rather than
    // being inferred from a sentence. Defaulted, because a row stored before the field existed must still parse.
    currency: z.string().trim().toUpperCase().length(3).default('EGP'),
    staleAfterHours: z.number().int().min(1).max(720).default(48),
  }),
  // The ceilings on one uploaded file, in megabytes. Two numbers rather than one because they bound
  // two different things: a document that passes through the API, and an attachment a phone sends
  // straight to storage. Both are policies an operator should be able to move without a deploy.
  // The three surfaces' addresses. A mail links into one of them, so the host in a message is a
  // product figure, not a deploy constant. The env var still wins when it is set, which is the way
  // back in if a stored value is wrong: a console that cannot reach itself cannot fix itself.
  urls: z.object({
    webApp: z.string().url(),
    mobileApp: z.string().url(),
    adminApp: z.string().url(),
  }),
  // How long a booked visit may stay unsubmitted after its branch's day ends before it becomes a
  // no-show. Zero reproduces the rule as it stands: the day ends, and the visit is a no-show from that
  // moment. It exists so a grace period is a number rather than a deploy, not because one is wanted.
  visits: z.object({ noShowGraceHours: z.number().int().min(0).max(720) }),
  // What the notification stream keeps: how far back it reads, and how many rows one page returns.
  notifications: z.object({
    retentionDays: z.number().int().min(1).max(3650),
    newest: z.number().int().min(1).max(1000),
  }),
  // How long a link the API signs stays good, and how long an upload ticket does. Both are security
  // controls as much as convenience: the ceiling is an hour, so a person can shorten them freely and
  // lengthen them only to something defensible - a link that outlives a review session is a link that
  // gets pasted into a chat.
  storage: z.object({
    downloadLinkSeconds: z.number().int().min(30).max(3600).default(300),
    uploadTicketSeconds: z.number().int().min(60).max(3600).default(900),
  }),
  // One page size for the two lists that actually render it: the campaign list and the audit log.
  // Discovery keeps its own because it is a browse surface with a filter bar, not a table. The report
  // endpoint reads this number for its top-influencer rows too, but nothing draws a leaderboard yet, so
  // no hint may promise one.
  lists: z.object({ pageSize: z.number().int().min(5).max(100).default(20) }),
  // How long an influencer waits before she may ask for verification again after a rejection.
  influencers: z.object({ verificationCooldownDays: z.number().int().min(0).max(365).default(7) }),
  // How long an invitation to a teammate stays good.
  team: z.object({ inviteTtlDays: z.number().int().min(1).max(30).default(7) }),
  // The longest message a chat may carry. The schema's ceiling is the hard one; this is the number the
  // send path enforces and names in its refusal.
  chat: z.object({ messageMaxLength: z.number().int().min(1).max(CHAT_MESSAGE_CEILING).default(2000) }),
  uploads: z.object({
    maxUploadMb: z.number().int().min(1).max(MAX_UPLOAD_MB_CEILING),
    chatAttachmentMaxMb: z.number().int().min(1).max(MAX_UPLOAD_MB_CEILING),
  }),
  // The login code: how it is delivered, and how it behaves. The channel order is the user's (WhatsApp, then
  // email, then SMS) and lives in the dispatcher, not here; what is here is which channels the console has
  // switched on. A channel that is on but has no credentials in this deployment still cannot send, and the
  // dispatcher refuses rather than falling back - so the console can be wrong about a channel being
  // available, but the platform never claims a code was sent when it was not.
  otp: z
    .object({
      codeLength: z.number().int().min(4).max(8),
      lifetimeMinutes: z.number().int().min(1).max(60),
      maxAttempts: z.number().int().min(1).max(20),
      resendWaitSeconds: z.number().int().min(0).max(3600),
      channels: z.object({
        whatsapp: z.object({ enabled: z.boolean() }),
        email: z.object({ enabled: z.boolean() }),
        sms: z.object({ enabled: z.boolean() }),
      }),
    })
    // Switching every channel off locks everyone out, including the admin who would switch one back on,
    // so the write itself is refused. A channel left on without credentials in this deployment is a
    // different matter: it passes here and the dispatcher refuses at send time, which is why the console
    // can be wrong about availability but the platform never claims a code went out when it did not.
    .refine((otp) => otp.channels.whatsapp.enabled || otp.channels.email.enabled || otp.channels.sms.enabled, {
      message: 'At least one channel has to stay on, or nobody could sign in to switch one back on.',
      path: ['channels'],
    }),
} as const;

export type SettingKey = keyof typeof settingsSchemas;

export const DEFAULT_SETTINGS = {
  tiers: [
    { name: 'A', minFollowers: 100000, minEngagementRate: 3 },
    { name: 'B', minFollowers: 25000, minEngagementRate: 2 },
    { name: 'C', minFollowers: 0, minEngagementRate: 0 },
  ],
  features: { chat: false, supportTicketSystem: false, supportContactUrl: null },
  discovery: { pageSize: 20, defaultSort: 'RECOMMENDED' },
  matrix: {
    countries: [
      { code: 'EG', platforms: [...PLATFORMS] },
      { code: 'SA', platforms: [...PLATFORMS] },
    ],
  },
  taxonomies: {
    categories: [...CATEGORIES],
    contentProfiles: [...CONTENT_PROFILES],
    platforms: [...PLATFORMS],
    genders: [...GENDERS],
  },
  // Ten percent, the rate the reference shows, so a drawer has a working value out of the box. The
  // admin owns it from there; the bank fields start empty and must be filled before a brand can pay.
  billing: { feeRateBp: 1000, bank: { bankName: '', accountName: '', iban: '' }, instapay: '', wallets: [] },
  invitations: { defaultValidityHours: 48 },
  // The figure Ahmed suggested at 01:18 on 11 December, and the admin's to change: a withdrawal below
  // it is refused by the API in a sentence that names the current number.
  wallet: { minimumWithdrawal: 500, ...WALLET_LIMITS },
  storage: { downloadLinkSeconds: 300, uploadTicketSeconds: 900 },
  lists: { pageSize: 20 },
  influencers: { verificationCooldownDays: 7 },
  team: { inviteTtlDays: 7 },
  chat: { messageMaxLength: 2000 },
  auth: { passwordResetMinutes: 60 },
  // Recommended defaults, not decisions: the floor is EGP 1,000 and a submitted top-up is flagged stale after 48
  // hours, both the admin's to change from settings without a deploy.
  walletTopup: { minimumAmount: 1000, currency: 'EGP', staleAfterHours: 48 },
  uploads: { maxUploadMb: 25, chatAttachmentMaxMb: 50 },
  urls: { webApp: 'https://app.oktomart.com', mobileApp: 'https://mobile.oktomart.com', adminApp: 'https://admin.oktomart.com' },
  notifications: { retentionDays: 90, newest: 100 },
  visits: { noShowGraceHours: 0 },
  // Email is the only channel that can send today; the other two are off until a provider or a linked
  // number exists. Switching email off would leave nothing that can deliver a code, which the settings
  // write refuses.
  otp: {
    codeLength: 4,
    lifetimeMinutes: 10,
    maxAttempts: 5,
    resendWaitSeconds: 60,
    channels: { whatsapp: { enabled: false }, email: { enabled: true }, sms: { enabled: false } },
  },
  followerBands: {
    INSTAGRAM: [
      { name: 'NANO', labelAr: 'نانو', minFollowers: 1000, maxFollowers: 10000, sortOrder: 0 },
      { name: 'MICRO', labelAr: 'مايكرو', minFollowers: 10000, maxFollowers: 100000, sortOrder: 1 },
      { name: 'MACRO', labelAr: 'ماكرو', minFollowers: 100000, maxFollowers: 500000, sortOrder: 2 },
      { name: 'MEGA', labelAr: 'ميجا', minFollowers: 500000, maxFollowers: null, sortOrder: 3 },
    ],
  },
  industries: [
    { code: 'FURNITURE_HOME', labelAr: 'أثاث ومنزل' },
    { code: 'FOOD_BEVERAGE', labelAr: 'أغذية ومشروبات' },
    { code: 'BEAUTY_CARE', labelAr: 'تجميل وعناية' },
  ],
} as const;

/** A stored setting the schema no longer accepts, named so a screen can say which card is stale. */
export type UnreadableSetting = { key: SettingKey; message: string };

@Injectable()
export class SettingsService {
  private readonly logger = new Logger(SettingsService.name);

  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * One key, strictly. A stored value that does not parse throws here on purpose: the callers that ask
   * for a single key by name are pricing or gating on it (the commission rate, the bank account), and a
   * silent default would be a number the platform invented. `all()` is where the screen is served.
   */
  async get<K extends SettingKey>(key: K): Promise<z.infer<(typeof settingsSchemas)[K]>> {
    const [row] = await this.db.select().from(schema.platformSettings).where(eq(schema.platformSettings.key, key));
    const schemaFor = settingsSchemas[key];
    if (!row) return schemaFor.parse(DEFAULT_SETTINGS[key]) as z.infer<(typeof settingsSchemas)[K]>;
    return schemaFor.parse(row.value) as z.infer<(typeof settingsSchemas)[K]>;
  }

  /**
   * The value as the console actually saved it, or null when nothing has been saved for that key.
   *
   * `get` cannot answer this: it falls back to the schema default, which is right for a screen that has
   * to render and wrong for a caller that has to know whether a person chose the value. The app hosts are
   * that second case - a stored host must win over everything else, and a default must not look stored.
   */
  async stored<K extends SettingKey>(key: K): Promise<z.infer<(typeof settingsSchemas)[K]> | null> {
    const [row] = await this.db.select().from(schema.platformSettings).where(eq(schema.platformSettings.key, key));
    if (!row) return null;
    const parsed = settingsSchemas[key].safeParse(row.value);
    return parsed.success ? (parsed.data as z.infer<(typeof settingsSchemas)[K]>) : null;
  }

  /**
   * Every key, degrading one at a time.
   *
   * This used to reject the whole response when any single row failed its schema, which is how a stored
   * `defaultSort` of `CREDIBILITY`, left behind by an enum change, took the entire settings screen down:
   * six cards lost to one word in one key. Now a key that does not parse is named in `unreadable`, the
   * schema default stands in for it so the rest of the screen still renders, and the stored value is
   * logged so the key can be fixed instead of hunted.
   */
  async all(): Promise<
    Record<SettingKey, unknown> & {
      unreadable: UnreadableSetting[];
      // Beside the bands, because it is the same screen: «تغيير هذا الحد ينقل N مؤثراً».
      followerBandBoundaryMoves: { platform: string; threshold: number; profiles: number }[];
    }
  > {
    const keys = Object.keys(settingsSchemas) as SettingKey[];
    const unreadable: UnreadableSetting[] = [];
    const entries = await Promise.all(
      keys.map(async (k) => {
        const [row] = await this.db.select().from(schema.platformSettings).where(eq(schema.platformSettings.key, k));
        const stored: unknown = row ? row.value : DEFAULT_SETTINGS[k];
        const schemaFor = settingsSchemas[k];
        const parsed = schemaFor.safeParse(stored);
        if (parsed.success) return [k, parsed.data] as const;
        const issue = parsed.error.issues[0];
        const where = issue && issue.path.length > 0 ? issue.path.join('.') : 'value';
        unreadable.push({ key: k, message: issue ? `${where}: ${issue.message}` : 'the stored value did not parse' });
        this.logger.warn(
          `setting "${k}" is unreadable, its default is being served: ${issue?.message ?? 'unknown'} - stored value ${JSON.stringify(stored)}`,
        );
        return [k, schemaFor.parse(DEFAULT_SETTINGS[k])] as const;
      }),
    );
    // How many profiles sit exactly on a band boundary, per platform: the figure the tier screen needs beside a
    // threshold field, because moving a boundary moves the people standing on it and nobody can see that number
    // by looking at the form. Counted from the same rows the band itself is computed from, so the screen and the
    // band cannot disagree about who is affected.
    const followerBandBoundaryMoves = await this.boundaryMoves(
      (Object.fromEntries(entries) as Record<SettingKey, unknown>).followerBands as Record<string, FollowerBand[]>,
    );
    return { ...(Object.fromEntries(entries) as Record<SettingKey, unknown>), unreadable, followerBandBoundaryMoves };
  }

  /**
   * The profiles standing exactly on each band boundary, per platform.
   *
   * A boundary is the number a person moves across: somebody with 10,000 followers is Nano where the band ends at
   * 10,000 and Micro where it starts there, so those are the rows a change to that threshold actually moves.
   * Counted per platform from that platform's verified accounts, against that platform's bands - including the
   * platforms that inherit Instagram's, because those profiles move too when Instagram's thresholds move.
   */
  private async boundaryMoves(bands: Record<string, FollowerBand[]>) {
    const counts = (((await this.db.execute(sql`
      select a.platform::text as platform, a.followers as threshold, count(distinct a.influencer_id)::int as profiles
      from influencer_accounts a
      where a.status = 'VERIFIED'
      group by 1, 2
    `)) as unknown as { rows?: { platform: string; threshold: number; profiles: number }[] }).rows ?? []) as {
      platform: string;
      threshold: number;
      profiles: number;
    }[];
    const byKey = new Map(counts.map((row) => [`${row.platform}:${row.threshold}`, row.profiles]));
    const platforms = [...new Set(counts.map((row) => row.platform))].sort();
    const moves: { platform: string; threshold: number; profiles: number }[] = [];
    for (const platform of platforms) {
      const thresholds = new Set<number>();
      for (const band of bandsForPlatform(bands, platform)) {
        thresholds.add(band.minFollowers);
        if (band.maxFollowers !== null) thresholds.add(band.maxFollowers);
      }
      for (const threshold of [...thresholds].sort((a, b) => a - b)) {
        moves.push({ platform, threshold, profiles: byKey.get(`${platform}:${threshold}`) ?? 0 });
      }
    }
    return moves;
  }

  /**
   * What a set of proposed bands would move, without storing them.
   *
   * The tier screen has to say how many profiles a threshold change would move before a person saves it, and the
   * number it needs is the one `all()` already returns beside the stored bands - computed against the bands the
   * person is about to save instead of the ones on disk. Nothing is written: the schema check is the same one the
   * write path uses, so a preview cannot accept bands the save would refuse, and a save cannot be refused after a
   * preview said it was fine.
   */
  async previewFollowerBands(proposed: unknown) {
    const parsed = settingsSchemas.followerBands.safeParse(proposed);
    if (!parsed.success) throw new BadRequestException({ message: 'Invalid follower bands', issues: parsed.error.issues });
    return { followerBandBoundaryMoves: await this.boundaryMoves(parsed.data as Record<string, FollowerBand[]>) };
  }

  async set(key: string, value: unknown) {
    if (!(key in settingsSchemas)) throw new BadRequestException(`Unknown setting: ${key}`);
    const schemaFor = settingsSchemas[key as SettingKey];
    const parsed = schemaFor.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: 'Invalid setting value', issues: parsed.error.issues });
    await this.db
      .insert(schema.platformSettings)
      .values({ key, value: parsed.data as never })
      .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value: parsed.data as never, updatedAt: new Date() } });
    return { key, value: parsed.data };
  }
}
