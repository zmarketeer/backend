import { and, eq, inArray } from 'drizzle-orm';
import { schema } from '../../db/db.js';
import type { Executor, NotificationRow } from './notifications.service.js';

/**
 * The words of every notification live here, one place per event, beside the recipient rule. No
 * component may hold a default: a title, a body or an action label typed into a view is a second
 * source of truth for the same fact.
 */

/** Initials are the honest fallback: no avatar URL exists for a person in any payload. */
function initials(name: string) {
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
async function brandRecipients(exec: Executor, brandId: string) {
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
async function adminRecipients(exec: Executor) {
  const rows = await exec
    .select({ userId: schema.users.id })
    .from(schema.users)
    .where(and(eq(schema.users.role, 'PLATFORM_ADMIN'), eq(schema.users.isActive, true)));
  return [...new Set(rows.map((r) => r.userId))];
}

/**
 * Which events reach the platform's journal at all. The console's chips are set algebra over the
 * categories: البراندات والتغطيات = campaigns + coverages, التوثيق والتراخيص = verification_licences,
 * المالية والنظام = payments + system + disputes. An event in a category no chip covers is not written
 * to the admin stream: a row the console has nowhere to show is a row that trains people to ignore it.
 * invitations, messages and branches_visits have no admin chip, so they stay off this stream.
 */

/** The influencer's own account. Null when the profile has no user yet: nothing to notify. */
async function influencerUser(exec: Executor, influencerId: string) {
  const [row] = await exec
    .select({ userId: schema.influencers.userId })
    .from(schema.influencers)
    .where(eq(schema.influencers.id, influencerId));
  return row?.userId ?? null;
}

async function coverageContext(exec: Executor, invitationId: string) {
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

/** An influencer sent a deliverable: the brand's people are the ones who owe a decision. */
export async function coverageSubmittedRows(
  exec: Executor,
  invitationId: string,
  coverageId: string,
): Promise<NotificationRow[]> {
  const ctx = await coverageContext(exec, invitationId);
  if (!ctx) return [];
  const recipients = await brandRecipients(exec, ctx.brandId);
  const brandRows: NotificationRow[] = recipients.map((userId) => ({
    userId,
    category: 'coverages',
    title: 'تغطية جديدة بانتظار المراجعة',
    body: 'أرسلت {influencer} تغطية جديدة لحملة {campaign}.',
    bodyParams: { influencer: ctx.influencerName, campaign: ctx.campaignName },
    subjectType: 'coverage',
    subjectId: coverageId,
    subjectNames: { campaign: ctx.campaignName, brand: ctx.brandName, influencer: ctx.influencerName },
    actorKind: 'influencer',
    actorId: ctx.influencerId,
    actorName: ctx.influencerName,
    actorInitials: initials(ctx.influencerName),
    status: 'requires_action',
    statusLabel: 'بانتظار المراجعة',
    actionLabel: 'مراجعة التغطية',
    actionKind: 'primary',
    actionTarget: `/coverages/${coverageId}`,
    icon: 'image',
  }));
  // The platform moderates coverages too, so the same arrival is its news as well. The console has a
  // moderation queue and no per-coverage page yet, so the admin row points at the queue. A person who
  // runs the brand as well keeps the brand's row and does not get a second one for the same event.
  const admins = await adminRecipients(exec);
  const adminRows: NotificationRow[] = admins.map((userId) => ({
    userId,
    category: 'coverages',
    title: 'تغطية جديدة بانتظار المراجعة',
    body: 'أرسلت {influencer} تغطية جديدة لحملة {campaign} من البراند {brand}.',
    bodyParams: { influencer: ctx.influencerName, campaign: ctx.campaignName, brand: ctx.brandName },
    subjectType: 'coverage',
    subjectId: coverageId,
    subjectNames: { campaign: ctx.campaignName, brand: ctx.brandName, influencer: ctx.influencerName },
    actorKind: 'influencer',
    actorId: ctx.influencerId,
    actorName: ctx.influencerName,
    actorInitials: initials(ctx.influencerName),
    status: 'requires_action',
    statusLabel: 'بانتظار المراجعة',
    actionLabel: 'مراجعة التغطية',
    actionKind: 'primary',
    actionTarget: '/coverages',
    icon: 'image',
  }));
  return [...brandRows, ...adminRows];
}

/** The brand decided a deliverable: the influencer is the only person who can act on that. */
export async function coverageReviewedRows(
  exec: Executor,
  coverageId: string,
  status: 'APPROVED' | 'REVISION_REQUESTED' | 'REJECTED',
): Promise<NotificationRow[]> {
  const [row] = await exec
    .select({
      invitationId: schema.coverages.invitationId,
      brandId: schema.campaigns.brandId,
      campaignName: schema.campaigns.name,
      brandName: schema.brands.name,
      influencerId: schema.invitations.influencerId,
      influencerName: schema.influencers.displayName,
      deciderKind: schema.coverages.deciderKind,
    })
    .from(schema.coverages)
    .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
    .where(eq(schema.coverages.id, coverageId));
  if (!row) return [];
  // Who decided is the row's own field, not a guess from reviewed_by: only PLATFORM names the platform.
  // A row the column cannot account for (UNKNOWN, or a decision made before the column existed) reads as
  // the brand's, which is what every such row did before the platform could moderate.
  const byPlatform = row.deciderKind === 'PLATFORM';
  const userId = await influencerUser(exec, row.influencerId);
  if (!userId) return [];

  const copy = {
    APPROVED: { title: 'تم اعتماد تغطيتك', label: 'معتمدة', status: 'none' as const },
    REVISION_REQUESTED: { title: 'طلب تعديل على تغطيتك', label: 'بانتظار تعديل', status: 'requires_action' as const },
    REJECTED: { title: 'تم رفض تغطيتك', label: 'مرفوضة', status: 'requires_action' as const },
  }[status];

  return [
    {
      userId,
      category: 'coverages',
      title: copy.title,
      body: byPlatform ? 'قرار المنصة على تغطيتك في حملة {campaign}.' : 'قرار {brand} على تغطيتك في حملة {campaign}.',
      bodyParams: byPlatform ? { campaign: row.campaignName } : { brand: row.brandName, campaign: row.campaignName },
      subjectType: 'coverage',
      subjectId: coverageId,
      subjectNames: { campaign: row.campaignName, brand: row.brandName, influencer: row.influencerName },
      actorKind: byPlatform ? 'system' : 'brand',
      actorId: byPlatform ? null : row.brandId,
      actorName: byPlatform ? 'المنصة' : row.brandName,
      actorInitials: byPlatform ? 'ال' : initials(row.brandName),
      status: copy.status,
      statusLabel: copy.label,
      actionLabel: 'عرض التغطية',
      actionKind: 'primary',
      actionTarget: `/invitations/${row.invitationId}`,
      icon: 'image',
    },
  ];
}

async function invitationContext(exec: Executor, invitationId: string) {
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

/** The influencer named a number: the brand is the one that has to answer it. */
export async function priceProposedRows(
  exec: Executor,
  invitationId: string,
  net: number,
): Promise<NotificationRow[]> {
  const ctx = await invitationContext(exec, invitationId);
  if (!ctx) return [];
  const recipients = await brandRecipients(exec, ctx.brandId);
  return recipients.map((userId) => ({
    userId,
    category: 'invitations',
    title: 'عرض سعر جديد بانتظار موافقتك',
    body: 'اقترحت {influencer} سعراً جديداً لحملة {campaign}.',
    bodyParams: { influencer: ctx.influencerName, campaign: ctx.campaignName },
    subjectType: 'invitation',
    subjectId: invitationId,
    subjectNames: { campaign: ctx.campaignName, brand: ctx.brandName, influencer: ctx.influencerName },
    actorKind: 'influencer',
    actorId: ctx.influencerId,
    actorName: ctx.influencerName,
    actorInitials: initials(ctx.influencerName),
    status: 'amount',
    statusLabel: 'بانتظار الموافقة',
    // The number the person has to decide about, in the campaign's own currency. Never summed, never
    // converted: two campaigns can run in two currencies and the row says which one this is.
    amount: net,
    currency: ctx.currency,
    actionLabel: 'مراجعة العرض',
    actionKind: 'primary',
    actionTarget: `/campaigns/${ctx.campaignId}`,
    icon: 'price',
  }));
}

/** The brand agreed to the number: the influencer is the one who can act on that. */
export async function priceApprovedRows(exec: Executor, invitationId: string): Promise<NotificationRow[]> {
  const ctx = await invitationContext(exec, invitationId);
  if (!ctx) return [];
  const userId = await influencerUser(exec, ctx.influencerId);
  if (!userId) return [];
  return [
    {
      userId,
      category: 'invitations',
      title: 'تمت الموافقة على سعرك',
      body: 'وافقت {brand} على السعر المقترح لحملة {campaign}.',
      bodyParams: { brand: ctx.brandName, campaign: ctx.campaignName },
      subjectType: 'invitation',
      subjectId: invitationId,
      subjectNames: { campaign: ctx.campaignName, brand: ctx.brandName, influencer: ctx.influencerName },
      actorKind: 'brand',
      actorId: ctx.brandId,
      actorName: ctx.brandName,
      actorInitials: initials(ctx.brandName),
      status: 'amount',
      statusLabel: 'تم التسعير',
      amount: ctx.proposedNet ?? ctx.offerNet ?? null,
      currency: ctx.currency,
      actionLabel: 'عرض الاتفاق',
      actionKind: 'primary',
      actionTarget: `/invitations/${invitationId}`,
      icon: 'price',
    },
  ];
}

/**
 * An invitation reached an influencer.
 *
 * Every other row in this category is addressed to the brand, so a campaign could be approved, the
 * invitation written, and the influencer's journal stay empty: she was asked to answer something
 * nobody had told her about. This is the one event in the flow where the influencer is the actor, and
 * it was the one missing.
 *
 * One row per invitation, not one per campaign: the invitation is what she answers, its id is the
 * action target, and its own expiry is the deadline. A batch is the normal case, because approving a
 * campaign releases the whole queue at once.
 */
export async function invitationCreatedRows(
  exec: Executor,
  invitationIds: string[],
): Promise<NotificationRow[]> {
  if (invitationIds.length === 0) return [];
  const rows = await exec
    .select({
      invitationId: schema.invitations.id,
      expiresAt: schema.invitations.expiresAt,
      offerNet: schema.invitations.offerNet,
      campaignId: schema.campaigns.id,
      campaignName: schema.campaigns.name,
      currency: schema.campaigns.currency,
      brandId: schema.campaigns.brandId,
      brandName: schema.brands.name,
      influencerId: schema.invitations.influencerId,
      influencerName: schema.influencers.displayName,
      // The account the row is delivered to. An influencer profile with no user yet has nowhere to
      // put a journal row, and a row addressed to nobody is not a notification.
      userId: schema.influencers.userId,
    })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
    .where(inArray(schema.invitations.id, invitationIds));
  return rows
    .filter((row): row is typeof row & { userId: string } => row.userId !== null)
    .map((row) => ({
      userId: row.userId,
      category: 'invitations',
      title: 'دعوة للمشاركة في حملة {campaign}',
      body: 'دعتك {brand} للمشاركة في حملة {campaign}. راجع تفاصيل الحملة وردّ قبل انتهاء الدعوة.',
      bodyParams: { brand: row.brandName, campaign: row.campaignName },
      subjectType: 'invitation',
      subjectId: row.invitationId,
      subjectNames: { campaign: row.campaignName, brand: row.brandName, influencer: row.influencerName },
      actorKind: 'brand',
      actorId: row.brandId,
      actorName: row.brandName,
      actorInitials: initials(row.brandName),
      status: 'deadline',
      statusLabel: 'بانتظار ردك',
      deadlineAt: row.expiresAt,
      // The amount the influencer is being offered, in the campaign's own currency, and null when the
      // campaign is a gift with no per-influencer amount: a zero there would read as an offer of zero.
      amount: row.offerNet ?? null,
      currency: row.currency,
      actionLabel: 'عرض الدعوة',
      actionKind: 'primary',
      actionTarget: `/invitations/${row.invitationId}`,
      icon: 'invitation',
    }));
}

/** The influencer answered the offer. Only the two answers a brand waits for are emitted. */
export async function invitationAnsweredRows(
  exec: Executor,
  invitationId: string,
  answer: 'ACCEPTED' | 'DECLINED',
): Promise<NotificationRow[]> {
  const ctx = await invitationContext(exec, invitationId);
  if (!ctx) return [];
  const recipients = await brandRecipients(exec, ctx.brandId);
  const copy =
    answer === 'ACCEPTED'
      ? { title: 'قبلت {influencer} دعوتك', label: 'مقبولة' }
      : { title: 'اعتذرت {influencer} عن الدعوة', label: 'معتذرة' };
  return recipients.map((userId) => ({
    userId,
    category: 'invitations',
    title: copy.title.replace('{influencer}', ctx.influencerName),
    body: 'حملة {campaign}.',
    bodyParams: { campaign: ctx.campaignName },
    subjectType: 'invitation',
    subjectId: invitationId,
    subjectNames: { campaign: ctx.campaignName, brand: ctx.brandName, influencer: ctx.influencerName },
    actorKind: 'influencer',
    actorId: ctx.influencerId,
    actorName: ctx.influencerName,
    actorInitials: initials(ctx.influencerName),
    status: 'none',
    statusLabel: copy.label,
    actionLabel: 'عرض الدعوة',
    actionKind: 'secondary',
    actionTarget: `/campaigns/${ctx.campaignId}`,
    icon: 'invitation',
  }));
}

/** Words for the platform's own campaign moves. Only the moves a brand cannot make itself are here. */
const CAMPAIGN_STATUS_COPY: Partial<Record<string, { title: string; label: string; status: 'none' | 'requires_action' }>> = {
  ACTIVE: { title: 'حملتك أصبحت نشطة', label: 'نشطة', status: 'none' },
  PAUSED: { title: 'تم إيقاف حملتك مؤقتاً', label: 'متوقفة مؤقتاً', status: 'none' },
  COMPLETED: { title: 'اكتملت الحملة', label: 'مكتملة', status: 'none' },
  REJECTED: { title: 'تم رفض الحملة', label: 'مرفوضة', status: 'requires_action' },
  CANCELED: { title: 'أُلغيت الحملة', label: 'ملغاة', status: 'none' },
};

/**
 * The platform moved a campaign. Emitted only for the moves a brand did not make itself: a brand
 * pausing its own campaign is not news to the brand, and telling it would train people to ignore the
 * bell. Unknown statuses write nothing rather than a sentence nobody wrote.
 */
/**
 * The same five moves, worded for the platform: the brand reads a sentence about its own campaign, the
 * console reads one that names the campaign and the brand whose campaign moved.
 */
const ADMIN_CAMPAIGN_STATUS_COPY: Partial<Record<string, { title: string; label: string; status: 'none' | 'requires_action' }>> = {
  ACTIVE: { title: 'حملة {campaign} أصبحت نشطة', label: 'نشطة', status: 'none' },
  PAUSED: { title: 'أُوقفت حملة {campaign} مؤقتاً', label: 'متوقفة مؤقتاً', status: 'none' },
  COMPLETED: { title: 'اكتملت حملة {campaign}', label: 'مكتملة', status: 'none' },
  REJECTED: { title: 'رُفضت حملة {campaign}', label: 'مرفوضة', status: 'requires_action' },
  CANCELED: { title: 'أُلغيت حملة {campaign}', label: 'ملغاة', status: 'none' },
};

export async function campaignStatusChangedRows(
  exec: Executor,
  campaignId: string,
  to: string,
): Promise<NotificationRow[]> {
  const copy = CAMPAIGN_STATUS_COPY[to];
  if (!copy) return [];
  const [campaign] = await exec
    .select({ name: schema.campaigns.name, brandId: schema.campaigns.brandId, brandName: schema.brands.name })
    .from(schema.campaigns)
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .where(eq(schema.campaigns.id, campaignId));
  if (!campaign) return [];
  const recipients = await brandRecipients(exec, campaign.brandId);
  const brandRows: NotificationRow[] = recipients.map((userId) => ({
    userId,
    category: 'campaigns',
    title: copy.title,
    body: 'حملة {campaign}.',
    bodyParams: { campaign: campaign.name },
    subjectType: 'campaign',
    subjectId: campaignId,
    subjectNames: { campaign: campaign.name, brand: campaign.brandName },
    actorKind: 'staff',
    actorId: null,
    actorName: null,
    actorInitials: null,
    status: copy.status,
    statusLabel: copy.label,
    actionLabel: 'عرض الحملة',
    actionKind: 'secondary',
    actionTarget: `/campaigns/${campaignId}`,
    icon: 'campaign',
  }));
  // Only the platform moves a campaign through this emitter, so the platform's journal is where the
  // move is recorded. It is addressed to every active admin, the one who clicked included: the row is
  // the platform's own record of what the platform did, not a claim that somebody else did it.
  const adminCopy = ADMIN_CAMPAIGN_STATUS_COPY[to];
  if (!adminCopy) return brandRows;
  const admins = await adminRecipients(exec);
  const adminRows: NotificationRow[] = admins.map((userId) => ({
    userId,
    category: 'campaigns',
    title: adminCopy.title.replace('{campaign}', campaign.name),
    body: 'البراند {brand}.',
    bodyParams: { brand: campaign.brandName },
    subjectType: 'campaign',
    subjectId: campaignId,
    subjectNames: { campaign: campaign.name, brand: campaign.brandName },
    actorKind: 'staff',
    actorId: null,
    actorName: null,
    actorInitials: null,
    status: adminCopy.status,
    statusLabel: adminCopy.label,
    actionLabel: 'عرض الحملة',
    actionKind: 'secondary',
    actionTarget: '/campaigns',
    icon: 'campaign',
  }));
  return [...brandRows, ...adminRows];
}

/** A booked visit the influencer never turned up for: the brand held that slot for nothing. */
export async function noShowRows(exec: Executor, invitationIds: string[]): Promise<NotificationRow[]> {
  const rows: NotificationRow[] = [];
  for (const invitationId of invitationIds) {
    const ctx = await invitationContext(exec, invitationId);
    if (!ctx) continue;
    const recipients = await brandRecipients(exec, ctx.brandId);
    for (const userId of recipients) {
      rows.push({
        userId,
        category: 'branches_visits',
        title: 'لم يحضر المؤثر الزيارة',
        body: 'لم تُسجّل زيارة {influencer} في حملة {campaign}، وأُتيح الموعد لغيره.',
        bodyParams: { influencer: ctx.influencerName, campaign: ctx.campaignName },
        subjectType: 'invitation',
        subjectId: invitationId,
        subjectNames: { campaign: ctx.campaignName, brand: ctx.brandName, influencer: ctx.influencerName },
        actorKind: 'influencer',
        actorId: ctx.influencerId,
        actorName: ctx.influencerName,
        actorInitials: initials(ctx.influencerName),
        status: 'none',
        statusLabel: 'عدم حضور',
        actionLabel: 'عرض الدعوة',
        actionKind: 'secondary',
        actionTarget: `/campaigns/${ctx.campaignId}`,
        icon: 'visit',
      });
    }
  }
  return rows;
}

/**
 * The platform decided a profile. Two audiences, one event: the influencer hears it in her own bell,
 * and the platform's journal records that the platform did it. Approval puts her in front of
 * advertisers and refusal is the reason she is shown, so both are the platform's own act and belong in
 * its stream; a centre that cannot see its own decisions is a centre nobody opens.
 */
export async function influencerApprovalRows(
  exec: Executor,
  influencerId: string,
  status: 'APPROVED' | 'REJECTED',
  reason: string | null,
): Promise<NotificationRow[]> {
  const [row] = await exec
    .select({ userId: schema.influencers.userId, name: schema.influencers.displayName })
    .from(schema.influencers)
    .where(eq(schema.influencers.id, influencerId));
  if (!row) return [];

  const approved = status === 'APPROVED';
  const rows: NotificationRow[] = [];
  if (row.userId) {
    rows.push({
      userId: row.userId,
      category: 'system',
      title: approved ? 'تم اعتماد ملفك' : 'لم يُعتمد ملفك',
      body: approved ? 'ملفك ظاهر الآن للمعلنين.' : reason || 'يمكنك تعديل ملفك وإعادة إرساله للمراجعة.',
      bodyParams: {},
      subjectType: 'influencer',
      subjectId: influencerId,
      subjectNames: { influencer: row.name },
      actorKind: 'system',
      actorId: null,
      actorName: 'المنصة',
      actorInitials: 'ال',
      status: approved ? 'none' : 'requires_action',
      statusLabel: approved ? 'معتمد' : 'مرفوض',
      actionLabel: 'عرض الملف',
      actionKind: approved ? 'secondary' : 'primary',
      actionTarget: '/profile',
      icon: 'user',
    });
  }
  for (const userId of await adminRecipients(exec)) {
    rows.push({
      userId,
      category: 'system',
      title: approved ? 'اعتُمد ملف مؤثرة' : 'رُفض ملف مؤثرة',
      body: approved ? 'الملف {influencer} ظاهر الآن للمعلنين.' : 'الملف {influencer} لم يُعتمد.',
      bodyParams: { influencer: row.name },
      subjectType: 'influencer',
      subjectId: influencerId,
      subjectNames: { influencer: row.name },
      actorKind: 'staff',
      actorId: null,
      actorName: null,
      actorInitials: null,
      status: approved ? 'none' : 'requires_action',
      statusLabel: approved ? 'معتمد' : 'مرفوض',
      actionLabel: 'عرض الملف',
      actionKind: 'secondary',
      actionTarget: '/influencers',
      icon: 'user',
    });
  }
  return rows;
}

/** The brand transferred and sent a receipt: the platform is the one that has to look at it. */
export async function paymentSubmittedRows(
  exec: Executor,
  campaignId: string,
  paymentId: string,
): Promise<NotificationRow[]> {
  const [row] = await exec
    .select({
      campaignName: schema.campaigns.name,
      brandName: schema.brands.name,
      amount: schema.campaignPayments.amount,
      currency: schema.campaignPayments.currency,
    })
    .from(schema.campaignPayments)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.campaignPayments.campaignId))
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .where(eq(schema.campaignPayments.id, paymentId));
  if (!row) return [];
  return (await adminRecipients(exec)).map((userId) => ({
    userId,
    category: 'payments',
    title: 'إيصال تحويل بانتظار المراجعة',
    body: 'حملة {campaign} من البراند {brand}.',
    bodyParams: { campaign: row.campaignName, brand: row.brandName },
    subjectType: 'payment',
    subjectId: paymentId,
    subjectNames: { campaign: row.campaignName, brand: row.brandName },
    actorKind: 'brand',
    actorId: null,
    actorName: row.brandName,
    actorInitials: initials(row.brandName),
    status: 'requires_action',
    statusLabel: 'بانتظار المراجعة',
    actionLabel: 'مراجعة الدفعة',
    actionKind: 'primary',
    actionTarget: '/payments',
    icon: 'wallet',
    amount: row.amount,
    currency: row.currency,
  }));
}

/**
 * The platform answered a receipt. The brand hears the decision on the surface it pays from, and the
 * platform's journal keeps the same decision as its own record: money moving is the one event a centre
 * must never be blind to.
 */
export async function paymentReviewedRows(
  exec: Executor,
  paymentId: string,
  decision: 'APPROVED' | 'REJECTED',
  note: string | null,
): Promise<NotificationRow[]> {
  const [row] = await exec
    .select({
      campaignId: schema.campaignPayments.campaignId,
      campaignName: schema.campaigns.name,
      brandId: schema.campaigns.brandId,
      brandName: schema.brands.name,
      amount: schema.campaignPayments.amount,
      currency: schema.campaignPayments.currency,
    })
    .from(schema.campaignPayments)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.campaignPayments.campaignId))
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .where(eq(schema.campaignPayments.id, paymentId));
  if (!row) return [];
  const approved = decision === 'APPROVED';
  const rows: NotificationRow[] = [];
  for (const userId of await brandRecipients(exec, row.brandId)) {
    rows.push({
      userId,
      category: 'payments',
      title: approved ? 'تم اعتماد دفعتك' : 'لم تُعتمد دفعتك',
      body: approved ? 'حملة {campaign} أصبحت نشطة.' : note || 'راجع الإيصال وأعد إرساله لحملة {campaign}.',
      bodyParams: { campaign: row.campaignName },
      subjectType: 'payment',
      subjectId: paymentId,
      subjectNames: { campaign: row.campaignName, brand: row.brandName },
      actorKind: 'system',
      actorId: null,
      actorName: 'المنصة',
      actorInitials: 'ال',
      status: approved ? 'none' : 'requires_action',
      statusLabel: approved ? 'معتمدة' : 'مرفوضة',
      actionLabel: 'عرض الحملة',
      actionKind: approved ? 'secondary' : 'primary',
      actionTarget: `/campaigns/${row.campaignId}`,
      icon: 'wallet',
      amount: row.amount,
      currency: row.currency,
    });
  }
  for (const userId of await adminRecipients(exec)) {
    rows.push({
      userId,
      category: 'payments',
      title: approved ? 'اعتُمدت دفعة حملة {campaign}' : 'رُفضت دفعة حملة {campaign}',
      body: 'البراند {brand}.',
      bodyParams: { campaign: row.campaignName, brand: row.brandName },
      subjectType: 'payment',
      subjectId: paymentId,
      subjectNames: { campaign: row.campaignName, brand: row.brandName },
      actorKind: 'staff',
      actorId: null,
      actorName: null,
      actorInitials: null,
      status: approved ? 'none' : 'requires_action',
      statusLabel: approved ? 'معتمدة' : 'مرفوضة',
      actionLabel: 'عرض الحملة',
      actionKind: 'secondary',
      actionTarget: '/campaigns',
      icon: 'wallet',
      amount: row.amount,
      currency: row.currency,
    });
  }
  return rows;
}

