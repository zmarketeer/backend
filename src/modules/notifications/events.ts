/**
 * Every notification event, and the channels it can travel on.
 *
 * The console's matrix is per event × per channel, so the gate has to be able to name an event. The journal
 * row carries a *category* (eight values, for the reader's chips), which is coarser than the screen: دعوة
 * جديدة and قبول أو رفض طلب are both `invitations`, and a screen offering control over one while the store
 * only knows the other is the same lie in a different place. So each emitter names its event here, once, and
 * the row carries that code.
 *
 * The code is the stable name - Latin, dotted, never shown to a person - because a label is a thing a screen
 * may change and a stored preference key must not move when it does.
 */
export const NOTIFICATION_CHANNELS = ['journal', 'push', 'email'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export type NotificationEvent = {
  /** The stored key. Latin, dotted, stable. */
  code: string;
  /** The journal category the row is written under, for the reader's chips. */
  category: string;
  /** What the console's matrix calls it. Arabic is what the screen shows; the code is what is stored. */
  labelAr: string;
  /**
   * Who receives it, where the audience is not "whoever the emitter addressed". A worker that has stopped is
   * an operator's problem, so that alert is scoped to platform admins rather than to every brand user who
   * happens to hold a session.
   */
  audience?: 'platform_admin';
  /**
   * True when nothing emits this yet. It is still seeded, because the console draws the row and a row that
   * exists only in the screen is a switch with nothing behind it.
   */
  declaredOnly?: boolean;
};

export const NOTIFICATION_EVENTS: NotificationEvent[] = [
  // Campaigns and coverages.
  { code: 'coverage.submitted', category: 'coverages', labelAr: 'رفع تغطية' },
  { code: 'coverage.reviewed', category: 'coverages', labelAr: 'مراجعة تغطية' },
  { code: 'coverage.deleted', category: 'coverages', labelAr: 'حذف تغطية' },
  { code: 'campaign.status_changed', category: 'campaigns', labelAr: 'تغيّر حالة الحملة' },
  { code: 'visit.no_show', category: 'branches_visits', labelAr: 'عدم حضور زيارة' },

  // Invitations and prices.
  { code: 'invitation.created', category: 'invitations', labelAr: 'دعوة جديدة' },
  { code: 'invitation.answered', category: 'invitations', labelAr: 'قبول أو رفض طلب' },
  { code: 'price.proposed', category: 'invitations', labelAr: 'طلب سعر مختلف' },
  { code: 'price.approved', category: 'invitations', labelAr: 'اعتماد السعر' },

  // Money.
  { code: 'payment.submitted', category: 'payments', labelAr: 'رفع إيصال تحويل بنكي' },
  { code: 'payment.reviewed', category: 'payments', labelAr: 'مراجعة إيصال' },
  { code: 'withdrawal.requested', category: 'payments', labelAr: 'طلب سحب' },
  { code: 'withdrawal.decided', category: 'payments', labelAr: 'تحرير أو استرداد ضمان مالي' },

  // People and licences.
  { code: 'influencer.approval', category: 'verification_licences', labelAr: 'اعتماد مؤثرة' },
  { code: 'licence.review', category: 'verification_licences', labelAr: 'طلب اعتماد ترخيص' },

  // Messages.
  { code: 'chat.message', category: 'messages', labelAr: 'رسالة جديدة في محادثة حملة' },

  // Declared on the screen, nothing emits them yet. Seeded so the switch is not a fiction.
  { code: 'dispute.opened', category: 'disputes', labelAr: 'فتح نزاع جديد', declaredOnly: true },
  { code: 'proof.attached', category: 'disputes', labelAr: 'إرفاق إثبات', declaredOnly: true },
  { code: 'scraping.rate_limited', category: 'system', labelAr: 'تحذير Rate Limit', declaredOnly: true },
  {
    code: 'worker.stopped',
    category: 'system',
    labelAr: 'تنبيه حرج: توقف Worker',
    audience: 'platform_admin',
    declaredOnly: true,
  },
];

/** The event by code, or null when a row carries a code this build does not know. */
export function notificationEvent(code: string | null | undefined): NotificationEvent | null {
  if (!code) return null;
  return NOTIFICATION_EVENTS.find((event) => event.code === code) ?? null;
}

/**
 * What each event defaults to, per channel.
 *
 * Journal is on for everything: the journal is the record of what happened, and a preference that can hide an
 * event from the record is a preference that makes the record lie.
 *
 * Push is on for the events a person has to act on, and off for the rest - with one exception that is
 * deliberate: a worker that has stopped is ON, because a default that hides an outage is worse than one extra
 * alert. The four events decided on 24 December are seeded explicitly rather than left to a fallback, so the
 * console's row for each one says what it is.
 *
 * Email is off everywhere: nothing in this module sends email yet, and a switch that is on with no sender
 * behind it is the same lie as a matrix that nothing honours.
 */
const PUSH_ON = new Set<string>([
  'invitation.created',
  'invitation.answered',
  'payment.submitted',
  'withdrawal.decided',
  'licence.review',
  'chat.message',
  'worker.stopped',
]);

export type NotificationPreference = { eventCode: string; channel: NotificationChannel; enabled: boolean };

/** Every (event, channel) pair with its shipped default. The seed and the read route both come from here. */
export function notificationPreferenceDefaults(): NotificationPreference[] {
  const rows: NotificationPreference[] = [];
  for (const event of NOTIFICATION_EVENTS) {
    for (const channel of NOTIFICATION_CHANNELS) {
      const enabled = channel === 'journal' ? true : channel === 'push' ? PUSH_ON.has(event.code) : false;
      rows.push({ eventCode: event.code, channel, enabled });
    }
  }
  return rows;
}
