# Feature Specification: Unspent campaign budget as wallet credit

**Feature Branch**: `002-unspent-budget-credit`

**Created**: 2026-12-19

**Status**: Draft - all questions settled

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

So the change this decision needs is not a new money path. It is proving the credit is spendable end to end -
close, credit, then a campaign paid from the balance - against a definition of the credit that is now settled
rather than open.

## Decisions

Settled by Main on 2026-12-19, from his answer at 15:42. These are decisions, not options:

**D1. A credit is a ledger entry against the brand.** The balance is the sum of entries. There is no balance
column that a second code path maintains, because a column and a ledger disagree the first time an entry is
corrected, and the one that goes stale is always the column.

**D2. It never expires.** No job removes it, no period runs it out, and nothing tells a brand its money is about
to disappear.

**D3. It can be spent on a campaign budget only.** Not on a platform fee, not on a subscription. The wallet is
money for campaigns and nothing else.

**D4. It is not cashable.** A brand cannot turn a credit into a transfer out. `REFUND` stays what it is - support
returning money to a bank account, by hand - and this feature never writes one.

**D5. Closing an account is a manual review, not an automatic rule.** His answer: an account is not closed
until a deletion or closure request is sent, and on that the administration does a manual financial review and
returns the remaining balances by whatever method is agreed with the client, amicably.

So nothing in the system forfeits, expires, sweeps or zeroes a balance on closure. The request is what starts
the review, the balance stays on the ledger while it happens, and the return is a manual act whose method is
agreed case by case - not a rule a job applies.

## Requirements

**R1.** A campaign that closes - completed, canceled, by the brand, by an admin, or by the end-date job - credits
the brand's wallet with exactly the unspent part, once, in the closing transaction.

**R2.** The amount credited equals the release row's `released`. No second calculation, no rounding at the wallet.

**R3.** The credit is a ledger entry (D1): the balance is read as the sum of the brand's entries in that currency,
and no other column holds a second opinion about it.

**R4.** The currency is the campaign's own. A credit in EGP is not spendable on a campaign priced in SAR, and the
wallet shows them apart rather than summing them into one number.

**R5.** The credit is visible to the brand as its own kind, named in words a brand can read, with the campaign it
came from - so a brand asking "where did this come from" gets an answer, not a number.

**R6.** The credit can be spent on a campaign budget and on nothing else (D3): a campaign paid from the balance
draws it down and the ledger records the spend against the campaign. No path lets it pay a fee or a subscription.

**R7.** The credit never expires and is never removed by a job (D2).

**R8.** The credit is not cashable (D4). No transfer out, no refund path, no withdrawal method reads it.

**R9.** A closure or deletion request is what triggers the review, and it carries the wallet balance with it: the
request a person reads shows the balance, in its currency, so the manual review has the number in front of it
without anybody querying the database by hand.

**R10.** A manual return is a ledger entry like any other: the amount, the admin who did it, the method agreed
with the client, and the date. Money does not leave the system without a row that says who moved it and how.

**R11.** No automatic rule touches the balance at closure (D5): not forfeited, not expired, not swept. The close
path leaves it on the ledger until a person returns it, and that return is R10's entry.

**R12.** The admin screen that shows a closure request beside the balance waits for the console redesign, which is
paused. The API and the ledger entry do not wait: a request carries the balance and a return writes its row
whether or not a screen draws them yet.

**R13.** Nothing about this creates a payout document: no invoice is issued, no PDF is rendered, and no tax
document is produced. That stays out of scope until he says otherwise. A manual return is a ledger entry and a
transfer a person makes, not an invoice.

## Out of scope

- Any payout or refund to a bank account.
- Seller/buyer tax blocks, the PDF renderer and the invoice issue flow (standing instruction).
- Changing the nightly backup task.