/**
 * A licence the platform verified, refused or let expire. The influencer's own bell carries what it
 * means for her; the platform's journal carries the same change under التوثيق والتراخيص, because a
 * verification the platform granted is the platform's own act.
 */
export async function influencerLicenceRows(
  exec: Executor,
  influencerId: string,
  licenseStatus: string,
): Promise<NotificationRow[]> {
  const copy: Record<string, { title: string; label: string; body: string; status: 'none' | 'requires_action' | 'pending' }> = {
    VERIFIED: { title: 'تم توثيق ترخيصك', label: 'موثّق', body: 'ترخيصك موثّق الآن.', status: 'none' },
    REJECTED: { title: 'لم يُقبل ترخيصك', label: 'مرفوض', body: 'أعد رفع صورة واضحة للترخيص.', status: 'requires_action' },
    // Waiting, not urgent: the reader has already uploaded and owes nothing until the platform
    // answers, so the row carries the neutral chip the reference draws on a licence under review.
    PENDING: { title: 'ترخيصك قيد المراجعة', label: 'قيد المراجعة', body: 'سنخبرك عند انتهاء المراجعة.', status: 'pending' },
    EXPIRED: { title: 'انتهت صلاحية ترخيصك', label: 'منتهي', body: 'ارفع ترخيصاً ساري المفعول.', status: 'requires_action' },
    NONE: { title: 'أُزيل ترخيصك', label: 'غير موثّق', body: 'لا يوجد ترخيص مسجّل على ملفك الآن.', status: 'requires_action' },
  };
  const c = copy[licenseStatus];
  if (!c) return [];
  const [row] = await exec
    .select({ userId: schema.influencers.userId, name: schema.influencers.displayName })
    .from(schema.influencers)
    .where(eq(schema.influencers.id, influencerId));
  if (!row) return [];
  const rows: NotificationRow[] = [];
  if (row.userId) {
    rows.push({
      userId: row.userId,
      category: 'verification_licences',
      title: c.title,
      body: c.body,
      bodyParams: {},
      subjectType: 'influencer',
      subjectId: influencerId,
      subjectNames: { influencer: row.name },
      actorKind: 'system',
      actorId: null,
      actorName: 'المنصة',
      actorInitials: 'ال',
      status: c.status,
      statusLabel: c.label,
      actionLabel: 'عرض الملف',
      actionKind: c.status === 'requires_action' ? 'primary' : 'secondary',
      actionTarget: '/profile',
      icon: 'shield',
    });
  }
  for (const userId of await adminRecipients(exec)) {
    rows.push({
      userId,
      category: 'verification_licences',
      title: 'تغيّر ترخيص مؤثرة',
      body: 'الملف {influencer}: {label}.',
      bodyParams: { influencer: row.name, label: c.label },
      subjectType: 'influencer',
      subjectId: influencerId,
      subjectNames: { influencer: row.name },
      actorKind: 'staff',
      actorId: null,
      actorName: null,
      actorInitials: null,
      status: c.status,
      statusLabel: c.label,
      actionLabel: 'عرض الملف',
      actionKind: 'secondary',
      actionTarget: '/influencers',
      icon: 'shield',
    });
  }
  return rows;
}

