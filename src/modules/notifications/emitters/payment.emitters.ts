import { eq } from 'drizzle-orm';
import { schema } from '../../../db/db.js';
import type { Executor, NotificationRow } from '../notifications.service.js';
import { adminRecipients, brandRecipients, initials } from './helpers.js';

/** The brand transferred and sent a receipt: the platform is the one that has to look at it. */
export async function paymentSubmittedRows(
  exec: Executor,
  _campaignId: string,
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
    eventCode: 'payment.submitted',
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
 * platform's journal keeps the same decision as its own record.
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
      eventCode: 'payment.reviewed',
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
      eventCode: 'payment.reviewed',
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
