# Feature Specification: Unspent campaign budget as wallet credit

**Feature Branch**: `002-unspent-budget-credit`

**Created**: 2026-12-19

**Status**: Draft - the build waits on four wallet questions listed at the end, which are his to answer

**Input**: Ahmed's answer at 15:42 on 2026-12-19, relayed by Main: the unspent part of a campaign budget
becomes a **credit balance on the brand's wallet** when the campaign closes. Not a refund to the brand's bank
account, and not a balance carried inside the campaign.

## What the answer settles

Three readings were possible and he chose one:

- **Not a refund.** Money does not leave the platform. Nothing is sent back to a bank account, so the close of
  a campaign is not a payout event and does not need a transfer, an IBAN, or a review of a receipt.
- **Not carried inside the campaign.** The credit is the brand's, not the campaign's: closing campaign A must
  not make campaign B cheaper by an amount that only exists because A underspent. It lands on the wallet, where
  every campaign of that brand can see it and none of them owns it.
- **A credit on the wallet.** It is money the brand can spend on the platform, in the same currency the campaign
  was paid in.

## What already exists

The release path is built, and it already does what his answer says. This matters because the card read as
"unbuilt" and the honest statement is narrower: the mechanism exists, and what is missing is the definition of
the credit it creates.

- `settlements.release()` computes the unused part at close and answers a release row carrying `released`,
  `unusedBudget`, `feeDifference`, `currency`, or `ALREADY_RELEASED` for a campaign that already has one.
- `recordRelease()` runs inside the closing transaction (`campaigns.service.ts:959`), and on `RELEASED` writes
  `brandLedger.creditRelease()` with `amount: row.released` - the release row's own number, so the wallet and
  the row that explains it cannot disagree.
- The ledger already has the kind for it: `RELEASE` is documented in `enums.ts` as "the unspent part of a closed
  campaign coming back", separate from `RETURN` (a voided settlement's money) and `REFUND` (support returning
  money to a bank account). His answer rules out `REFUND` for this case, which the code already does.
- Wallet money is already spendable: `payment_funding_source` has `BALANCE` beside the transfer kinds, so a
  brand can pay for a campaign out of its balance without a new receipt.

So the change this decision needs is not a new money path. It is (a) proving the credit is spendable end to end
- close, credit, then a campaign paid from the balance - and (b) settling the four questions below, because they
decide what the credit *is* rather than where it goes.

## Requirements

**R1.** A campaign that closes - completed, canceled, by the brand, by an admin, or by the end-date job - credits
the brand's wallet with exactly the unspent part, once, in the closing transaction.

**R2.** The amount credited equals the release row's `released`. No second calculation, no rounding at the wallet.

**R3.** The currency is the campaign's own. A credit in EGP is not spendable on a campaign priced in SAR, and the
wallet shows them apart rather than summing them into one number.

**R4.** The credit is visible to the brand as its own kind, named in words a brand can read, with the campaign it
came from - so a brand asking "where did this come from" gets an answer, not a number.

**R5.** The credit can be spent: a campaign paid from the balance draws it down, and the ledger records the spend
against the campaign, so the balance after the spend is the sum of its entries and nothing else.

**R6.** A credit never expires silently and is never removed by a job. If a decision below says otherwise, the
change is to the ledger's vocabulary first and the code second.

**R7.** Nothing about this creates a payout: no invoice is issued, no PDF is rendered, and no tax document is
produced. That stays out of scope until he says otherwise.

## The four questions, for him

These are the ones with money in them, and the build waits on the answers rather than inventing them:

1. **What is a credit?** A ledger entry against the brand (so the balance is a sum of entries and can always be
   explained), or a balance column the ledger maintains? The first is what exists; the second is what most
   dashboards assume, and the two disagree the first time an entry is corrected.
2. **What can it be spent on?** A top-up on a future campaign, presumably - and nothing outside the platform. Is
   there any case where it should pay for something other than a campaign budget (a fee, a subscription)?
3. **What happens to it if the brand is closed or its account is deleted?** Forfeited, refundable on request, or
   carried against the record indefinitely?
4. **Does it ever expire?** Never, or after a stated period - and if it expires, what the brand is told before
   it does.

## Out of scope

- Any payout or refund to a bank account.
- Seller/buyer tax blocks, the PDF renderer and the invoice issue flow (standing instruction).
- Changing the nightly backup task.