/**
 * Who runs the brand, for a message: the people who can answer in its threads. Narrower than
 * `brandRecipients` on purpose, because that set also carries branch staff, and branch staff check
 * visits in: they are not the people a brand talks to an influencer through.
 */
async function chatBrandRecipients(exec: Executor, brandId: string) {
  const rows = await exec
    .select({ userId: schema.brandMembers.userId })
    .from(schema.brandMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.brandMembers.userId))
    .where(
      and(
        eq(schema.brandMembers.brandId, brandId),
        eq(schema.users.isActive, true),
        inArray(schema.brandMembers.role, ['ORG_OWNER', 'BRAND_MANAGER']),
      ),
    );
  return [...new Set(rows.map((r) => r.userId))];
}

/**
 * A message that just landed, for everyone who can read the thread except the person who wrote it.
 *
 * The platform is told about the two threads it is a side of. It is not told about a brand talking to
 * an influencer: the platform can read that thread, but paging a moderator on every line two parties
 * exchange would turn the journal into a transcript, and a thread is there to be opened, not watched.
 *
 * The same rows are also the audience list the realtime layer publishes to, so who is notified and who
 * is told about a new thread cannot come apart.
 */
export async function chatMessageRows(
  exec: Executor,
  conversationId: string,
  messageId: string,
): Promise<NotificationRow[]> {
  const [conversation] = await exec
    .select({
      kind: schema.conversations.kind,
      influencerId: schema.conversations.influencerId,
      brandId: schema.conversations.brandId,
    })
    .from(schema.conversations)
    .where(eq(schema.conversations.id, conversationId));
  if (!conversation) return [];
  const [message] = await exec
    .select({
      senderUserId: schema.messages.senderUserId,
      senderSide: schema.messages.senderSide,
      senderName: schema.messages.senderName,
      visibility: schema.messages.visibility,
    })
    .from(schema.messages)
    .where(eq(schema.messages.id, messageId));
  if (!message) return [];
  // An internal note is the platform writing to itself about a thread, so it has no audience to notify:
  // the party who must not see it is exactly the audience this function would compute.
  if (message.visibility !== 'PUBLIC') return [];

  const influencer = conversation.influencerId
    ? (
        await exec
          .select({ userId: schema.influencers.userId, name: schema.influencers.displayName })
          .from(schema.influencers)
          .where(eq(schema.influencers.id, conversation.influencerId))
      )[0]
    : undefined;
  const brand = conversation.brandId
    ? (
        await exec
          .select({ name: schema.brands.name })
          .from(schema.brands)
          .where(eq(schema.brands.id, conversation.brandId))
      )[0]
    : undefined;

  const subjectNames = { influencer: influencer?.name ?? '', brand: brand?.name ?? '' };
  const actorKind = message.senderSide === 'PLATFORM' ? 'staff' : message.senderSide === 'BRAND' ? 'brand' : 'influencer';
  const row = (userId: string, actionTarget: string): NotificationRow => ({
    userId,
    category: 'messages',
    title: 'رسالة جديدة',
    body: 'وصلتك رسالة جديدة من {sender}.',
    bodyParams: { sender: message.senderName },
    subjectType: 'conversation',
    subjectId: conversationId,
    subjectNames,
    actorKind,
    actorId: null,
    actorName: message.senderName,
    actorInitials: initials(message.senderName),
    status: 'none',
    statusLabel: null,
    actionLabel: 'فتح المحادثة',
    actionKind: 'primary',
    actionTarget,
    icon: 'message',
  });

  const rows: NotificationRow[] = [];
  const seen = new Set<string>();
  const add = (userId: string, actionTarget: string) => {
    if (userId === message.senderUserId || seen.has(userId)) return;
    seen.add(userId);
    rows.push(row(userId, actionTarget));
  };

  if (conversation.kind !== 'BRAND_INFLUENCER' && message.senderSide !== 'PLATFORM') {
    for (const userId of await adminRecipients(exec)) add(userId, '/chats');
  }
  if (message.senderSide !== 'BRAND' && conversation.brandId) {
    for (const userId of await chatBrandRecipients(exec, conversation.brandId)) add(userId, '/messages');
  }
  if (message.senderSide !== 'INFLUENCER' && influencer?.userId) add(influencer.userId, '/messages');
  return rows;
}

