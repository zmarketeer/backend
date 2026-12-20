/**
 * What a campaign still needs before it can be submitted.
 *
 * A draft is allowed to be half-written: that is the point of creating it with a name and filling it in
 * over four screens. Submitting is the moment the record stops being the brand's own business and starts
 * sending invitations to people, so it is the moment the gaps have to be closed.
 *
 * Every gap is returned at once, in the order the wizard asks for the fields, and each one carries the
 * words the screen already prints. A refusal that named one field per attempt would make the brand fix
 * the name, submit, learn about the period, submit again - one round trip per missing field, on a form
 * whose own summary already knows all of them.
 *
 * One rule keeps this list honest: an item may only be required if a screen can satisfy it. Deliverables
 * are not on the list for that reason - the campaign record carries the column and invitations copy it,
 * but no screen sets it yet, and requiring it would leave every draft unsendable with a refusal the brand
 * has no control to act on. When the control ships, the item ships with it.
 */

export type MissingItemCode = 'NAME' | 'PERIOD' | 'BRANCH' | 'BUDGET' | 'AMOUNT_PER_INFLUENCER';

export type MissingItem = {
  /** Stable machine key, for a client that wants to mark the step rather than print the sentence. */
  code: MissingItemCode;
  /** The sentence the screen prints. Arabic, because the screens are, and a code is not a message. */
  message: string;
};

export type ReadinessFacts = {
  name: string | null;
  startsOn: string | null;
  endsOn: string | null;
  branchCount: number;
  compensation: 'CASH' | 'GIFT' | 'VOUCHER';
  paymentModel: 'CAMPAIGN_TOTAL' | 'PER_INFLUENCER' | null;
  budget: number | null;
  amountPerInfluencer: number | null;
};

export function missingBeforeSubmit(facts: ReadinessFacts): MissingItem[] {
  const missing: MissingItem[] = [];
  if (!facts.name?.trim()) missing.push({ code: 'NAME', message: 'الحملة بلا اسم: اكتب اسمًا لها' });
  if (!facts.startsOn || !facts.endsOn) {
    missing.push({ code: 'PERIOD', message: 'الحملة بلا مدة: تحتاج تاريخ بداية وتاريخ نهاية' });
  }
  if (facts.branchCount === 0) {
    missing.push({ code: 'BRANCH', message: 'الحملة بلا فرع: اختر فرعًا واحدًا على الأقل' });
  }
  // A gift campaign owes a gift, not money: asking it for a budget would refuse the one kind of campaign
  // that never pays cash.
  if (facts.compensation === 'CASH') {
    if (facts.paymentModel === 'PER_INFLUENCER') {
      if (facts.amountPerInfluencer === null) {
        missing.push({ code: 'AMOUNT_PER_INFLUENCER', message: 'الحملة بلا مبلغ لكل مؤثر: اكتب المبلغ' });
      }
    } else if (facts.budget === null) {
      missing.push({ code: 'BUDGET', message: 'الحملة بلا ميزانية: اكتب مبلغًا أو اختر هدية' });
    }
  }
  return missing;
}
