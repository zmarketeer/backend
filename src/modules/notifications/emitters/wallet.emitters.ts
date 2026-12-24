import { eq } from 'drizzle-orm';
import { schema } from '../../../db/db.js';
import type { Executor, NotificationRow } from '../notifications.service.js';
import { adminRecipients, influencerUser, initials } from './helpers.js';

/** She asked for her money. The platform's people are the ones who make the transfer. */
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
    eventCode: 'withdrawal.requested',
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

/** The platform decided a withdrawal: notifies both the influencer and active admins. */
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
      eventCode: 'withdrawal.decided',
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
      eventCode: 'withdrawal.decided',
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