/**
 * She asked for her money. The platform's people are the ones who make the transfer, so the request is
 * their news: a queue nobody is told about is a request that waits until somebody thinks to look.
 */
export async function withdrawalRequestedRows(exec: Executor, withdrawalId: string): Promise<NotificationRow[]> {
  const [row] = await exec
    .select({
      influencerId: schema.withdrawals.influencerId,
      influencerName: schema.influencers.displayName,
      amount: schema.withdrawals.amount,
      currency: schema.withdrawals.currency,
    })
    .from(schema.withdrawals)
    .innerJoin(schema.influencers, eq(schema.influencers.id, schema.withdrawals.influencerId))
    .where(eq(schema.withdrawals.id, withdrawalId));
  if (!row) return [];
  return (await adminRecipients(exec)).map((userId) => ({
    userId,
    category: 'payments',
    title: 'طلب سحب بانتظار قرارك',
    body: '{influencer} طلبت سحب {amount} {currency}.',
    bodyParams: { influencer: row.influencerName, amount: row.amount, currency: row.currency },
    subjectType: 'withdrawal',
    subjectId: withdrawalId,
    subjectNames: { influencer: row.influencerName },
    actorKind: 'influencer',
    actorId: row.influencerId,
    actorName: row.influencerName,
    actorInitials: initials(row.influencerName),
    status: 'requires_action',
    statusLabel: 'بانتظار القرار',
    actionLabel: 'مراجعة طلب السحب',
    actionKind: 'primary',
    actionTarget: '/withdrawals',
    icon: 'wallet',
    amount: row.amount,
    currency: row.currency,
  }));
}

