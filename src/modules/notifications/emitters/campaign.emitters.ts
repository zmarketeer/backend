import { eq, inArray } from 'drizzle-orm';
import { schema } from '../../../db/db.js';
import type { Executor, NotificationRow } from '../notifications.service.js';
import { adminRecipients, brandRecipients, coverageContext, influencerUser, initials, invitationContext } from './helpers.js';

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
    eventCode: 'coverage.submitted',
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
  const admins = await adminRecipients(exec);
  const adminRows: NotificationRow[] = admins.map((userId) => ({
    userId,
    category: 'coverages',
    eventCode: 'coverage.submitted',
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
      eventCode: 'coverage.reviewed',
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

/**
 * The post a coverage is measured on is no longer on the platform (WORK.md items 31-32).
 *
 * The brand's people are told because they are reporting on it, and the admins because a post disappearing is the
 * kind of thing that turns into a question about the campaign. The sentence says what the platform confirmed - the
 * post is not there - and stops there: a 404 does not say who removed it, so nothing here blames her. What it does
 * say is that the copy we took is still ours, because that is the difference between losing the evidence and
 * keeping it.
 */
export async function coverageDeletedRows(exec: Executor, coverageId: string): Promise<NotificationRow[]> {
  const [row] = await exec
    .select({
      invitationId: schema.coverages.invitationId,
      brandId: schema.campaigns.brandId,
      campaignName: schema.campaigns.name,
      brandName: schema.brands.name,
      influencerId: schema.invitations.influencerId,
      influencerName: schema.influencers.displayName,
    })
    .from(schema.coverages)
    .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
    .where(eq(schema.coverages.id, coverageId));
  if (!row) return [];

  const recipients = await brandRecipients(exec, row.brandId);
  const admins = await adminRecipients(exec);
  const base = {
    category: 'coverages' as const,
    eventCode: 'coverage.deleted',
    title: 'منشور التغطية مابقاش موجود على المنصة',
    subjectType: 'coverage' as const,
    subjectId: coverageId,
    subjectNames: { campaign: row.campaignName, brand: row.brandName, influencer: row.influencerName },
    actorKind: 'system' as const,
    actorId: null,
    actorName: 'المنصة',
    actorInitials: 'ال',
    status: 'requires_action' as const,
    statusLabel: 'المنشور محذوف',
    actionLabel: 'عرض التغطية',
    actionKind: 'primary' as const,
    icon: 'image' as const,
  };
  const brandRows: NotificationRow[] = recipients.map((userId) => ({
    ...base,
    userId,
    body: 'منشور {influencer} في حملة {campaign} مابقاش موجود على المنصة. النسخة اللي حفظناها من المنشور وميديا لسه عندنا.',
    bodyParams: { influencer: row.influencerName, campaign: row.campaignName },
    actionTarget: `/coverages/${coverageId}`,
  }));
  const adminRows: NotificationRow[] = admins.map((userId) => ({
    ...base,
    userId,
    body: 'منشور {influencer} في حملة {campaign} من البراند {brand} مابقاش موجود على المنصة. النسخة المحفوظة لسه عندنا.',
    bodyParams: { influencer: row.influencerName, campaign: row.campaignName, brand: row.brandName },
    actionTarget: '/coverages',
  }));
  return [...brandRows, ...adminRows];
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
    eventCode: 'price.proposed',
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
      eventCode: 'price.approved',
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

/** An invitation reached an influencer. One row per invitation, batched for campaign release. */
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
      eventCode: 'invitation.created',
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
    eventCode: 'invitation.answered',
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
    eventCode: 'campaign.status_changed',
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
  const adminCopy = ADMIN_CAMPAIGN_STATUS_COPY[to];
  if (!adminCopy) return brandRows;
  const admins = await adminRecipients(exec);
  const adminRows: NotificationRow[] = admins.map((userId) => ({
    userId,
    category: 'campaigns',
    eventCode: 'campaign.status_changed',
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
        eventCode: 'visit.no_show',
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

/** The platform decided an influencer profile: notifies both the influencer and active admins. */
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
      eventCode: 'influencer.approval',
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
      eventCode: 'influencer.approval',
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

/** A licence the platform verified, refused or let expire. */
export async function influencerLicenceRows(
  exec: Executor,
  influencerId: string,
  licenseStatus: string,
): Promise<NotificationRow[]> {
  const copy: Record<string, { title: string; label: string; body: string; status: 'none' | 'requires_action' | 'pending' }> = {
    VERIFIED: { title: 'تم توثيق ترخيصك', label: 'موثّق', body: 'ترخيصك موثّق الآن.', status: 'none' },
    REJECTED: { title: 'لم يُقبل ترخيصك', label: 'مرفوض', body: 'أعد رفع صورة واضحة للترخيص.', status: 'requires_action' },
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
      eventCode: 'licence.review',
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
      eventCode: 'licence.review',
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
