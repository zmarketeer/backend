import { sql } from 'drizzle-orm';
import {
  boolean, check, date, doublePrecision, index, integer, jsonb, pgTable, primaryKey, text, time, timestamp, uniqueIndex, uuid, varchar,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { brandPaymentMethod, auditActorKind, auditScope, brandLedgerKind, brandMemberEventAction, collaborationType, licenseCategory, paymentFundingSource, campaignCompensation, campaignContentLanguage, campaignPaymentModel, campaignStatus, campaignTypeKey, coverageDeciderKind, coverageStatus, settlementBasis, settlementStatus, devicePlatform, influencerAccountStatus, influencerApprovalStatus, invitationExecutionStatus, invitationStatus, licenseStatus, notificationActionKind, notificationActorKind, notificationCategory, notificationStatus, paymentStatus, platformKey, pushDeliveryStatus, userRole, verificationRequestStatus, walletProvider, withdrawalMethod, withdrawalStatus, whatsappMessageDirection, whatsappMessageSource, whatsappMessageStatus, whatsappOutboxStatus, brandClosureStatus, walletTopupMethod, walletTopupStatus, countryScrapingPriority, countryLaunchState } from './enums.js';

const id = () => uuid('id').primaryKey().default(sql`gen_random_uuid()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

// Countries where campaigns can be launched. Currencies are derived from enabled countries.
export const countries = pgTable('countries', {
  code: varchar('code', { length: 2 }).primaryKey(),
  nameAr: text('name_ar').notNull(),
  nameEn: text('name_en').notNull(),
  currency: varchar('currency', { length: 3 }).notNull(),
  campaignsEnabled: boolean('campaigns_enabled').notNull().default(false),
  // Tax is a per-country setting, in basis points like the platform's fee, and it has no default: a
  // country nobody has set a rate for is null, which a screen reads as "not set" rather than as zero.
  // Zero is a real rate a country can choose; the two must never look the same.
  taxRateBp: integer('tax_rate_bp'),
  // The platform's fee for this country, in basis points. Null means "use the global rate", never zero:
  // a campaign priced at a fee of nothing because nobody set one is the accident this fallback exists
  // to prevent. VAT has a rate above and a switch here, because a country with a rate and VAT off is a
  // real state and a zero rate would say something different.
  feeRateBp: integer('fee_rate_bp'),
  // The fixed fee a gift campaign charges per participating influencer, in the country's own currency and
  // minor units. Null means the country has not set one, and a gift campaign there refuses to price rather
  // than charging zero - the same rule as the fee percentage having no default.
  giftFeeAmount: integer('gift_fee_amount'),
  vatEnabled: boolean('vat_enabled').notNull().default(false),
  // The country's international dialling prefix, as a person writes it: +968, +20, +966. Stored with the plus
  // because that is what a number built from it needs, and nullable because nobody has set it for every market
  // yet - an empty string would say the country has no prefix, which is not a fact about any country.
  dialCode: varchar('dial_code', { length: 5 }),
  // The default timezone a campaign scheduled in this country starts from, as an IANA name. Nullable: a market
  // whose timezone nobody set must read as unset rather than inherit the server's clock and look configured.
  timezone: text('timezone'),
  // How often the scrapers refresh this country's profiles. MEDIUM (daily) is the cadence the sweep already runs
  // at, so a country created without an opinion keeps the behaviour it had rather than silently speeding up.
  scrapingPriority: countryScrapingPriority('scraping_priority').notNull().default('MEDIUM'),
  // ACTIVE, PILOT or DRAFT. `campaignsEnabled` is derived from this on every write, so the console's three
  // choices and the gate the rest of the platform reads can never say different things.
  launchState: countryLaunchState('launch_state').notNull().default('DRAFT'),
  // Operational and legal notes kept with the country: what a person needs to know before running a campaign
  // there. Free text, nullable, and never rendered to clients.
  operationalNotes: text('operational_notes'),
});

export const users = pgTable('users', {
  id: id(),
  email: text('email').notNull(),
  passwordHash: text('password_hash').notNull(),
  fullName: text('full_name').notNull(),
  // Nullable: a mobile is collected at signup, but a user created by an admin or a seed has none.
  mobile: text('mobile'),
  role: userRole('role').notNull(),
  /**
   * What this person may do beyond their role, as codes from `src/common/permissions.ts`.
   *
   * A role is who someone is; a permission is what they may reach. Keeping them apart is what lets one admin
   * read the platform's WhatsApp conversations while another cannot, without inventing a second role that would
   * then have to be kept in step with the first everywhere else. An empty array is the honest default: a new
   * account can do what its role allows and nothing that is granted by name.
   */
  permissions: text('permissions').array().notNull().default([]),
  /**
   * When a person last decided what `permissions` says, and null when nobody ever has.
   *
   * Without it the column carries two meanings in one value: `{}` is what an admin who revoked every code leaves,
   * and `{}` is also what an account nobody has decided about carries. The backfill in 0141 keys on "the array is
   * empty" only because this did not exist; a real revocation that reads back as "never set" is not a revocation,
   * and any later guard has to be able to tell the two apart.
   *
   * Written by the admin route alone. A seed or an account created from the console leaves it null on purpose: what
   * a role starts with is the platform's default, not a decision somebody made about that person.
   */
  permissionsSetAt: timestamp('permissions_set_at', { withTimezone: true }),
  isActive: boolean('is_active').notNull().default(true),
  // Bumped by the password trigger. An access token carries the epoch it was issued under, so a
  // password change ends every session issued before it instead of waiting for the token to expire.
  sessionEpoch: integer('session_epoch').notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex('users_email_uq').on(sql`lower(${t.email})`)]);

export const refreshTokens = pgTable('refresh_tokens', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  // The scope this session is signed in under. The access token carries it as a claim, so the refresh
  // has to hand the same pair back: a refreshed token without it would land on no brand at all. Null
  // for an influencer or a platform admin, whose sessions are not scoped to a brand.
  brandId: uuid('brand_id').references(() => brands.id, { onDelete: 'cascade' }),
  branchId: uuid('branch_id').references(() => branches.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  // What this rotation issued, sealed under the token it spent, and how long that may be replayed.
  // A browser can fire two refreshes from one page load; the API revokes the token it was handed, so
  // the second would be refused and the session ended by a race. Thirty seconds, one generation back,
  // and the replay returns this pair instead of minting a third. See AuthService.refresh.
  graceCipher: text('grace_cipher'),
  graceUntil: timestamp('grace_until', { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('refresh_tokens_hash_uq').on(t.tokenHash)]);

// A password reset is a one-shot capability, not a session: the raw token is only ever in the email,
// the row keeps its hash, and the row is spent the moment it is used. The password write itself goes
// through the users table, so the same trigger that ends every other session on a password change
// (users_password_change_ends_sessions) covers this path too.
export const passwordResetTokens = pgTable('password_reset_tokens', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('password_reset_tokens_hash_uq').on(t.tokenHash)]);

// One login code a person asked for, and the state of that request.
//
// The code itself is never stored: `code_hash` is what a leaked database would reveal, and it reveals
// nothing usable. `attempts` is on the row rather than in memory so a restart cannot reset somebody's
// budget of guesses, and `consumed_at` is what makes a code single-use - the same discipline as a reset
// token, on a much shorter clock.
export const loginCodes = pgTable('login_codes', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').notNull(),
  // Which channel carried it. Recorded so a failed login can say where the code was supposed to arrive.
  channel: text('channel').notNull(),
  attempts: integer('attempts').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [
  index('login_codes_user_idx').on(t.userId),
  index('login_codes_expiry_idx').on(t.expiresAt),
]);

export const organizations = pgTable('organizations', {
  id: id(),
  name: text('name').notNull(),
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.id),
  // Whether this organization may sign in at all. Off refuses every account under it, at login and on
  // every request. It is deliberately not a campaign or brand switch: those keep their own state.
  isActive: boolean('is_active').notNull().default(true),
  // The organization's own words on its page: what it does, and where it can be found. Empty means the
  // client has not given them, and a screen says so rather than the API inventing a sentence.
  about: text('about'),
  website: text('website'),
  // A person's decision, never a reading: an admin sets the badge in the console and the row records
  // who set it and when, so a badge on an influencer's screen can always be traced to somebody.
  isVerified: boolean('is_verified').notNull().default(false),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  verifiedByUserId: uuid('verified_by_user_id').references(() => users.id),
  // Nothing records whether a brand paid on time until the settlement ledger exists, so this stays null
  // and the API answers null. It is a column waiting for a source, not a number to be estimated.
  paymentCommitmentPct: integer('payment_commitment_pct'),
  // The organisation's own contact and identity, as the console's organisation page prints them. All four are
  // nullable because empty is the honest answer for an organisation nobody has asked yet: the country is the
  // organisation's, not a branch's, so it is null for one with no branches rather than borrowed from one.
  phone: text('phone'),
  taxNumber: text('tax_number'),
  countryCode: varchar('country_code', { length: 2 }),
  city: text('city'),
  // The commercial registry number, which the portal's organisation tab prints next to the country. Null
  // is the honest answer for an organisation nobody has asked: the screen says it has not been given rather
  // than drawing an empty box as a value.
  registryNumber: text('registry_number'),
  // The organisation's logo, held as the storage key the upload door returned and never as a URL: the object
  // is private, so a screen asks for a signed link per request and the row never carries one that expires.
  logoKey: text('logo_key'),
  createdAt: createdAt(),
});

/**
 * An organization's own handles on the platforms, one row per account.
 *
 * Separate from influencer_accounts because it is a different party: those are a person's accounts, and
 * these say where the organization itself publishes. A branch does not get its own: the organization is
 * who the brand speaks for, and a branch-level handle nobody asked for would be a table with no reader.
 */
export const organizationAccounts = pgTable('organization_accounts', {
  id: id(),
  organizationId: uuid('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  platform: platformKey('platform').notNull(),
  handle: text('handle').notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('organization_accounts_uq').on(t.organizationId, t.platform, t.handle)]);

export const brands = pgTable('brands', {
  id: id(),
  organizationId: uuid('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  industry: text('industry'),
  // The brand's public handle, without the @: what the design shows in the meta line.
  socialHandle: text('social_handle'),
  // When the brand left the workspace. Nothing is deleted: archiving sets this and the brand stops being
  // offered, refused, and read - while every campaign, invitation, settlement and wallet row behind it stays
  // exactly where it is. A hard delete would cascade a brand's whole history away and orphan the money.
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('brands_org_idx').on(t.organizationId)]);

// Currency is per branch; brand-level totals are reported per currency (no FX in Phase 1).
export const branches = pgTable('branches', {
  id: id(),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  countryCode: varchar('country_code', { length: 2 }).notNull().references(() => countries.code),
  city: text('city'),
  address: text('address'),
  // How to reach this branch. Nullable because the column arrives after the rows: a branch with no
  // phone says so instead of carrying a placeholder number that nobody answers.
  phone: text('phone'),
  latitude: doublePrecision('latitude'),
  longitude: doublePrecision('longitude'),
  // The name of the place, as a person says it: "فرع مدينة نصر", "the Corniche branch". Coordinates
  // put a pin on a map; this is what the map's card calls the pin, and what a check-in screen names when
  // it asks whether the phone is where the branch is. Nullable and independent of the coordinates: a
  // branch can have a name for its place before anybody has dropped a pin on it.
  placeLabel: text('place_label'),
  currency: varchar('currency', { length: 3 }).notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('branches_brand_idx').on(t.brandId)]);

// Working hours per day per branch. A closed day has is_closed = true and null times.
// day_of_week: 0 = Sunday ... 6 = Saturday. kind separates opening hours from influencer visit hours.
export const branchWorkingHours = pgTable('branch_working_hours', {
  id: id(),
  branchId: uuid('branch_id').notNull().references(() => branches.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull().default('OPENING'),
  dayOfWeek: integer('day_of_week').notNull(),
  isClosed: boolean('is_closed').notNull().default(false),
  opensAt: time('opens_at'),
  closesAt: time('closes_at'),
}, (t) => [uniqueIndex('branch_hours_uq').on(t.branchId, t.kind, t.dayOfWeek)]);

// Bookable visit windows, more than one per branch per day, each with its own capacity. Kept apart
// from branch_working_hours because a booking asks "which window on this day still has room", and
// the hours table is unique per branch, kind and day.
export const visitWindows = pgTable('visit_windows', {
  id: id(),
  branchId: uuid('branch_id').notNull().references(() => branches.id, { onDelete: 'cascade' }),
  dayOfWeek: integer('day_of_week').notNull(),
  startsAt: time('starts_at').notNull(),
  endsAt: time('ends_at').notNull(),
  maxVisitors: integer('max_visitors').notNull(),
  createdAt: createdAt(),
}, (t) => [index('visit_windows_branch_day_idx').on(t.branchId, t.dayOfWeek)]);

// Membership scopes a user to a brand, optionally to specific branches (branch staff).
export const brandMembers = pgTable('brand_members', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  role: userRole('role').notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('brand_members_uq').on(t.userId, t.brandId)]);

export const brandMemberBranches = pgTable('brand_member_branches', {
  memberId: uuid('member_id').notNull().references(() => brandMembers.id, { onDelete: 'cascade' }),
  branchId: uuid('branch_id').notNull().references(() => branches.id, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.memberId, t.branchId] })]);

// Append-only: one row per change to a brand's team, written in the transaction that makes the change.
// A removal deletes the membership, so this is the only place that fact survives. member_id carries no
// foreign key for that reason: it names a row that may be gone by design.
export const brandMemberEvents = pgTable('brand_member_events', {
  id: id(),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  memberId: uuid('member_id').notNull(),
  targetUserId: uuid('target_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  // Nullable and set-null: the record of the act outlives the actor's account, and an unattributed row
  // is still a true row.
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  action: brandMemberEventAction('action').notNull(),
  createdAt: createdAt(),
}, (t) => [index('brand_member_events_brand_idx').on(t.brandId, t.createdAt)]);

export const teamInvites = pgTable('team_invites', {
  id: id(),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  role: userRole('role').notNull(),
  branchIds: jsonb('branch_ids').$type<string[]>().notNull().default([]),
  tokenHash: text('token_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('team_invites_token_uq').on(t.tokenHash)]);

export const influencers = pgTable('influencers', {
  id: id(),
  userId: uuid('user_id').references(() => users.id),
  displayName: text('display_name').notNull(),
  countryCode: varchar('country_code', { length: 2 }).references(() => countries.code),
  city: text('city'),
  gender: text('gender'),
  bio: text('bio'),
  categories: jsonb('categories').$type<string[]>().notNull().default([]),
  isVerified: boolean('is_verified').notNull().default(false),
  credibilityScore: integer('credibility_score'),
  tier: text('tier'),
  birthYear: integer('birth_year'),
  // The exact date, because her screen asks for a date and a year alone cannot tell her birthday. birthYear
  // stays and is kept in step by the profile update, so every existing read keeps working.
  birthDate: date('birth_date'),
  // Where she lives, as she writes it. One line rather than a structured address: nobody ships a parcel to
  // an influencer, and splitting it into parts would make her fill five fields to say one thing.
  address: text('address'),
  // A fixed list, stored as the code the app already draws its labels from.
  maritalStatus: text('marital_status'),
  // Free text, and nullable: a person answers this in her own words or not at all. Nothing here is used to
  // decide anything about her, and no advertiser-facing read exposes it.
  religion: text('religion'),
  childrenCount: integer('children_count'),
  nationalities: jsonb('nationalities').$type<string[]>().notNull().default([]),
  languages: jsonb('languages').$type<string[]>().notNull().default([]),
  profession: text('profession'),
  // The year she started on social media, not a date: the exact day is not something anyone remembers.
  socialSinceYear: integer('social_since_year'),
  contentProfile: jsonb('content_profile').$type<string[]>().notNull().default([]),
  // Licensing, rate and visibility live on the influencer profile.
  // The picture she chose for herself, held as a key into the private store. Never a public URL: a signed
  // link is minted per read, so removing the photo removes it everywhere it was shown.
  photoKey: text('photo_key'),
  licenseStatus: licenseStatus('license_status').notNull().default('NONE'),
  licenseNumber: text('license_number'),
  // Who issued the licence and when it stops being one. A number alone cannot be checked, and a licence that
  // expired is not a licence: the status stays the operator's decision, and the expiry is the fact it rests on.
  // Whether she has a licence at all, as a switch the screen toggles. Separate from the status, which is the
  // operator's decision: a profile can say it has one before anybody has checked it.
  // What she agreed to when she created the account, and which text she agreed to.
  //
  // Nullable and never backfilled: an account created before the field existed has no acceptance on record, and a
  // date written into it afterwards would be an acceptance nobody gave. The version comes from the published terms
  // page at the moment of signup and stays with the account when that page is edited, because what she agreed to
  // is the text that was published then.
  termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
  // The server's own receipt time, beside the client's claim. Her device's clock is what she ticked by, and it can
  // be wrong; the pair is what makes the record honest, and the version is chosen by this clock rather than hers.
  termsReceivedAt: timestamp('terms_received_at', { withTimezone: true }),
  termsVersion: text('terms_version'),
  hasLicense: boolean('has_license').notNull().default(false),
  licenseCategory: licenseCategory('license_category'),
  licenseIssuer: text('license_issuer'),
  licenseExpiresOn: date('license_expires_on'),
  // The document itself, as a key into the private store - the same rule as the photo: never a public URL, a
  // signed link per read, so removing the document removes it everywhere it was shown.
  licenseDocumentKey: text('license_document_key'),
  // Whether she sets a floor at all. A profile with no rate is not a profile with a rate of zero, and the
  // screen gates the two fields below on this switch rather than on a null.
  /**
   * Whether she prices at all. Nullable with **no default**: null is "she has not answered", which is a different
   * statement from `false` ("she answered: she does not price"), and a default of false made every profile that had
   * never been asked say the second one. Rows written before this column became nullable keep their `false` - the two
   * are indistinguishable in them, so nothing is invented by rewriting them either way.
   */
  hasRate: boolean('has_rate'),
  ratePerCampaignNet: integer('rate_per_campaign_net'),
  // The floor she will take on a voucher, in the same currency as the rate.
  minVoucherValue: integer('min_voucher_value'),
  // What she wants to be invited to. Codes, so a campaign can be matched against them later.
  collaborationTypes: collaborationType('collaboration_types').array().notNull().default([]),
  rateCurrency: varchar('rate_currency', { length: 3 }),
  isVisible: boolean('is_visible').notNull().default(true),
  // The platform's gate on a self-signed-up profile: PENDING until an operator approves it, and no
  // advertiser-facing query reads a profile that is not APPROVED. Defaults to APPROVED so the seeded
  // and admin-created profiles keep working untouched.
  approvalStatus: influencerApprovalStatus('approval_status').notNull().default('APPROVED'),
  // When an operator decided, and why they refused. Null while pending, and null on approval.
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  rejectionReason: text('rejection_reason'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const influencerLookalikes = pgTable('influencer_lookalikes', {
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  lookalikeInfluencerId: uuid('lookalike_influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.influencerId, t.lookalikeInfluencerId] })]);

// A brand's saved influencer groups: a named shortcut list, so the same set can be invited again
// without rebuilding it. A list, not a record: deleting one never touches an invitation already sent
// from it. Membership is a reference, so the numbers a screen draws are always current, and the
// nullable influencer key is what lets a member whose influencer is gone read as unavailable instead
// of disappearing from a group the brand believes it still has.
export const influencerGroups = pgTable(
  'influencer_groups',
  {
    id: id(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // lower(trim(name)): the uniqueness key, so a brand cannot hold two groups that look identical.
    nameKey: text('name_key').notNull(),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex('influencer_groups_brand_name_key').on(table.brandId, table.nameKey)],
);

/**
 * A filter a brand saved, so it can come back to the same list tomorrow.
 *
 * `params` is the discovery address the screen rebuilds - the same flat string map the page reads from
 * the URL - rather than a compiled filter tree. The API does not interpret it: it stores what the brand
 * chose, and the screen that produced it is the screen that can open it. Storing a tree would make the
 * API the owner of the screen's vocabulary, and the two would drift the first time a filter is renamed.
 */
export const savedFilters = pgTable(
  'saved_filters',
  {
    id: id(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // lower(trim(name)): the uniqueness key, so a brand cannot hold two saved filters that look identical.
    nameKey: text('name_key').notNull(),
    params: jsonb('params').$type<Record<string, string>>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex('saved_filters_brand_name_key').on(table.brandId, table.nameKey)],
);

export const influencerGroupMembers = pgTable(
  'influencer_group_members',
  {
    id: id(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => influencerGroups.id, { onDelete: 'cascade' }),
    // Null once the influencer row is gone: the member stays and reads as unavailable, rather than
    // vanishing from a list the brand still sees.
    influencerId: uuid('influencer_id').references(() => influencers.id, { onDelete: 'set null' }),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('influencer_group_members_group_influencer').on(table.groupId, table.influencerId)],
);

// What an influencer asks for her work, one row per post type per currency. It is her number, not a
// brand's ceiling: nothing is checked against it at accrual, and a campaign pays what its invitations
// offered. The currency column is what makes this a superset rather than a guess: if she prices in one
// currency only, that is one row per type and the screen shows one number; if she prices in several,
// each campaign reads the row in its own currency and no conversion is ever done.
export const influencerRates = pgTable('influencer_rates', {
  id: id(),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  type: campaignTypeKey('type').notNull(),
  currency: varchar('currency', { length: 3 }).notNull(),
  /** Whole units of the currency, like every other amount the platform stores. */
  amountNet: integer('amount_net').notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  // One price per type per currency: a second row for the same three would be two answers to one question.
  uniqueIndex('influencer_rates_uq').on(t.influencerId, t.type, t.currency),
  index('influencer_rates_influencer_idx').on(t.influencerId),
]);

export const influencerAccounts = pgTable('influencer_accounts', {
  id: id(),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  platform: platformKey('platform').notNull(),
  handle: text('handle').notNull(),
  followers: integer('followers').notNull().default(0),
  engagementRate: doublePrecision('engagement_rate'),
  /**
   * The account's own avatar, as the platform publishes it, so a card does not need a live platform
   * call to draw a face. Null when the platform has no thumbnail or the account was never read: the
   * portal falls back to initials, and a placeholder URL here would be a picture of nobody.
   */
  avatarUrl: text('avatar_url'),
  // PENDING until the platform has proven the handle is hers; no advertiser-facing read sees a
  // PENDING row, so a typed handle cannot change what a brand sees before anyone checked it.
  status: influencerAccountStatus('status').notNull().default('VERIFIED'),
  // The shapes this account publishes, in her own words: the linked-accounts screen shows them per
  // account rather than as one list for the person, because a TikTok account and a YouTube channel
  // rarely make the same things.
  formats: jsonb('formats').$type<string[]>().notNull().default([]),
  // Retired, and always null. Migration 0037 dropped every value and nothing writes it: a score nobody derives
  // is a claim the platform cannot stand behind. The column stays because old audit snapshots name it.
  credibilityScore: integer('credibility_score'),
  /**
   * What the platform says about this account, when anything has read it (WORK.md items 33-34).
   *
   * Every one of these is nullable and **null means not read**, never zero and never "no": a follower count of
   * zero is a fact, an account nobody has read is the absence of one, and only the first belongs in a number.
   * The badge is the sharp case - `false` is "the platform answered and it is not verified", which is ours to
   * assert, while null is "nobody asked", which is not.
   *
   * They live here rather than on `influencers` because a badge and a bio belong to an account: one person can
   * hold several, and the badge changes between them. The person's own `bio` and `isVerified` stay where they are
   * and are not moved: two rows that disagree about one fact is a worse problem than a duplicate, and these are
   * not the same fact.
   */
  following: integer('following'),
  postsCount: integer('posts_count'),
  /** An empty string is a bio the platform answered with nothing; null is one nobody has read. */
  accountBio: text('account_bio'),
  /** Null until a read answers. `false` is an answer; it is never a default. */
  isVerified: boolean('is_verified'),
  /** Whether the platform shows the account: null until read, so a private account is not mistaken for an unread one. */
  isVisible: boolean('is_visible'),
  averageViews: integer('average_views'),
  /** When those facts were last read. Null on a row no read has touched, which is what makes the nulls above readable. */
  factsReadAt: timestamp('facts_read_at', { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('influencer_accounts_uq').on(t.platform, t.handle)]);

/**
 * The grant an account's numbers are read with: the tokens an influencer's authorisation produced.
 *
 * Kept apart from influencer_accounts because it is a credential, not a fact about the account, and
 * because a token has a lifetime the account row does not: the sweep can read an account whose grant
 * expired last week and say so, which it could not if the token sat on the row it is describing.
 * One grant per account: re-authorising replaces the tokens rather than adding a second row.
 */
export const socialGrants = pgTable('social_grants', {
  id: id(),
  accountId: uuid('account_id').notNull().references(() => influencerAccounts.id, { onDelete: 'cascade' }),
  platform: platformKey('platform').notNull(),
  externalAccountId: text('external_account_id').notNull(),
  accessToken: text('access_token').notNull(),
  refreshToken: text('refresh_token'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  scopes: jsonb('scopes').$type<string[]>().notNull().default([]),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex('social_grants_account_uq').on(t.accountId)]);

// One row per account per day; the profile chart reads the latest 15 days.
export const metricSnapshots = pgTable('metric_snapshots', {
  id: id(),
  accountId: uuid('account_id').notNull().references(() => influencerAccounts.id, { onDelete: 'cascade' }),
  day: date('day').notNull(),
  // Null when the provider answered and did not publish a follower count. It used to be NOT NULL and
  // the collector wrote zero for it, which put a real-looking number on the chart for a reading that
  // never happened. A day with no count has no point, and that is a different fact from 0 followers.
  followers: integer('followers'),
  avgViews: integer('avg_views'),
  avgLikes: integer('avg_likes'),
  avgComments: integer('avg_comments'),
  // The two the account's own row carries that a series needs too (WORK.md item 34): a following count and a post
  // count that move over time belong beside the followers they moved with, not in a second table. Null on every row
  // written before this column, which is "not read that day" rather than zero.
  following: integer('following'),
  postsCount: integer('posts_count'),
  /**
   * Where the row came from: DEMO or MEASURED.
   *
   * The fault this fixes was never that the numbers were seeded - demo data is what a demo is for. It was that
   * nothing said so, and a job that drifted the numbers made them look alive. So provenance is a column now:
   * MEASURED only from a real platform read, DEMO from the seed, and every row that existed before this column was
   * added is DEMO because nothing can tell a seeded row from a drifted one and neither was measured.
   *
   * A read that draws a series must never mix the two silently: `seriesSource` travels with the points so a screen
   * can say "demo" in one line rather than letting a brand read a seeded line as a measured one.
   */
  source: text('source').notNull().default('MEASURED'),
}, (t) => [
  uniqueIndex('metric_snapshots_uq').on(t.accountId, t.day),
  check('metric_snapshots_source_ck', sql`${t.source} in ('DEMO', 'MEASURED')`),
]);

/**
 * Every pull a collector made, with the answer behind it.
 *
 * A stored number has to be traceable to the run that produced it, and a failure has to be visible as a
 * failure rather than an absence: the card can then say "not measured" and name the reason. One row per
 * attempt, the provider's own item kept whole in `raw`, and nothing here is ever updated - the log is a
 * record, not a state.
 */
export const socialFetchLog = pgTable('social_fetch_log', {
  id: id(),
  accountId: uuid('account_id').references(() => influencerAccounts.id, { onDelete: 'cascade' }),
  platform: text('platform').notNull(),
  strategy: text('strategy'),
  /**
   * The pool the read was spent from. A label, not a counter: when an account reaches its ceiling the
   * first question is which job spent it, and this answers that in one line.
   */
  pool: text('pool'),
  /**
   * The scraping account that paid for this call. A label like `pool`, but the one that makes the account
   * view possible: an account's own totals across every pool it serves is the number that matters for its
   * ceilings, and nothing else on this row can answer which account spent the call.
   */
  scrapingAccountId: uuid('scraping_account_id'),
  ok: boolean('ok').notNull(),
  /** How many items the read returned. The statistic a pool screen shows beside its calls and its spend. */
  items: integer('items'),
  failureCode: text('failure_code'),
  failureDetail: text('failure_detail'),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull(),
  /**
   * How long the read took, in milliseconds, measured by the fetcher around its own call. Null on rows that
   * predate the column: an average over rows that never carried a duration would be an invented number.
   */
  durationMs: integer('duration_ms'),
  raw: jsonb('raw'),
  createdAt: createdAt(),
}, (t) => [index('social_fetch_log_account_idx').on(t.accountId, t.fetchedAt)]);

/**
 * What one provider key has spent in one window: a row per key per hour and per month.
 *
 * The row is the quota. A window that has rolled over is simply a row nobody has written to yet, so
 * there is no counter to reset and no job that must run for the ceiling to be right.
 */
export const socialKeyUsage = pgTable('social_key_usage', {
  keyId: text('key_id').notNull(),
  window: text('window').notNull(),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
  used: integer('used').notNull().default(0),
}, (t) => [primaryKey({ columns: [t.keyId, t.window, t.windowStart] })]);

/** A key the provider refused, and the moment it may be used again. */
export const socialKeyCooldowns = pgTable('social_key_cooldowns', {
  keyId: text('key_id').primaryKey(),
  until: timestamp('until', { withTimezone: true }).notNull(),
  reason: text('reason'),
  // The provider's own words, kept beside the reason code so the console can say why without a log hunt.
  detail: text('detail'),
  setAt: createdAt(),
});

/**
 * One scraping account: an account at a metered provider, with the credential sealed and the state a
 * pool needs.
 *
 * A provider meters an account, not a platform: one Apify plan can serve Instagram and TikTok at once,
 * and one owner can hold several plans. So this table is keyed by provider with the account as a row,
 * and a new provider is a row rather than a code change. It is named for what it holds - the accounts a
 * scrape is spent from - rather than for the providers, which are only a column.
 *
 * The credential is sealed with `PROVIDER_CREDENTIAL_KEY` and never stored or returned in the clear.
 * That key is deliberately not required at boot: a missing key must cost the provider screen and the
 * metered reads, not the whole platform, so sealing and opening fail at the moment of use and say so.
 */
export const scrapingAccounts = pgTable('scraping_accounts', {
  id: id(),
  /** The provider's own name, lower case: `apify`, `rapidapi`. Nothing here knows a platform. */
  provider: text('provider').notNull(),
  /** What a person calls this account. Unique per provider, so two rows cannot read alike on a screen. */
  label: text('label').notNull(),
  secretSealed: text('secret_sealed').notNull(),
  /**
   * The last four characters of the credential, so a screen can tell two keys apart without ever holding one.
   *
   * Null on rows written before the column existed: the sealed value cannot be opened by a migration, and a
   * migration that needed the sealing key could not run on a restored database.
   */
  secretTail: text('secret_tail'),
  enabled: boolean('enabled').notNull().default(true),
  /**
   * The plan's own allowances, in calls. Null means the plan states none, which is not the same as
   * zero: the dollar ceiling is the one that always applies, and these can only narrow it.
   */
  hourlyCallCeiling: integer('hourly_call_ceiling'),
  monthlyCallCeiling: integer('monthly_call_ceiling'),
  /**
   * What the plan is billed in: requests, or compute units. A bar reading 420/500 means two different things
   * to two providers, and a screen that prints the number without the unit is a number nobody can price.
   */
  quotaUnit: text('quota_unit').notNull().default('REQUESTS'),
  /** The plan's own name, typed by a person. Null until somebody types one - not a tier we inferred. */
  plan: text('plan'),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  lastOkAt: timestamp('last_ok_at', { withTimezone: true }),
  /** Failures since the last success, so a key that is dying is visible before it is rested. */
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  lastErrorCode: text('last_error_code'),
  // What this subscription can actually answer. NULL is "not declared", which is the truth about every row
  // written before the column existed and means the pool asks it for anything; an array is a promise the
  // pool holds the subscription to, so an engagement request never lands on a host that only serves search.
  capabilities: text('capabilities').array(),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('scraping_accounts_provider_label_idx').on(t.provider, t.label),
  index('scraping_accounts_provider_idx').on(t.provider),
]);

/**
 * A scraping pool: a named set of accounts one job draws on, and the routing between them.
 *
 * A pool holds no counter of its own. The real limit is the plan attached to an account, and a third
 * ceiling above that would be a number split across accounts with no way to say which one spent it. So
 * a pool is routing only - which accounts, at what priority, how many at once, and the one provider its
 * calls are shaped by - and the ceilings stay where they are: the global money ceiling and each
 * account's own call allowances.
 *
 * A pool is bound to one provider because a call is shaped by the provider: its URL, its headers, its
 * actor. A job that needs to survive a provider outage names several pools in order instead, and that is
 * where cross-provider failover lives.
 */
export const scrapingPools = pgTable('scraping_pools', {
  id: id(),
  /** What a collector asks for by name: `instagram-profile`, `post-engagement`. */
  name: text('name').notNull(),
  /** What the pool is for, in a person's words. Read by whoever is deciding where to move a job. */
  purpose: text('purpose'),
  provider: text('provider').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  /** How many of its accounts may rotate at once. Null means all of them. */
  maxActiveAccounts: integer('max_active_accounts'),
  /**
   * How the pool picks between its accounts: ROUND_ROBIN (what it already does), PRIORITY, or LEAST_USED.
   * Defaulted rather than nullable so no existing pool changes behaviour by being migrated.
   */
  rotationStrategy: text('rotation_strategy').notNull().default('ROUND_ROBIN'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex('scraping_pools_name_idx').on(t.name)]);

/**
 * Which accounts a pool draws on, and how it prefers them.
 *
 * Priority lives here rather than on the account because the same account can serve two jobs at
 * different weights, and two priorities that can disagree is the same bug as two ceilings. Turning a
 * membership off leaves the account available to its other pools.
 */
export const scrapingPoolAccounts = pgTable('scraping_pool_accounts', {
  poolId: uuid('pool_id').notNull().references(() => scrapingPools.id, { onDelete: 'cascade' }),
  accountId: uuid('account_id').notNull().references(() => scrapingAccounts.id, { onDelete: 'cascade' }),
  /** Lower runs first among accounts that are equally idle. */
  priority: integer('priority').notNull().default(100),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.poolId, t.accountId] })]);

/**
 * A job's ordered list of pools.
 *
 * The list is data and not configuration because it is managed from the console: changing which provider
 * a job falls back to must not need a deploy. Nothing else lives here - the adapter is code, and this
 * row only says which pools that named job may use and in what order.
 */
export const scrapingJobs = pgTable('scraping_jobs', {
  id: id(),
  /** The name a collector asks for: `instagram-profile`, `post-engagement`. */
  name: text('name').notNull(),
  /** Pool names in the order they are tried. */
  pools: text('pools').array().notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex('scraping_jobs_name_idx').on(t.name)]);

/**
 * A fact learned about an account, keyed by what it is rather than by which call learned it.
 *
 * `(platform, handle, capability)` is the key because that is the question a collector asks: the profile
 * of this handle. Whether the answer came from a search hit, a profile call or a call made for something
 * else is provenance, stored in `provider`, and never part of the key - so a fact is not bought twice by
 * two paths that both happened to learn it.
 */
export const socialFacts = pgTable('social_facts', {
  platform: text('platform').notNull(),
  handle: text('handle').notNull(),
  capability: text('capability').notNull(),
  payload: jsonb('payload').notNull(),
  provider: text('provider'),
  learnedAt: timestamp('learned_at', { withTimezone: true }).notNull().defaultNow(),
  // When the fact stops being worth believing. A column rather than a TTL: freshness belongs to the fact,
  // and the caller that wrote it is the one that knows whether a follower count or a bio it is.
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (t) => [
  primaryKey({ columns: [t.platform, t.handle, t.capability] }),
  index('social_facts_expires_at_idx').on(t.expiresAt),
]);

export const campaigns = pgTable('campaigns', {
  id: id(),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  // The code a person quotes: CMP-1001. Stored, not derived from the id, because a derivation is a code that changes
  // the day the derivation does - and a code somebody already read off a card has to keep meaning the same campaign.
  // The database assigns it from `campaign_code_seq` and the unique constraint keeps two campaigns from sharing one,
  // so no caller has to count anything.
  //
  // Stored without the leading #, like hashtags and mentions: the sigil is how the screen draws it.
  code: text('code').notNull().default(sql`'CMP-' || nextval('campaign_code_seq')`),
  name: text('name').notNull(),
  status: campaignStatus('status').notNull().default('DRAFT'),
  // Why the platform sent this campaign back, in the reviewer's own words. Null until a rejection
  // carries a note, and cleared when a later approval replaces the decision, so the brand never reads
  // a stale reason beside a campaign that has moved on.
  decisionReason: text('decision_reason'),
  startsOn: date('starts_on'),
  endsOn: date('ends_on'),
  // The last day an invitation to this campaign can be accepted. Null on every campaign written before the
  // field existed, which is the truth about them: they never had a deadline, and inventing one would expire
  // invitations nobody had been told about. When it is set and the day passes, a PENDING invitation is no
  // longer accepted - the answer is computed from this date and the clock, never from a background job.
  invitationDeadline: date('invitation_deadline'),
  // What the campaign asks its influencers for, as the wizard wrote it: a Reel, a Post, three Stories, a Maps
  // rating. Copied onto each invitation when it is sent, so the invitation is the thing she answers and the
  // campaign is where the ask is authored. Null means the campaign predates the field and asks for one
  // deliverable, named by the coverage.
  deliverables: jsonb('deliverables').$type<InvitationDeliverable[]>(),
  // Budget is stored in the currency of the campaign's branches; a campaign targets one currency.
  currency: varchar('currency', { length: 3 }).notNull(),
  budget: integer('budget'),
  brief: text('brief'),
  // What the campaign asks her to post, in writing. Separate from the brief: the brief is why the campaign
  // exists, this is what the deliverable must contain, and the review step needs the second one to have
  // anything to review against.
  //
  // Authored here and read through the invitation rather than copied onto it. The deliverables below are
  // copied on purpose - they are what she agreed to - but a brief that is copied is a brief with two
  // versions the first time a brand fixes a typo.
  contentInstructions: text('content_instructions'),
  // Stored without the leading # and @: the sigil is a rendering choice, and comparing a stripped list is
  // one operation instead of a parse in every reader.
  hashtags: text('hashtags').array().notNull().default(sql`'{}'::text[]`),
  mentions: text('mentions').array().notNull().default(sql`'{}'::text[]`),
  landingUrl: text('landing_url'),
  // How this campaign pays money; null when it offers none (a gift-only campaign is a real choice in
  // the design). Existing rows were all budget-based, so the migration backfills them to CAMPAIGN_TOTAL.
  paymentModel: campaignPaymentModel('payment_model'),
  // Cash or gift. A gift campaign offers no amount at all - its invitations carry a null offer, which is
  // different from an offer of zero - and the platform charges a fixed fee per participating influencer.
  compensation: campaignCompensation('compensation').notNull().default('CASH'),
  // The per-influencer amount, in the campaign's currency. Null unless the model is PER_INFLUENCER.
  amountPerInfluencer: integer('amount_per_influencer'),
  // The language the campaign's content is expected in. Null means nobody has said - which is what every
  // campaign that existed before this column did, and is not the same as "Arabic".
  contentLanguage: campaignContentLanguage('content_language'),
  // Whether the content has to be reviewed before it counts. Stored and read back; nothing gates on it yet,
  // and the default is false so no campaign starts waiting for an approval nobody built.
  requiresContentReview: boolean('requires_content_review').notNull().default(false),
  // A voucher campaign's terms. The value is in the campaign's own currency, which comes from its branches,
  // so there is no second currency column to disagree with it. Null on a cash or gift campaign.
  voucherName: text('voucher_name'),
  voucherDescription: text('voucher_description'),
  voucherValue: integer('voucher_value'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('campaigns_brand_idx').on(t.brandId)]);

export const campaignBranches = pgTable('campaign_branches', {
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  branchId: uuid('branch_id').notNull().references(() => branches.id, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.campaignId, t.branchId] })]);

// The hours a campaign can be worked at one of its branches: one row per window, several per branch, and
// nothing at all for a branch that is included without a window. Weekday is 0 (Sunday) to 6, the way the
// branch's own opening hours are read; a window is a local wall-clock time at that branch, not an instant.
export const campaignBranchSlots = pgTable('campaign_branch_slots', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  branchId: uuid('branch_id').notNull().references(() => branches.id, { onDelete: 'cascade' }),
  weekday: integer('weekday').notNull(),
  startsAt: time('starts_at').notNull(),
  endsAt: time('ends_at').notNull(),
  createdAt: createdAt(),
}, (t) => [
  index('campaign_branch_slots_campaign_idx').on(t.campaignId),
  // The same window twice is a duplicate a screen would draw twice, so the table refuses it.
  uniqueIndex('campaign_branch_slots_window_uq').on(t.campaignId, t.branchId, t.weekday, t.startsAt, t.endsAt),
]);

// What the campaign asks for, as a set: a campaign can want a branch visit and a post share at once.
export const campaignTypes = pgTable('campaign_types', {
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  type: campaignTypeKey('type').notNull(),
}, (t) => [primaryKey({ columns: [t.campaignId, t.type] })]);

// The influencers a campaign's wizard queued before the campaign went live. Nothing is invited until the
// campaign is ACTIVE, so a draft carries the selection here instead of invitations that cannot exist yet.
// The branch is per invitee because a campaign can span branches, and an invitation has to name the one
// the influencer turns up at; a single-branch campaign derives it and the queue leaves it null.
export const campaignInvitees = pgTable('campaign_invitees', {
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  branchId: uuid('branch_id').references(() => branches.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.campaignId, t.influencerId] })]);

// A gift a campaign offers instead of or beside money, as the design draws it: name, description,
// quantity and a price. Its currency is the campaign's own, stored here so a later currency change
// cannot rewrite what was already offered. The price is stored in the campaign's currency
// at the moment it is written, the way a payment receipt stores its fee rate: changing a campaign's
// currency later must not rewrite what was already offered.
export const campaignGifts = pgTable('campaign_gifts', {
  id: id(),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  giftName: text('gift_name').notNull(),
  description: text('description'),
  quantity: integer('quantity'),
  price: integer('price'),
  currency: varchar('currency', { length: 3 }).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('campaign_gifts_campaign_idx').on(t.campaignId)]);

/** One piece of work an invitation asks for. The key is what a coverage answers with. */
export type InvitationDeliverable = {
  key: string;
  platform: string;
  format: string;
  /** How many of this shape, so "3 Stories" is one row with a count rather than three rows. */
  quantity: number;
};

/** The five ways an invitation's offer amount is produced. */
export type OfferSource = 'REQUEST' | 'POSTED_RATE' | 'PROFILE_RATE' | 'CAMPAIGN_AMOUNT' | 'NONE';

export const invitations = pgTable('invitations', {
  id: id(),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id),
  branchId: uuid('branch_id').references(() => branches.id),
  status: invitationStatus('status').notNull().default('PENDING'),
  // The two axes are separate on purpose: an invitation can be agreed (status COMPLETED) with nothing
  // performed yet, and a visit that never happened (execution NO_SHOW) must never read as one that did.
  executionStatus: invitationExecutionStatus('execution_status').notNull().default('NOT_BOOKED'),
  offerNet: integer('offer_net'),
  /**
   * How the offer's amount was produced - the offer's origin, not the agreement's.
   *
   * `REQUEST` (the brand typed it), `POSTED_RATE` (her per-post-type rate), `PROFILE_RATE` (her profile's
   * per-campaign rate), `CAMPAIGN_AMOUNT` (the campaign's own amount, used only when she has no rate) or `NONE`
   * (in kind: the gift is the value). Null on rows written before the column: NOT_RECORDED, and never guessed
   * from her current rate, because that would rewrite the basis of an old offer the day she edits her price.
   */
  offerSource: text('offer_source').$type<OfferSource>(),
  visitAt: timestamp('visit_at', { withTimezone: true }),
  qrToken: text('qr_token'),
  checkedInAt: timestamp('checked_in_at', { withTimezone: true }),
  trackingCode: text('tracking_code'),
  // How many times her tracking link was opened. Counted on the invitation rather than derived, because
  // the campaign-day table keeps a campaign total and cannot say whose link it was. Starts at zero for
  // invitations that existed before the column: their clicks live only in the campaign-day totals.
  clicks: integer('clicks').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  couponCode: text('coupon_code'),
  // What the influencer asked for, in the campaign's currency. Null until he prices the offer.
  proposedNet: integer('proposed_net'),
  proposedAt: timestamp('proposed_at', { withTimezone: true }),
  // When the brand approved the price. The approval is the event that completes a priced agreement,
  // so it is recorded as an instant rather than as a state that exists only inside one transaction.
  priceApprovedAt: timestamp('price_approved_at', { withTimezone: true }),
  // When the two sides reached the agreement, whichever side completed it: the influencer accepting
  // the offer or a counter-offer the brand then approved. An instant rather than a state, because the
  // screens have to say when a thread opened its relationship and a state cannot answer that. Null on
  // every row that reached COMPLETED before this column existed, which is the truth about them.
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  // True for an influencer added after the campaign's cost was fixed or while it runs. Such a row is not part
  // of the campaign's own payment: it agrees (ACCEPTED, no settlement), a top-up payment covers it, and only
  // the approval of that top-up completes the agreement and accrues the settlement.
  lateAddition: boolean('late_addition').notNull().default(false),
  // What this invitation asks her for, as a list: a Reel, a Post, three Stories, a Maps rating. Null on every
  // invitation written before the field existed, which means "one deliverable, named by the coverage itself"
  // - the behaviour those rows already had. An empty array is not the same thing and is refused on write.
  deliverables: jsonb('deliverables').$type<InvitationDeliverable[]>(),
  // The voucher's terms as they stood when she was invited, copied at send beside the deliverables.
  //
  // Copied rather than read through the campaign, because the terms are what she agreed to receive: a brand that
  // rewrites the name or the value afterwards must not change the terms of an invitation she has already accepted.
  // Null when the campaign had no terms - a voucher campaign whose terms were never set - and null on every
  // non-voucher invitation, which is every row written before this column.
  voucherName: text('voucher_name'),
  voucherDescription: text('voucher_description'),
  voucherValue: integer('voucher_value'),
  // The top-up payment that covers this late row, set while one is awaiting review and cleared if it is rejected.
  topupPaymentId: uuid('topup_payment_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex('invitations_campaign_influencer_uq').on(t.campaignId, t.influencerId), uniqueIndex('invitations_qr_uq').on(t.qrToken)]);

// One brand's rating of one influencer for one campaign. The triple is unique: a brand rates a
// person once per campaign and corrects that rating rather than stacking another. Nothing is seeded:
// an unrated influencer has no rows, and the average is null with a count of zero.
export const influencerRatings = pgTable('influencer_ratings', {
  id: id(),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  score: integer('score').notNull(),
  comment: text('comment'),
  createdByUserId: uuid('created_by_user_id').references(() => users.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('influencer_ratings_triple_uq').on(t.brandId, t.campaignId, t.influencerId),
  index('influencer_ratings_influencer_idx').on(t.influencerId),
]);

// One influencer's rating of the organization behind a campaign: the mirror of influencer_ratings.
// The triple is unique, so a person rates an organization once per campaign and corrects that rating
// rather than stacking another. Nothing is seeded: an unrated organization has no rows, and its
// average is null with a count of zero rather than a drawn zero.
export const organizationRatings = pgTable('organization_ratings', {
  id: id(),
  organizationId: uuid('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  overall: integer('overall').notNull(),
  clarity: integer('clarity').notNull(),
  welcome: integer('welcome').notNull(),
  reviewSpeed: integer('review_speed').notNull(),
  tags: jsonb('tags').$type<string[]>().notNull().default([]),
  comment: text('comment'),
  // Whether the review carries her name. A rating with this off still counts; it just has no author.
  showName: boolean('show_name').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('organization_ratings_triple_uq').on(t.organizationId, t.campaignId, t.influencerId),
  index('organization_ratings_org_idx').on(t.organizationId),
]);

// One bank-transfer receipt a brand submits for a campaign. An admin approves or rejects it, and
// approval is what activates the campaign, so the two rows move together in one transaction.
export const campaignPayments = pgTable('campaign_payments', {
  id: id(),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  amount: integer('amount').notNull(),
  // The budget this payment was computed on. The fee included is `amount - budget` by construction, so
  // the release row never has to invert the rounding and a later edit to the campaign's budget cannot
  // rewrite what the brand already paid. Null on rows written before the column existed.
  budget: integer('budget'),
  currency: varchar('currency', { length: 3 }).notNull(),
  // The rate applied when this receipt was submitted, in basis points (1000 = 10%). Stored, never
  // recomputed: changing the setting later must not rewrite what a brand was already quoted.
  feeRateBp: integer('fee_rate_bp'),
  // The three figures the total is made of. The influencer cost is the sum of the agreed prices over the
  // invitations that reached an agreement; the service fee is the platform's rate on that cost, never on
  // the brief's budget; VAT is null until the platform settles what VAT is, which is not the same as a
  // rate of zero. Null on rows written before the columns existed.
  influencerCost: integer('influencer_cost'),
  serviceFee: integer('service_fee'),
  vatAmount: integer('vat_amount'),
  // The VAT rate the amount was computed with, stored beside the fee rate for the same reason: history
  // must not move when a country's rate does.
  vatRateBp: integer('vat_rate_bp'),
  // The two numbers a GIFT or VOUCHER receipt was charged on: the country's fixed fee per participant and
  // the participant count it was multiplied by. Stored rather than recomputed, so a paid campaign reads
  // back what it cost and not what today's country setting would charge. Null for CASH and on rows
  // written before the columns existed.
  giftFeeAmount: integer('gift_fee_amount'),
  giftParticipants: integer('gift_participants'),
  // Null when the campaign was paid for out of the brand's balance: nothing was transferred, so there is no
  // receipt to point at, and a made-up key would be a receipt nobody can open.
  receiptKey: text('receipt_key'),
  reference: text('reference'),
  // Where the money came from, for the methods that are not a plain bank transfer. A receipt alone cannot be
  // matched to a statement without the address the brand sent it from, which is the thing an admin looks for.
  // Exactly one set is filled according to the method; all three stay null for a bank transfer and a balance.
  instapayAddress: text('instapay_address'),
  walletProvider: walletProvider('wallet_provider'),
  walletPhone: text('wallet_phone'),
  status: paymentStatus('status').notNull().default('SUBMITTED'),
  // Which door the money came through: a bank transfer the platform received, or the brand's own balance.
  fundingSource: paymentFundingSource('funding_source').notNull().default('TRANSFER'),
  // CAMPAIGN is the payment that starts the campaign: one per campaign, and the one every campaign-level read
  // means. TOPUP pays only for influencers added later and never changes the campaign's state.
  kind: varchar('kind', { length: 10 }).notNull().default('CAMPAIGN'),
  submittedByUserId: uuid('submitted_by_user_id').notNull().references(() => users.id),
  submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
  reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewNote: text('review_note'),
  // Who checked that the transfer actually landed, and when. Separate from `reviewedBy` because they are
  // separate acts: verification is a person reading a bank statement, the approval is the decision that
  // follows it, and the approval refuses until this is set.
  verifiedByUserId: uuid('verified_by_user_id').references(() => users.id),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
}, (t) => [index('campaign_payments_campaign_idx').on(t.campaignId), index('campaign_payments_status_idx').on(t.status)]);

// What the platform owes one influencer for one campaign, written when the agreement completes.
//
// The amount is snapshotted at accrual and the currency copied from the campaign: a later edit to the
// campaign must not rewrite what a person was promised, and a settlement never converts. One live row per
// invitation (a partial unique index), because an invitation that completes twice is a bug, and a
// correction is another row pointing at this one rather than an edit.
/**
 * A settlement statement frozen at the moment its campaign closed.
 *
 * The live statement is a view of the settlement ledger, which is right while a campaign is open and wrong once
 * a brand has filed the document: a later void or reversal would rewrite a page that has already been sent to
 * somebody's accountant. So closing a campaign writes the figures as they stood, and the read serves the frozen
 * row for a closed campaign and the live view for an open one.
 */
export const settlementStatements = pgTable('settlement_statements', {
  id: id(),
  settlementId: uuid('settlement_id').notNull().references(() => settlements.id, { onDelete: 'cascade' }),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  // The number she was shown while the campaign was open. A document whose number changes is not a document.
  invoiceNumber: text('invoice_number').notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
  currency: varchar('currency', { length: 3 }).notNull(),
  amount: integer('amount').notNull(),
  taxCountryCode: varchar('tax_country_code', { length: 2 }),
  // Null when no rate was set. That is not a rate of zero, and the statement says so in words.
  taxRateBp: integer('tax_rate_bp'),
  // Computed and stored: a rate with no tax beside it is a number nobody can use.
  taxAmount: integer('tax_amount'),
  gross: integer('gross'),
  statusAtClose: text('status_at_close').notNull(),
}, (t) => [
  uniqueIndex('settlement_statements_settlement_idx').on(t.settlementId),
  index('settlement_statements_campaign_idx').on(t.campaignId),
  index('settlement_statements_influencer_idx').on(t.influencerId),
]);

/**
 * One row per participant whose gift or voucher fee has been charged.
 *
 * The fee is charged on the payment and this records who it was charged for, so a participant can never be
 * charged twice in a campaign: the unique key is the participant, not the payment, because the money can come
 * through a top-up and then through a resubmitted campaign receipt. Written when the covering payment is
 * approved, which is when the fee becomes final, and it names that payment so the charge can be traced back.
 */
export const campaignGiftFeeAccruals = pgTable('campaign_gift_fee_accruals', {
  id: id(),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  invitationId: uuid('invitation_id').notNull().references(() => invitations.id, { onDelete: 'cascade' }),
  paymentId: uuid('payment_id').references(() => campaignPayments.id, { onDelete: 'set null' }),
  amount: integer('amount').notNull(),
  currency: varchar('currency', { length: 3 }).notNull(),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('campaign_gift_fee_accruals_participant_uq').on(t.campaignId, t.invitationId),
  index('campaign_gift_fee_accruals_campaign_idx').on(t.campaignId),
]);

export const settlements = pgTable('settlements', {
  id: id(),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  invitationId: uuid('invitation_id').notNull().references(() => invitations.id, { onDelete: 'cascade' }),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  currency: varchar('currency', { length: 3 }).notNull(),
  amount: integer('amount').notNull(),
  // How much of this row has actually been sent. PAID means paid in full; a row paid in part stays
  // PAYABLE and owes the remainder. The wallet can pay a sum that does not match a row, so a row has
  // to be able to say what is left of it without a second balance existing anywhere.
  paidAmount: integer('paid_amount').notNull().default(0),
  basis: settlementBasis('basis').notNull(),
  status: settlementStatus('status').notNull().default('ACCRUED'),
  agreedAt: timestamp('agreed_at', { withTimezone: true }).notNull().defaultNow(),
  payableAt: timestamp('payable_at', { withTimezone: true }),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  paidByUserId: uuid('paid_by_user_id').references(() => users.id),
  paymentReference: text('payment_reference'),
  voidedAt: timestamp('voided_at', { withTimezone: true }),
  voidReason: text('void_reason'),
  // Why a row that was payable is not payable any more, in the words the person who reads the ledger can
  // act on. A rejection that silently takes money off a row is the thing this column exists to prevent:
  // the row goes back to accrued and this says what to do about it.
  unpayableReason: text('unpayable_reason'),
  reversalOfId: uuid('reversal_of_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index('settlements_campaign_idx').on(t.campaignId),
  index('settlements_influencer_idx').on(t.influencerId),
  index('settlements_status_idx').on(t.status),
  // A paid row is reversed once. Two admins pressing the button at the same moment would otherwise
  // each write a reversal and owe the person twice.
  uniqueIndex('settlements_reversal_uq').on(t.reversalOfId).where(sql`${t.reversalOfId} is not null and ${t.status} <> 'VOID'`),
]);

// One request to send an influencer the money the ledger already owes her, and the admin's decision on
// it. The row is the reservation: while it is REQUESTED its amount is held against her wallet, so the
// same money cannot be requested twice. Nothing here pays out by itself: an admin makes the transfer
// and approves with its reference, and that approval is what pays the settlement rows behind it.
/**
 * Where an influencer's money goes, saved once instead of typed on every request.
 *
 * The withdrawal row already carries the destination it was paid to, and it has to: a request is a record of
 * where money went, not a pointer to a setting that can change afterwards. This table is the other half - what
 * she uses next time - so the withdraw screen fills the form instead of asking again. One default per
 * influencer, enforced by a partial unique index rather than by a convention.
 */
export const influencerPayoutMethods = pgTable('influencer_payout_methods', {
  id: id(),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  method: withdrawalMethod('method').notNull(),
  // The same three rails as a withdrawal, and the same rule: exactly one set is filled, which the check
  // constraint below enforces so no writer can save a bank row that carries a wallet number.
  iban: text('iban'),
  instapayAddress: text('instapay_address'),
  walletProvider: walletProvider('wallet_provider'),
  walletPhone: text('wallet_phone'),
  // What she calls it, so two bank accounts can be told apart without reading the IBAN.
  label: text('label'),
  isDefault: boolean('is_default').notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index('influencer_payout_methods_influencer_idx').on(t.influencerId),
  uniqueIndex('influencer_payout_methods_default_uq').on(t.influencerId).where(sql`${t.isDefault}`),
  check(
    'influencer_payout_methods_rail_ck',
    sql`(${t.method} = 'BANK_TRANSFER' and ${t.iban} is not null and ${t.instapayAddress} is null and ${t.walletPhone} is null)
      or (${t.method} = 'INSTAPAY' and ${t.instapayAddress} is not null and ${t.iban} is null and ${t.walletPhone} is null)
      or (${t.method} = 'WALLET' and ${t.walletProvider} is not null and ${t.walletPhone} is not null and ${t.iban} is null and ${t.instapayAddress} is null)`,
  ),
]);

/**
 * Where a brand pays from, saved once instead of typed into every receipt.
 *
 * The brand-side twin of `influencer_payout_methods`, and the same shape on purpose: one rail per row, the
 * destination that rail needs, and one default per brand enforced by a partial unique index rather than by a
 * convention. What differs is the vocabulary - `TRANSFER` / `INSTAPAY` / `DIGITAL_WALLET`, the words the
 * payment itself speaks - and the owner, which is the brand rather than the influencer.
 *
 * No card is stored here and none can be: there is no card number, no expiry and no CVV column, because a
 * saved card needs a vault this product does not have.
 */
export const brandPaymentMethods = pgTable('brand_payment_methods', {
  id: id(),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  method: brandPaymentMethod('method').notNull(),
  // Exactly one rail's destination, enforced by the check constraint below so no writer can save a TRANSFER
  // row that carries a wallet number.
  iban: text('iban'),
  instapayAddress: text('instapay_address'),
  walletProvider: walletProvider('wallet_provider'),
  walletPhone: text('wallet_phone'),
  // What the brand calls it, so two accounts can be told apart without reading the IBAN.
  label: text('label'),
  isDefault: boolean('is_default').notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index('brand_payment_methods_brand_idx').on(t.brandId),
  uniqueIndex('brand_payment_methods_default_uq').on(t.brandId).where(sql`${t.isDefault}`),
  check(
    'brand_payment_methods_rail_ck',
    sql`(${t.method} = 'TRANSFER' and ${t.iban} is not null and ${t.instapayAddress} is null and ${t.walletPhone} is null)
      or (${t.method} = 'INSTAPAY' and ${t.instapayAddress} is not null and ${t.iban} is null and ${t.walletPhone} is null)
      or (${t.method} = 'DIGITAL_WALLET' and ${t.walletProvider} is not null and ${t.walletPhone} is not null and ${t.iban} is null and ${t.instapayAddress} is null)`,
  ),
]);

/**
 * What a withdrawal rail charges to move money out, one row per method and currency.
 *
 * An amount, not a rate: the platform's other fee (`campaignPayments.feeRateBp`) is a commission - a share of a
 * transaction - while this is a rail's charge for moving funds, which does not shrink because the withdrawal did.
 * Two kinds of fee, deliberately shaped differently. A rail that ever charges a percentage needs its own column,
 * not this one made polymorphic.
 *
 * Keyed by (method, currency) because a balance is per currency: a charge of 10 is not 10 in another currency. A
 * pair with no row is not free - the read answers no fee and a withdrawal refuses by name, because a price nobody
 * configured is not a price of zero.
 */
export const withdrawalMethodFees = pgTable('withdrawal_method_fees', {
  method: withdrawalMethod('method').notNull(),
  currency: varchar('currency', { length: 3 }).notNull(),
  feeAmount: integer('fee_amount').notNull().default(0),
  /** Who set the price. A fee a person sees and nobody can attribute is the number in a screenshot with no answer. */
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  primaryKey({ columns: [t.method, t.currency] }),
  check('withdrawal_method_fees_amount_ck', sql`${t.feeAmount} >= 0`),
]);

export const withdrawals = pgTable('withdrawals', {
  id: id(),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  currency: varchar('currency', { length: 3 }).notNull(),
  /** What leaves her wallet: the reserved amount. The fee comes out of this, so what lands is amount - feeAmount. */
  amount: integer('amount').notNull(),
  /**
   * The rail's charge as it stood when this was requested, copied from `withdrawalMethodFees`. A snapshot, not a
   * reference: the fee table says what a rail costs today, and this says what this person was charged.
   */
  feeAmount: integer('fee_amount').notNull().default(0),
  method: withdrawalMethod('method').notNull(),
  // Exactly one rail's destination is filled, which the table's own check constraint enforces so no
  // writer can leave a request that says BANK_TRANSFER and carries a wallet number.
  iban: text('iban'),
  instapayAddress: text('instapay_address'),
  walletProvider: walletProvider('wallet_provider'),
  walletPhone: text('wallet_phone'),
  status: withdrawalStatus('status').notNull().default('REQUESTED'),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  decidedByUserId: uuid('decided_by_user_id').references(() => users.id),
  transferReference: text('transfer_reference'),
  decisionReason: text('decision_reason'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('withdrawals_influencer_idx').on(t.influencerId), index('withdrawals_status_idx').on(t.status)]);

// The brand's wallet: one row per movement of a brand's money, and no balance column anywhere.
//
// The balance is the sum of these rows on every read, the same rule the influencer's wallet follows, so
// the wallet cannot drift from the ledger behind it. A row is never edited after it is written: a
// correction is another row pointing at the one it corrects, and the unique indexes in the migration make
// the two moves that must happen once (a campaign's release, a settlement's return) impossible to repeat.
export const brandLedgerEntries = pgTable('brand_ledger_entries', {
  id: id(),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  currency: varchar('currency', { length: 3 }).notNull(),
  kind: brandLedgerKind('kind').notNull(),
  // Always positive. Which way the money moved is the kind, so nothing has to read a minus sign to know.
  amount: integer('amount').notNull(),
  campaignId: uuid('campaign_id').references(() => campaigns.id, { onDelete: 'cascade' }),
  paymentId: uuid('payment_id').references(() => campaignPayments.id, { onDelete: 'set null' }),
  // The self-serve top-up this money arrived through. A transfer that paid for a campaign points at its payment;
  // a transfer that filled the wallet points here instead, and a partial unique index makes it one row per top-up,
  // so an admin pressing confirm twice cannot credit twice.
  topupId: uuid('topup_id'),
  settlementId: uuid('settlement_id').references(() => settlements.id, { onDelete: 'set null' }),
  // Why it moved, in the words the brand reads on the wallet screen.
  reason: text('reason').notNull(),
  // The bank reference for a transfer in or a refund out: the proof that the money really moved.
  externalRef: text('external_ref'),
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  reversalOfId: uuid('reversal_of_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index('brand_ledger_brand_idx').on(t.brandId),
  index('brand_ledger_campaign_idx').on(t.campaignId),
  index('brand_ledger_topup_idx').on(t.topupId),
]);

/**
 * A brand filling its own wallet: money it sent the platform, with the receipt that proves it.
 *
 * The row is the intent and the proof in one, because the brand uploads the receipt as it submits - there is no
 * separate "reference issued, waiting for a transfer" state to go stale. Nothing about the wallet changes while
 * the row is SUBMITTED: the single TRANSFER_IN ledger entry is written at CONFIRMED and only then, and a
 * CANCELLED row writes nothing at all, so a refusal needs no reversing entry and the balance can never show money
 * the platform has not checked.
 *
 * `reference` is the platform's own handle for the transfer: unique, printed to the brand, and what an admin
 * matches against a statement. `statementReference` is the bank's side, typed by whoever confirmed it.
 */
export const walletTopups = pgTable('wallet_topups', {
  id: id(),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  // What the brand says it sent, in minor units, like every other money column here.
  amount: integer('amount').notNull(),
  currency: varchar('currency', { length: 3 }).notNull(),
  method: walletTopupMethod('method').notNull(),
  // The platform's handle for this top-up. Unique across the table: two rows cannot share one reference, which is
  // the first of the guards against crediting the same money twice.
  reference: varchar('reference', { length: 24 }).notNull(),
  // Where the money came from, when the rail needs it. A bank transfer leaves all three null, as a campaign
  // receipt does.
  instapayAddress: text('instapay_address'),
  walletProvider: walletProvider('wallet_provider'),
  walletPhone: text('wallet_phone'),
  // The uploaded receipt, in the brand's own prefix. Required at submission: a top-up nobody can look at is a
  // number somebody typed.
  receiptKey: text('receipt_key').notNull(),
  status: walletTopupStatus('status').notNull().default('SUBMITTED'),
  submittedByUserId: uuid('submitted_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
  decidedByUserId: uuid('decided_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  // The bank's own reference for the transfer, as the person who read the statement typed it. Null on a
  // cancellation, which has no transfer behind it.
  statementReference: text('statement_reference'),
  // Why it was refused, in the words the brand reads on its own row. Required on a cancellation: a brand whose
  // transfer is refused and told nothing sees money it sent disappear, which reads as theft rather than process.
  cancelReason: text('cancel_reason'),
  // The ledger row this top-up became. One, written in the confirming transaction, never edited.
  ledgerEntryId: uuid('ledger_entry_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('wallet_topups_reference_uq').on(t.reference),
  index('wallet_topups_brand_idx').on(t.brandId),
  index('wallet_topups_status_idx').on(t.status),
]);

// What goes back to the brand when its campaign closes: the budget that was never committed, plus the
// fee that was charged on money that never settled. One row per campaign, written in the transaction
// that closes it, and never edited: the amounts are the arithmetic of that moment, stored.
export const campaignReleases = pgTable('campaign_releases', {
  id: id(),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  paymentId: uuid('payment_id').notNull().references(() => campaignPayments.id),
  currency: varchar('currency', { length: 3 }).notNull(),
  // From the payment, not from the campaign: editing the budget afterwards changes neither.
  budget: integer('budget').notNull(),
  feeRateBp: integer('fee_rate_bp').notNull(),
  feePaid: integer('fee_paid').notNull(),
  settled: integer('settled').notNull(),
  feeOnSettled: integer('fee_on_settled').notNull(),
  unusedBudget: integer('unused_budget').notNull(),
  feeDifference: integer('fee_difference').notNull(),
  // unusedBudget + feeDifference: the amount the platform owes the brand back.
  released: integer('released').notNull(),
  // Agreed work that never became payable. Not part of `settled`, and left as it was: recorded so the
  // difference between "closed with work owed" and "closed clean" is readable later.
  accruedAtClose: integer('accrued_at_close').notNull().default(0),
  // Which close wrote it: a brand or the platform, closing as completed or canceling. Cancellation
  // releases too, and the row says which door it came through.
  // VAT, which the release never carried: it is charged on cost plus fee, so the money a campaign never
  // spent carries VAT that the brand does not owe either. `vatDifference` is what that leaves to give back.
  vatRateBp: integer('vat_rate_bp'),
  vatPaid: integer('vat_paid').notNull().default(0),
  vatOnSettled: integer('vat_on_settled').notNull().default(0),
  vatDifference: integer('vat_difference').notNull().default(0),
  // What voided settlements on this campaign had already returned to the wallet before it closed, so the
  // release nets it out instead of giving the same money back twice.
  returned: integer('returned').notNull().default(0),
  closedPath: text('closed_path').notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex('campaign_releases_campaign_uq').on(t.campaignId)]);

export const coverages = pgTable('coverages', {
  id: id(),
  invitationId: uuid('invitation_id').notNull().references(() => invitations.id, { onDelete: 'cascade' }),
  platform: platformKey('platform').notNull(),
  format: text('format').notNull(),
  // What this row delivers, as a stable key: the platform and format by default, or a key the
  // influencer supplies when the campaign owes more than one piece of the same shape. The key is what
  // the publish gate counts, so a resubmission replaces a row instead of stacking a second decision
  // onto the same piece of work.
  deliverableKey: text('deliverable_key').notNull(),
  // The row this submission replaces. A rejected row stays as history and is never the row that
  // publishes: only the newest row for a key is read by the gate.
  supersedesId: uuid('supersedes_id').references((): AnyPgColumn => coverages.id),
  url: text('url'),
  mediaKey: text('media_key'),
  status: coverageStatus('status').notNull().default('PENDING'),
  feedback: text('feedback'),
  // The post's own counters, as read from the platform at its stored URL. Nullable with no default:
  // a post nobody has read has no reading, and that is not the same as a post with zero views.
  views: integer('views'),
  likes: integer('likes'),
  comments: integer('comments'),
  shares: integer('shares'),
  saves: integer('saves'),
  /**
   * The post as the platform published it, copied before the link dies (WORK.md items 26-27).
   *
   * One document read as a whole - caption, hashtags, mentions, links, media, times - so it is jsonb rather than
   * eight columns nobody queries one at a time. Null means nobody has archived this coverage yet.
   */
  archivedSnapshot: jsonb('archived_snapshot'),
  /** When that copy was taken. Its presence is what makes the snapshot write-once: a row with one is never rewritten. */
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  /**
   * Whether the media is in our own storage: NOT_ARCHIVED, ARCHIVED or FAILED.
   *
   * Three states because a retry has to tell "nobody has tried" from "it failed and is worth another attempt",
   * and because a failed archive must not fail the numbers read - so it cannot be an exception.
   */
  mediaArchiveStatus: text('media_archive_status').notNull().default('NOT_ARCHIVED'),
  /**
   * When the archive last tried, whether it worked or not, and why it did not.
   *
   * The status alone cannot pace a retry: FAILED with no attempt time would be retried on every sweep forever, and
   * a metered provider is what a retry costs. The note is the same shape as `metricsNote` - a post whose media
   * never arrived has to say why rather than look like one nobody tried.
   */
  archiveAttemptedAt: timestamp('archive_attempted_at', { withTimezone: true }),
  archiveNote: text('archive_note'),
  /**
   * A deletion the platform confirmed, and when. A 404 is a deletion; a rate limit or a 5xx is not, and neither
   * may set this. The media and the snapshot survive it - that is the whole point of having them.
   */
  isDeletedOnPlatform: boolean('is_deleted_on_platform').notNull().default(false),
  deletedDetectedAt: timestamp('deleted_detected_at', { withTimezone: true }),
  /** The platform's own id for the post, when the provider reports one. */
  platformPostId: text('platform_post_id'),
  // When the counters were last read, and why they could not be when they could not. Both stay null
  // until something reads the post, so a row that was never read says so instead of implying a zero.
  metricsReadAt: timestamp('metrics_read_at', { withTimezone: true }),
  metricsNote: text('metrics_note'),
  // Who decided: the kind is the fact an audit asks for, and the id is the person when the request
  // carried one. A decision with no identity is UNKNOWN, never assumed to be the brand.
  deciderKind: coverageDeciderKind('decider_kind'),
  reviewedBy: uuid('reviewed_by').references(() => users.id),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  createdAt: createdAt(),
});

/**
 * A comment on a deliverable: the conversation, not the decision.
 *
 * The coverage's own `feedback` column is the brand's decision note and is replaced every time the
 * deliverable is reviewed. A comment is the other thing a brand needs on a revision request, which is
 * to say something without deciding anything, so it is a row that only ever gets added. Nothing in
 * this table changes a status, and no reader may treat the newest comment as a decision.
 */
export const coverageComments = pgTable('coverage_comments', {
  id: id(),
  coverageId: uuid('coverage_id').notNull().references(() => coverages.id, { onDelete: 'cascade' }),
  authorKind: coverageDeciderKind('author_kind').notNull(),
  authorUserId: uuid('author_user_id').references(() => users.id),
  // The name as it read when the comment was written. A display name can change later, and a thread
  // should not silently rewrite what it said last week.
  authorName: text('author_name').notNull(),
  body: text('body').notNull(),
  createdAt: createdAt(),
}, (t) => [index('coverage_comments_coverage_created_idx').on(t.coverageId, t.createdAt)]);

export const campaignDailyMetrics = pgTable('campaign_daily_metrics', {
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  day: date('day').notNull(),
  reach: integer('reach').notNull().default(0),
  clicks: integer('clicks').notNull().default(0),
  couponRedemptions: integer('coupon_redemptions').notNull().default(0),
  visits: integer('visits').notNull().default(0),
  // Reported only by the platforms that publish them. Nullable with no default: a day nobody
  // reported impressions for has no reading, which is not the same as zero impressions.
  impressions: integer('impressions'),
  likes: integer('likes'),
  /**
   * Where the row's figures came from: DEMO, MEASURED, MIXED, or null when nobody has said.
   *
   * Nullable with **no default**, unlike `metric_snapshots.source`. There the default is MEASURED because the only
   * writer is a platform read, so a row that exists is a reading. Here the table is written by the seed and by real
   * activity alike (a click, a coupon, a visit), and defaulting either way would be a claim nobody made: MEASURED
   * would call seeded figures measurements, DEMO would call a real click a fiction. A row whose writer said nothing
   * is unknown, and the reads say so rather than guessing - a label that is right most of the time is worse than no
   * label, because it teaches people to trust the ones that are wrong.
   *
   * MIXED is a row-level state here, not only a window-level one: a day the seed wrote and a real click later landed
   * on carries both, and no single word describes it except that one.
   */
  source: text('source'),
}, (t) => [
  primaryKey({ columns: [t.campaignId, t.day] }),
  check('campaign_daily_metrics_source_ck', sql`${t.source} in ('DEMO', 'MEASURED', 'MIXED')`),
]);

/**
 * One coverage's counters on one day (WORK.md item 36).
 *
 * Keyed by the coverage rather than the campaign, because a campaign's numbers are a sum of posts and a sum cannot
 * tell you which post moved. `campaign_daily_metrics` stays exactly as it is: it answers a different question
 * (what the campaign did that day) and replacing it would make one table serve two.
 *
 * The counters are cumulative as the platform reports them - everything the post has ever had - so the change
 * between two days is computed by `coverage-daily.ts` from two rows, never stored. A row exists only for a day that
 * was actually read: a day with no reading has no row, which is how the series says "nothing here" rather than
 * drawing a zero.
 */
export const coverageDailyMetrics = pgTable('coverage_daily_metrics', {
  coverageId: uuid('coverage_id').notNull().references(() => coverages.id, { onDelete: 'cascade' }),
  day: date('day').notNull(),
  // Nullable with no default: a read that carried no comment count is not a read of zero comments.
  views: integer('views'),
  likes: integer('likes'),
  comments: integer('comments'),
  shares: integer('shares'),
  saves: integer('saves'),
  /** When that day's reading was taken, so a row can say how stale it is without a second lookup. */
  readAt: timestamp('read_at', { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.coverageId, t.day] })]);

export const brandSnapshots = pgTable('brand_snapshots', {
  id: id(),
  campaignId: uuid('campaign_id').notNull().references(() => campaigns.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(), // BEFORE or AFTER
  followers: integer('followers'),
  /**
   * Which organization accounts answered, so two snapshots are only compared like for like.
   *
   * A total with no record of what was added up moves the day our coverage moves: a second platform becomes
   * readable between BEFORE and AFTER and the added audience reads as growth when neither account gained a
   * follower. Null on rows written before the column - their coverage cannot be reconstructed, so a pair with no
   * recorded coverage is reported rather than compared.
   */
  accountIds: uuid('account_ids').array(),
  capturedAt: timestamp('captured_at', { withTimezone: true }).notNull().defaultNow(),
});

// Key/value platform settings: tier thresholds, discovery defaults, country toggles live in countries.
export const platformSettings = pgTable('platform_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: updatedAt(),
});

export const inviteAcceptances = pgTable('invite_acceptances', {
  id: id(),
  inviteId: uuid('invite_id').notNull().references(() => teamInvites.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  acceptedAt: createdAt(),
}, (t) => [uniqueIndex('invite_acceptances_uq').on(t.inviteId)]);

// One row per event per recipient, written where the event itself commits rather than in a second
// pass: a notification that only sometimes exists is worse than none, because people start trusting
// the bell. The admin console's سجل النشاط is a different table with a different promise, and the two
// are never merged: this one is a stream that expires, that one is a record that does not.
export const notifications = pgTable('notifications', {
  id: id(),
  /** The recipient. Brand users and influencers both read a journal; staff have their own stream. */
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  category: notificationCategory('category').notNull(),
  /**
   * The event this row is about, from `NOTIFICATION_EVENTS`. The category is the reader's chip and is coarser
   * than the matrix the console draws, so the gate needs the event itself. Nullable because every row written
   * before the matrix existed has none, and an unnamed row is sent rather than suppressed.
   */
  eventCode: text('event_code'),
  /** The headline the emitter wrote. Never assembled from the category on the client. */
  title: text('title').notNull(),
  /** The sentence, with its own emphasis. `bodyParams` carries the values interpolated into it. */
  body: text('body').notNull(),
  bodyParams: jsonb('body_params').$type<Record<string, string | number>>().notNull().default({}),
  /** What the row is about, and the display names it prints. */
  subjectType: text('subject_type').notNull(),
  subjectId: uuid('subject_id'),
  subjectNames: jsonb('subject_names').$type<{ campaign?: string; brand?: string; branch?: string; influencer?: string }>().notNull().default({}),
  /** Who did it, when it was a person. Initials are the honest fallback: no avatar column exists. */
  actorKind: notificationActorKind('actor_kind'),
  actorId: uuid('actor_id'),
  actorName: text('actor_name'),
  actorInitials: text('actor_initials'),
  /** Null is unread. Read state is per row, because the admin console toggles one row at a time. */
  readAt: timestamp('read_at', { withTimezone: true }),
  status: notificationStatus('status').notNull().default('none'),
  /** Words the client must not invent, such as بانتظار الموافقة or a consumption percentage. */
  statusLabel: text('status_label'),
  deadlineAt: timestamp('deadline_at', { withTimezone: true }),
  amount: integer('amount'),
  currency: text('currency'),
  /** Independent of the status chip: the console's عاجل tag sits on top of it. */
  urgent: boolean('urgent').notNull().default(false),
  /** The row's own action, which cannot be derived from the category. */
  actionLabel: text('action_label').notNull(),
  actionKind: notificationActionKind('action_kind').notNull().default('secondary'),
  actionTarget: text('action_target').notNull(),
  icon: text('icon').notNull(),
  createdAt: createdAt(),
}, (t) => [index('notifications_user_created_idx').on(t.userId, t.createdAt)]);

/**
 * The WhatsApp link the platform holds.
 *
 * One row, enforced by a unique index on a constant: a single number answers for the platform, and two
 * rows would be two sockets fighting over the same account. `heartbeatAt` is written by the process that
 * owns the socket while it is up, and a reader treats anything older than a minute as disconnected -
 * without it a crash-loop and a healthy link look identical from outside.
 *
 * The credentials and the pairing code are sealed, never stored in the clear: a copy of this table must
 * not be enough to take the number over.
 */
export const whatsappSession = pgTable('whatsapp_session', {
  id: id(),
  singleton: boolean('singleton').notNull().default(true),
  credsSealed: text('creds_sealed'),
  /**
   * Baileys' signal keys, sealed under the same key and kept apart from the credentials: keys change
   * constantly while messages move, credentials change when the link is made or refreshed, and one blob
   * for both would mean rewriting the credentials on every key update.
   */
  keysSealed: text('keys_sealed'),
  phoneNumber: text('phone_number'),
  linkedAt: timestamp('linked_at', { withTimezone: true }),
  heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
  qrSealed: text('qr_sealed'),
  qrExpiresAt: timestamp('qr_expires_at', { withTimezone: true }),
  pairRequestedAt: timestamp('pair_requested_at', { withTimezone: true }),
  unlinkRequestedAt: timestamp('unlink_requested_at', { withTimezone: true }),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex('whatsapp_session_singleton_uq').on(t.singleton)]);

/**
 * One message that crossed the WhatsApp line, in either direction.
 *
 * Nothing stored the conversation before this: the console could say the number was linked and could not
 * say a single thing that was said over it. Three facts decide the shape here.
 *
 * The line is on the row. The number that carried the message is stored per row rather than looked up from
 * the session, because the session holds "the number linked now" and a message's line is a fact about the
 * message: re-pairing to another SIM must not relabel yesterday's conversations as having happened on the
 * new one. Today the linked number is a stand-in, and that is exactly the case where the distinction pays.
 *
 * The provider id is the identity. WhatsApp redelivers after a reconnect and the library emits the same
 * message again, so the unique key is (line, provider id) and a second delivery is not a second row.
 *
 * Media is described, never copied. The row says what kind of thing arrived, its type and its caption; the
 * bytes stay on WhatsApp. A console that wants to show a picture later will ask for that one message and
 * store it deliberately, which is a decision nobody has made yet.
 */
export const whatsappMessages = pgTable('whatsapp_messages', {
  id: id(),
  // The number this message arrived on, or was sent from, as WhatsApp registered it (digits, no plus).
  lineNumber: text('line_number').notNull(),
  // The other side of the conversation: a person's jid, or a group's. Not the platform's own jid, so a
  // group message and a direct message can never share a conversation by accident.
  conversationJid: text('conversation_jid').notNull(),
  // WhatsApp's id for this message. The only thing that tells a redelivery from a second sentence.
  providerMessageId: text('provider_message_id').notNull(),
  direction: whatsappMessageDirection('direction').notNull(),
  // Who put the message on the line: the console through the outbox, or the line itself - which is the other
  // side writing to it and the owner writing from their own phone.
  //
  // Required in the type, so a writer that forgets it fails to compile instead of filing a person's words under
  // the platform. The database default exists for the one writer that is not this build - the old container
  // still inserting during a deploy swap - and NOT_RECORDED is the truthful label for a row it writes.
  source: whatsappMessageSource('source').notNull().default('NOT_RECORDED'),
  // How far it got, kept from the provider's own acknowledgements. Required in the type, so a writer states what
  // it knows rather than leaving a reader to assume the best case; the database default is the same swap shim as
  // `source`, and NOT_RECORDED is the truthful label for a row written by a build that did not record one.
  deliveryStatus: whatsappMessageStatus('delivery_status').notNull().default('NOT_RECORDED'),
  // Who wrote it. In a group the sender is the participant, not the group, so this is the column that says
  // whose sentence it is; in a direct chat it repeats the conversation.
  senderJid: text('sender_jid'),
  // The name WhatsApp gave for the sender when the message arrived. Absent for most outbound messages and
  // for anyone who has not shared a profile name, which is why the console falls back to the number.
  senderName: text('sender_name'),
  // What was said. Empty for a media-only message: the body is the words, and a placeholder like
  // "[image]" would be invented text that a search would then match.
  body: text('body').notNull().default(''),
  // IMAGE, VIDEO, AUDIO, DOCUMENT, STICKER, LOCATION or CONTACT, as the payload named it. Null means text.
  mediaKind: text('media_kind'),
  mediaMime: text('media_mime'),
  // A document's file name, or the caption a photo carried. Both are words the sender wrote, so they are
  // kept even though the file itself is not.
  mediaName: text('media_name'),
  mediaCaption: text('media_caption'),
  // When WhatsApp said this message was revoked - deleted for everybody by whoever sent it - and who revoked
  // it. The row stays: a thread with a hole in it cannot answer "what did we say to her", and a delete nobody
  // can audit is the same class of problem as an edit nobody can. What changes is that the API stops serving
  // the body, while the row keeps saying the message was there and when it was taken back.
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedBy: text('revoked_by'),
  // When WhatsApp said this message was edited, or null for one that never was. The words in `body` are always
  // the current ones; what they replaced is in `whatsapp_message_edits`, because a record that silently
  // overwrites is a record that can be quoted back wrongly.
  editedAt: timestamp('edited_at', { withTimezone: true }),
  // When WhatsApp says it was sent, and when this process wrote it down. They differ on a redelivery and on
  // a phone that was offline, and the difference is the only way to notice either.
  sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // The de-duplication key. WhatsApp's ids are unique per message, and pairing the line with the id keeps a
  // re-paired number's ids from colliding with the old one's.
  uniqueIndex('whatsapp_messages_provider_uq').on(t.lineNumber, t.providerMessageId),
  // Every read is "this conversation, newest first", so the index is that shape.
  index('whatsapp_messages_conversation_idx').on(t.conversationJid, t.sentAt),
  // The list and the thread both start at the line, because a re-paired number must not inherit the previous
  // line's conversations. An index that leads with the jid cannot narrow anything by line - a jid is unique
  // across the table - so the line-scoped read needs its own: line first, then the conversation, then time.
  index('whatsapp_messages_line_conversation_idx').on(t.lineNumber, t.conversationJid, t.sentAt),
  // A revoke with no author, or an author with no revoke, is half a fact. The pair moves together or not at
  // all, and the two values are the two things that can take a message back: whoever sent it, or the platform.
  check(
    'whatsapp_messages_revoke_ck',
    sql`(${t.revokedAt} IS NULL AND ${t.revokedBy} IS NULL) OR (${t.revokedAt} IS NOT NULL AND ${t.revokedBy} IN ('SENDER', 'PLATFORM'))`,
  ),
  // A media kind with no type is a card the console cannot draw, and a type with no kind is a file nobody
  // knows how to render. Half of the description is refused here rather than discovered by a screen.
  check(
    'whatsapp_messages_media_ck',
    sql`(${t.mediaKind} IS NULL AND ${t.mediaMime} IS NULL AND ${t.mediaName} IS NULL AND ${t.mediaCaption} IS NULL)
     OR (${t.mediaKind} IS NOT NULL AND ${t.mediaMime} IS NOT NULL)`,
  ),
]);

/**
 * What a message said before it was edited, one row per edit.
 *
 * A single `previous_body` column on the message would keep only the second-to-last lie: WhatsApp lets a
 * message be edited more than once, and the third edit would overwrite the record of the first. So each edit is
 * its own row, holding the text it replaced and the text it became, and the thread can answer "what did this
 * say, and when did it change" for a message edited three times.
 *
 * `message_id` is nullable on purpose. An edit can arrive for a message this deployment never stored - the
 * socket was down when the original came in - and dropping it would leave a thread that cannot say it changed.
 * Such a row is an orphan: it keeps the provider id WhatsApp knows and the text the edit carried, with no
 * previous text because there is none here to keep. It is a record that an edit happened, not a guess at what
 * the message used to be.
 */
export const whatsappMessageEdits = pgTable('whatsapp_message_edits', {
  id: id(),
  // The message this edit belongs to, when this deployment has it. Null is an orphan, and never an error.
  messageId: uuid('message_id').references(() => whatsappMessages.id, { onDelete: 'cascade' }),
  // WhatsApp's id for the message, recorded whatever happened to the row: it is what lets an orphan be joined
  // to the message if the original ever turns up.
  providerMessageId: text('provider_message_id').notNull(),
  // The line the edit arrived on, for the same reason every other WhatsApp table records it: a re-paired
  // number must not inherit the previous line's history.
  lineNumber: text('line_number').notNull(),
  // The text the edit replaced. Null on an orphan: the message was never stored, so there is nothing to keep.
  previousBody: text('previous_body'),
  previousCaption: text('previous_caption'),
  // The text the edit carried. Not null: an edit that says nothing is still an edit, and an empty string is
  // what a message whose words were removed now says.
  newBody: text('new_body').notNull().default(''),
  newCaption: text('new_caption'),
  // When WhatsApp said the edit happened, and when this process wrote it down.
  editedAt: timestamp('edited_at', { withTimezone: true }).notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // A thread's history is read per message, oldest first.
  index('whatsapp_message_edits_message_idx').on(t.messageId, t.editedAt),
  // The orphan lookup: everything recorded for one WhatsApp id on one line, which is how an orphan is found
  // when the message it belongs to finally arrives.
  index('whatsapp_message_edits_provider_idx').on(t.lineNumber, t.providerMessageId, t.editedAt),
]);

/**
 * Every revoke that arrived, including the ones for messages this deployment does not have.
 *
 * The message row carries the state the console reads (`revoked_at`), so this table is not how a thread knows a
 * message was taken back. It exists for the case the state cannot cover: a revoke can arrive for a message that
 * was never stored - the socket was down when it came in, or the revoke and the message crossed - and dropping
 * it would lose the only evidence that somebody took something back. `message_id` is null there, exactly as an
 * orphan edit is, and the row still names the message by the id WhatsApp knows.
 */
export const whatsappMessageRevokes = pgTable('whatsapp_message_revokes', {
  id: id(),
  messageId: uuid('message_id').references(() => whatsappMessages.id, { onDelete: 'cascade' }),
  providerMessageId: text('provider_message_id').notNull(),
  lineNumber: text('line_number').notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }).notNull(),
  // Who took it back. Only the sender can revoke today; the platform's own delete is the other value, and it is
  // in the check constraint on the message row so a row cannot claim an author that is not one of the two.
  revokedBy: text('revoked_by').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('whatsapp_message_revokes_message_idx').on(t.messageId),
  index('whatsapp_message_revokes_provider_idx').on(t.lineNumber, t.providerMessageId),
]);

/**
 * A message the console asked the platform to send, and what became of it.
 *
 * The api process does not own the WhatsApp socket - the worker does, one socket per deployment behind an
 * advisory lock - so a route cannot call sendMessage itself. This table is the seam the pair and unlink
 * requests already use, given a status so the console has something to draw and a result so it can tell a
 * message that was accepted from one WhatsApp refused. A send is a fact that has to survive the worker
 * restarting between the request and the send, which is why it is a row and not a queue job.
 *
 * `idempotency_key` is required rather than optional: a double click, a retried request after a timeout and a
 * console that resends on reconnect all look the same from here, and without the key they are three messages
 * to a real person. The unique index makes the second one answer with the first one's row.
 *
 * `attempts` is the claim's evidence. A row in SENDING whose attempts stopped climbing is a worker that died
 * mid-send, which is the one case where the message may or may not have reached WhatsApp - the console is told
 * exactly that rather than being shown a message it cannot vouch for.
 */
export const whatsappOutbox = pgTable('whatsapp_outbox', {
  id: id(),
  // The line the console meant. Recorded at request time, like a stored message's, so a re-paired number does
  // not relabel a request that was made on the old one.
  lineNumber: text('line_number').notNull(),
  conversationJid: text('conversation_jid').notNull(),
  body: text('body').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  status: whatsappOutboxStatus('status').notNull().default('PENDING'),
  // WhatsApp's id for the message that went out, written in the same step as SENT so a row that claims to be
  // sent and has no id is impossible to read as a successful send.
  providerMessageId: text('provider_message_id'),
  // Why it failed, in the socket's own words. Kept rather than overwritten by a retry: the console shows the
  // last reason, and a person deciding whether to try again needs to know what the platform was told.
  error: text('error'),
  attempts: integer('attempts').notNull().default(0),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
}, (t) => [
  uniqueIndex('whatsapp_outbox_idempotency_uq').on(t.lineNumber, t.idempotencyKey),
  // The poll asks one question: what is still waiting on this line, oldest first.
  index('whatsapp_outbox_pending_idx').on(t.lineNumber, t.status, t.requestedAt),
]);


/**
 * A brand's request to leave, and the money it is owed when it asked.
 *
 * Two decisions are stored here rather than derived. The balance is a snapshot taken at the moment of the
 * request, because the manual review has to see what was owed then - not what is left after somebody spent it
 * in the days between the request and the review. And the request is a row with a status rather than a flag on
 * the brand, because "someone looked at it" and "the money went back" are different facts and a flag cannot say
 * both.
 *
 * An open request freezes spend: no new campaign submitted, no top-up approved, nothing paid out of the wallet.
 * That is what makes the snapshot mean anything - a closure request that lets the brand keep trading turns the
 * number in the review into decoration. Withdrawing lifts the freeze in the same transaction and leaves this row
 * behind with its snapshot, so the history still says what was owed when it was asked.
 */
export const brandClosureRequests = pgTable('brand_closure_requests', {
  id: id(),
  brandId: uuid('brand_id').notNull().references(() => brands.id, { onDelete: 'cascade' }),
  // Who asked. Nullable so the request outlives the account that made it.
  requestedByUserId: uuid('requested_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  reason: text('reason'),
  /**
   * The wallet, per currency, as it stood when the request was written: `[{ currency, available }]`.
   *
   * Stored rather than derived for the reason above, and per currency because nothing on this platform converts
   * - a single total across two currencies would be a number with an invented exchange rate behind it.
   */
  balance: jsonb('balance').notNull().default([]),
  status: brandClosureStatus('status').notNull().default('PENDING'),
  reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  // The ledger entry that sent the money back. One request returns once, and this is what ties the two.
  refundEntryId: uuid('refund_entry_id').references(() => brandLedgerEntries.id, { onDelete: 'set null' }),
  withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  // One open request per brand: two of them is two people reviewing the same money.
  uniqueIndex('brand_closure_requests_open_uq').on(t.brandId).where(sql`${t.status} = 'PENDING'`),
  index('brand_closure_requests_brand_idx').on(t.brandId, t.createdAt),
]);

/**
 * One app install that can receive an OS-level notification. The token is the platform's own: an FCM
 * registration token on Android, an APNs device token on iOS.
 *
 * The token is unique across users on purpose. A handset is not owned by an account: when somebody
 * else signs in on the same one, the row moves to them, so a notification about the previous account
 * can never land on the next person's lock screen. Nothing is deleted on sign-out; the row is marked
 * revoked, because a token that stopped working is a fact worth keeping.
 */
/**
 * The console's notification matrix, stored: one row per event and channel.
 *
 * A pair with no row answers its shipped default rather than "nothing", so the screen can draw every switch and
 * the seed is a convenience rather than the source of truth. `enabled` is the whole row: there is no third state,
 * because a switch a person has not touched is the default, and the default is written down in code.
 */
export const notificationPreferences = pgTable('notification_preferences', {
  eventCode: text('event_code').notNull(),
  channel: text('channel').notNull(),
  enabled: boolean('enabled').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.eventCode, t.channel] })]);

export const deviceTokens = pgTable('device_tokens', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  platform: devicePlatform('platform').notNull(),
  token: text('token').notNull(),
  /** What the app reported about itself, so a token that fails on an old build can be identified. */
  appVersion: text('app_version'),
  /**
   * A web subscription's two keys. `token` holds the endpoint for a browser and a device token for a
   * phone: both are opaque strings the provider issued, and the unique index on them is the same
   * promise either way. The keys are null on a phone, which needs none.
   */
  p256dh: text('p256dh'),
  auth: text('auth'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  /** Last time this install registered or refreshed its token. */
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  /** Set when the provider says the token is dead, or when she signs out. */
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (t) => [uniqueIndex('device_tokens_token_uq').on(t.token), index('device_tokens_user_idx').on(t.userId)]);

/**
 * What happened to one push, for one device. The journal row is the notification; this is the
 * delivery attempt, kept so "she never got it" is answered with the provider's own code instead of
 * a shrug, and so a dead token is visible before it is pruned.
 */
export const pushDeliveries = pgTable('push_deliveries', {
  id: id(),
  notificationId: uuid('notification_id').references(() => notifications.id, { onDelete: 'set null' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').references(() => deviceTokens.id, { onDelete: 'cascade' }),
  platform: devicePlatform('platform').notNull(),
  status: pushDeliveryStatus('status').notNull(),
  /** FCM's own name for the accepted message. */
  providerMessageId: text('provider_message_id'),
  /** The provider's error code (UNREGISTERED, SENDER_ID_MISMATCH, ...) or our own skip reason. */
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  createdAt: createdAt(),
}, (t) => [
  index('push_deliveries_notification_idx').on(t.notificationId),
  index('push_deliveries_user_idx').on(t.userId, t.createdAt),
]);

/**
 * One email the notification matrix sent, or decided not to send.
 *
 * The matrix's third channel. The journal writes a row and push writes a delivery row per device; email had no
 * record because nothing sent it, and a switch that is on with no sender is a promise the platform does not keep.
 * A SKIPPED row is kept rather than dropped: "we decided not to" and "we never tried" are different facts, and the
 * difference is the whole value of the record.
 */
export const notificationEmails = pgTable('notification_emails', {
  id: id(),
  notificationId: uuid('notification_id').references(() => notifications.id, { onDelete: 'set null' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  toAddress: text('to_address').notNull(),
  status: text('status').notNull(),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  createdAt: createdAt(),
}, (t) => [
  index('notification_emails_notification_idx').on(t.notificationId),
  index('notification_emails_user_idx').on(t.userId, t.createdAt),
]);

/**
 * The record, not the stream. Every row is written for one audience: BRAND rows are read by the
 * organization named on the row, PLATFORM rows only by the platform, and a platform-only action (a
 * settings change, a decision) carries no organization at all. The notification journal is a different
 * table with a different promise: it keeps a window and a read state per person, and this one keeps
 * everything and nothing marks it read.
 *
 * Append-only is enforced by a trigger in the migration, not by a grant. The application connects as
 * the role that runs the migrations, so it owns this table and a REVOKE would enforce nothing while
 * reading like a guarantee.
 */
export const auditEvents = pgTable('audit_events', {
  id: id(),
  scope: auditScope('scope').notNull(),
  /**
   * Required when the scope is BRAND: a brand row with no organization belongs to nobody, so nobody may
   * read it. Deliberately not a foreign key: a cascade would delete the record with the organization and
   * a set-null would rewrite it, and this table is the one that must not change after it is written. The
   * id is kept as the value it was, so the row still says which organization it was about.
   */
  organizationId: uuid('organization_id'),
  /** Null for a system action: the no-show sweep and a migration have no person behind them. */
  actorUserId: uuid('actor_user_id'),
  actorKind: auditActorKind('actor_kind').notNull(),
  /** A stable code such as PAYMENT_APPROVED, never a sentence: the screen renders the words. */
  action: text('action').notNull(),
  subjectKind: text('subject_kind').notNull(),
  subjectId: uuid('subject_id').notNull(),
  /** Written for the audience the scope names; a brand row never carries a platform note. */
  metadata: jsonb('metadata').notNull().default(sql`'{}'::jsonb`),
  /**
   * The address the request came from, as the edge in front of us reported it. Null on every row written
   * before this column existed: the fact was never captured, so there is nothing to backfill it from and
   * nothing here is guessed. A null is drawn as "not recorded", which is the truth about those rows.
   */
  ipAddress: text('ip_address'),
  /**
   * Where that address came from: CF_HEADER, FORWARDED or SOCKET. A header is set by the caller unless the
   * origin refuses traffic that did not come through Cloudflare, so a value without its provenance would be
   * an unlabelled claim. Null exactly when the address is null.
   */
  ipSource: text('ip_source'),
  /**
   * What the subject looked like before and after, as columns rather than as keys every writer invents
   * in metadata. "Who changed this, when, and from what to what" is the question this table exists to
   * answer, and the last half of it has to be the same shape whichever action wrote the row.
   */
  fromValue: jsonb('from_value'),
  toValue: jsonb('to_value'),
  createdAt: createdAt(),
}, (t) => [
  check('audit_events_brand_has_org', sql`${t.scope} <> 'BRAND' or ${t.organizationId} is not null`),
  check('audit_events_actor_is_whole', sql`(${t.actorKind} = 'USER' and ${t.actorUserId} is not null) or (${t.actorKind} = 'SYSTEM' and ${t.actorUserId} is null)`),
  index('audit_events_org_idx').on(t.organizationId, t.createdAt),
  index('audit_events_created_idx').on(t.createdAt),
  /** "What happened to this thing", which is what a detail screen asks: one indexed read. */
  index('audit_events_subject_idx').on(t.subjectKind, t.subjectId, t.createdAt),
]);

/**
 * Her ask to be verified, kept apart from the two facts it is easily confused with: `is_verified` is the
 * badge and the only truth for it, and `approval_status` is the signup gate. Every request is a row, so a
 * rejection followed by a new request is two rows and the newest one is the current state; a refused
 * verification therefore never reads as a refused signup.
 *
 * At most one request is open at a time, which the partial unique index below enforces rather than the
 * service: two taps on the same button must not put two rows in an admin's queue.
 */
export const verificationRequests = pgTable('verification_requests', {
  id: id(),
  influencerId: uuid('influencer_id').notNull().references(() => influencers.id, { onDelete: 'cascade' }),
  status: verificationRequestStatus('status').notNull().default('PENDING'),
  /** What she wrote when asking. Optional: a request is the ask, not an essay. */
  note: text('note'),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  decidedByUserId: uuid('decided_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  /** Why it was refused, on the request rather than on the profile: the app shows it to her. */
  decisionReason: text('decision_reason'),
}, (t) => [
  uniqueIndex('verification_requests_open_uq').on(t.influencerId).where(sql`${t.status} = 'PENDING'`),
  index('verification_requests_influencer_idx').on(t.influencerId, t.requestedAt),
  index('verification_requests_status_idx').on(t.status, t.requestedAt),
]);

/**
 * The guarantee period, kept as history rather than as one row that is edited.
 *
 * A line is released its campaign's end plus the hours that were in force at that end, so a change
 * applies from the moment it is made and never rewrites a line that was already released. One editable
 * row would do the opposite: raising the period tomorrow would freeze money that was withdrawable this
 * morning, and lowering it would release money early.
 *
 * Append-only: a change is a new row. `changed_by_user_id` is null on the seed row, because a seed is not
 * a change and has no author to name.
 */
export const guaranteePeriods = pgTable('guarantee_periods', {
  id: id(),
  hours: integer('hours').notNull(),
  effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
  changedByUserId: uuid('changed_by_user_id').references(() => users.id),
  createdAt: createdAt(),
}, (t) => [index('guarantee_periods_effective_idx').on(t.effectiveFrom)]);

/**
 * The categories the platform offers, with a title in each language it speaks.
 *
 * These were a TypeScript constant: ten codes with an Arabic label, no English, and no way to add one without a
 * deploy. The table changes where the titles come from and nothing else - the code stays the stored value, so
 * every row that points at a category keeps pointing at the same one.
 *
 * `parent_code` is a self-reference, so the table supports any depth; the seed ships no subcategory, because a
 * taxonomy nobody asked for is worse than an empty second level. `is_active` retires a category without deleting
 * the rows that already carry it, and `sort_order` makes the order a person sees data rather than the order of an
 * array in a file.
 */
export const categories = pgTable('categories', {
  code: text('code').primaryKey(),
  titleAr: text('title_ar').notNull(),
  // Not nullable: a category with no English title is a blank cell on an English screen, and a blank cell is not
  // a title that has not been written yet - it is one that will never be written.
  titleEn: text('title_en').notNull(),
  parentCode: text('parent_code').references((): AnyPgColumn => categories.code, { onDelete: 'restrict' }),
  sortOrder: integer('sort_order').notNull().default(0),
  // Retired, not deleted: the rows that already carry this code keep reading it, and a selection screen stops
  // offering it.
  isActive: boolean('is_active').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index('categories_parent_idx').on(t.parentCode)]);

/**
 * One row per scheduled run, written by the handler itself whether or not it found anything to do.
 *
 * The console used to date a worker from the side effects it left - a metric snapshot, an expired invitation -
 * which meant a sweep that ran and found nothing to do read as a worker that had never run. A run that does
 * nothing is a fact, and this is where it is written down. `ok` and `error` move together: a run that failed
 * says why, and a run that succeeded carries no error, so a screen can never draw a failure with no reason.
 *
 * The queue keeps its own record of finished jobs, and this is not that record: Redis holds the queue's, a
 * flush takes it away, and the question "did this run last night" has to survive the cache.
 */
export const workerRunLog = pgTable('worker_run_log', {
  id: id(),
  /** The queue's own name - the same id the plan schedules and the console draws. */
  worker: text('worker').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }).notNull(),
  ok: boolean('ok').notNull(),
  /** What the handler returned, as JSON: the counts it read and wrote, never a sentence. */
  summary: jsonb('summary').notNull().default(sql`'{}'::jsonb`),
  /** The failure's message, never its stack: the stack goes to the log, the row says what went wrong. */
  error: text('error'),
}, (t) => [
  index('worker_run_log_worker_finished_idx').on(t.worker, t.finishedAt),
  check('worker_run_log_ok_error_ck', sql`(${t.ok} and ${t.error} is null) or (not ${t.ok} and ${t.error} is not null)`),
]);
