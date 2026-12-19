# Feature Specification: Her rate, then a counter, then the brand decides

**Feature Branch**: `003-invitation-counter-offer`

**Created**: 2026-12-19

**Status**: Draft - settled, no open questions

**Input**: Ahmed's answer at 15:42 on 2026-12-19, relayed by Main: the invitation carries **the influencer's own
rate from her profile**. She can accept it or modify it, and a modification is a change request to the
campaign's creator, who approves or rejects it. The loop is: brand sends at her posted rate, influencer accepts
or counters, brand accepts or rejects the counter. Not a per-influencer price typed at send time, and not a free
proposal from nothing.

## What the answer settles

- **The opening number is hers, not the brand's.** A brand does not type a price when it invites a person; the
  offer is whatever she published on her profile. So two influencers in one campaign are offered different
  amounts, and neither amount was chosen by the brand.
- **The counter is an answer to an offer, not a proposal in the void.** She can only move a number she was
  offered, which is why the existing "make a counter-offer" guard stays: a counter needs an offer to be a
  counter.
- **The brand decides.** The counter is a request, not a new price: until the campaign's creator accepts it,
  the agreed number is still the offer, and the invitation is not settled.
- **One lifecycle, not two kinds of invitation.** A counter is a state on the invitation. The same row moves
  from offered to countered to agreed, and there is no second invitation object for a negotiated price.

## What already exists

Most of the loop is built. The honest statement is that one number is wrong and the states around it already
work:

- `invitations.proposePrice()` (`invitations.service.ts:497`) moves the invitation to `PRICED` and stores
  `proposedNet` + `proposedAt`, with `assertCounterOfferIsMeaningful()` refusing a counter where there is
  nothing to counter, and `LATE_ADDITION_FIXED_PRICE` refusing one on a row whose price was fixed after the fact.
- The brand's approval exists and stamps `priceApprovedAt` (`invitations.service.ts:566`). That stamp is what
  makes the settled figure `proposedNet` instead of `offerNet` in payments (`payments.service.ts:561`).
- Her rate is already stored on the profile: `ratePerCampaignNet` and `rateCurrency`, gated on `hasRate` so a
  profile with no rate is not a profile with a rate of zero (`core.ts:292`).
- **The wrong number:** `releaseQueuedInvitees()` sets `offerNet` from the campaign, not from her profile -
  `campaign.paymentModel === 'PER_INFLUENCER' ? campaign.amountPerInfluencer : null`
  (`campaigns.service.ts:1221`). On a campaign-budget campaign the offer is `null`, so she is invited to a
  campaign with no price at all. That is not a placeholder any more; his answer makes it wrong.

## Decisions

Settled by Main on 2026-12-19, from his answer at 15:42. These are decisions, not options:

**D1. No rate, no invitation.** A brand cannot invite an influencer who has not set a rate on her profile. The
invite path refuses with a sentence that names the reason, rather than sending an offer of nothing.

**D2. A rate in another currency is refused at invite time.** No conversion and no invented exchange rate: her
rate currency must be the campaign's currency, or the invitation is refused and the brand is told which person
and which currency.

**D3. The campaign's per-influencer amount goes.** The budget ceiling is the limit. The brand's per-person figure
cannot be both the ceiling and the offer, and after this change the offer is hers.

**D4. One counter only.** She accepts the offer or counters it once. The brand then approves or rejects, and a
rejection ends the negotiation on that invitation.

## Requirements

**R1.** An invitation to a money campaign carries an offer equal to the influencer's own published rate for the
campaign, read at send time and stored on the invitation - so a rate she changes tomorrow does not silently
rewrite what she was offered today.

**R2.** The offer is never typed by the brand in the send flow. There is no per-influencer amount field on the
invite screen, and the API does not accept one.

**R3.** A campaign-budget campaign is no exception: every invitation carries an offer. `null` is reserved for
compensation that is not money (a gift campaign), and the two must not look alike.

**R4.** An influencer with no rate is refused at invite time, by name, with a sentence a brand can act on (D1).
The refusal is per person, not per campaign: the rest of the invitees still go.

**R5.** A rate whose currency is not the campaign's is refused at invite time, naming the person and the currency
(D2). Nothing is converted.

**R6.** She accepts the offer, or counters it with a single number. A counter moves the invitation to a state that
says a decision is pending, and the brand sees the number she asked for beside the number she was offered.

**R7.** The brand approves or rejects. Approving settles the invitation at her number and records when; rejecting
returns it to the offered state with the reason recorded. A rejected counter cannot be followed by another
counter on that invitation (D4).

**R8.** The cost the brand is charged follows the agreed number, not the offered one: an approved counter raises
what the campaign owes for that person, and the payment path reads the agreed figure (`payments.service.ts:561`
already does). The campaign's budget ceiling still bounds the campaign - a counter that would take it over the
ceiling is the brand's decision to make when it approves, and the approval must say so rather than failing
later at payment time.

**R9.** A counter that arrives after the campaign's cost was fixed is refused with a readable reason - the
late-addition rule stays exactly as it is.

**R10.** Nothing about a counter changes who may read the conversation: it is a lifecycle event on the
invitation, with its own audit row and its own notification, not a message in a thread.

## Out of scope

- A free proposal from nothing (an influencer naming a price for a campaign she was not invited to).
- Any change to the settlement release or to the wallet credit - that is `002-unspent-budget-credit`.
- Seller/buyer tax blocks, the PDF renderer and the invoice issue flow (standing instruction).