/**
 * The platform decided a withdrawal. Hers is the row that matters: the money either went out or it did
 * not, and a sentence that says which. The platform's journal keeps the same decision, because a payout
 * is the one event a centre must never be blind to.
 */
export async function withdrawalDecidedRows(
  exec: Executor,
  withdrawalId: string,
  decision: 'APPROVED' | 'REJECTED' | 'FAILED',
  reason: string | null,
): Promise<NotificationRow[]> {
  const [row] = await exec
    .select({
      influencerId: schema.withdrawals.influencerId,
      influencerName: schema.influencers.displayName,
      amount: schema.withdrawals.amount,
      currency: schema.withdrawals.currency,
      transferReference: schema.withdrawals.transferReference,
    })
    .from(schema.withdrawals)
    .innerJoin(schema.influencers, eq(schema.influencers.id, schema.withdrawals.influencerId))
    .where(eq(schema.withdrawals.id, withdrawalId));
  if (!row) return [];
  const copy = {
    APPROVED: { title: 'تم تحويل مبلغ السحب', label: 'تم التحويل', status: 'none' as const },
    REJECTED: { title: 'طلب السحب ما اتنفذش', label: 'مرفوض', status: 'requires_action' as const },
    FAILED: { title: 'تحويل السحب ما كملش', label: 'لم يكتمل', status: 'requires_action' as const },
  }[decision];
  const body =
    decision === 'APPROVED'
      ? 'تحويل {amount} {currency} اتبعت على الوسيلة اللي اخترتيها.'
      : reason || 'راجعي تفاصيل الطلب وقدّمي طلب جديد.';
  const rows: NotificationRow[] = [];
  const userId = await influencerUser(exec, row.influencerId);
  if (userId) {
    rows.push({
      userId,
      category: 'payments',
      title: copy.title,
      body,
      bodyParams: { amount: row.amount, currency: row.currency },
      subjectType: 'withdrawal',
      subjectId: withdrawalId,
      subjectNames: { influencer: row.influencerName },
      actorKind: 'system',
      actorId: null,
      actorName: 'المنصة',
      actorInitials: 'ال',
      status: copy.status,
      statusLabel: copy.label,
      actionLabel: 'عرض طلبات السحب',
      actionKind: decision === 'APPROVED' ? 'secondary' : 'primary',
      actionTarget: '/wallet',
      icon: 'wallet',
      amount: row.amount,
      currency: row.currency,
    });
  }
  for (const adminId of await adminRecipients(exec)) {
    rows.push({
      userId: adminId,
      category: 'payments',
      title:
        decision === 'APPROVED'
          ? 'تم تحويل طلب سحب {influencer}'
          : decision === 'REJECTED'
            ? 'رُفض طلب سحب {influencer}'
            : 'تحويل سحب {influencer} ما كملش',
      body: '{amount} {currency}.',
      bodyParams: { influencer: row.influencerName, amount: row.amount, currency: row.currency },
      subjectType: 'withdrawal',
      subjectId: withdrawalId,
      subjectNames: { influencer: row.influencerName },
      actorKind: 'staff',
      actorId: null,
      actorName: null,
      actorInitials: null,
      status: decision === 'APPROVED' ? 'none' : 'requires_action',
      statusLabel: copy.label,
      actionLabel: 'عرض طلبات السحب',
      actionKind: 'secondary',
      actionTarget: '/withdrawals',
      icon: 'wallet',
      amount: row.amount,
      currency: row.currency,
    });
  }
  return rows;
}
