import { pgEnum } from 'drizzle-orm/pg-core';

export const userRole = pgEnum('user_role', ['ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF', 'MARKETING_MANAGER', 'FINANCE_MANAGER', 'INFLUENCER', 'PLATFORM_ADMIN']);
export const platformKey = pgEnum('platform_key', ['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK']);
// A campaign waits for approval after the brand submits it, then for the transfer that pays for it.
// The campaign's own path. The brand submits and the invitations go out at that moment; answers arrive
// while the campaign is COLLECTING_RESPONSES; the cost settles into AWAITING_PAYMENT; paying puts the
// receipt in front of the platform as PAID_AWAITING_VERIFICATION, which is deliberately not running
// because the reviewer has to confirm the transfer landed; the single approval starts it.
export const campaignStatus = pgEnum('campaign_status', [
  'DRAFT', 'AWAITING_APPROVAL', 'COLLECTING_RESPONSES', 'AWAITING_PAYMENT', 'PAID_AWAITING_VERIFICATION', 'ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELED',
]);
// The agreement axis: what the two sides agreed. PENDING until the influencer accepts a review that
// carries no price (ACCEPTED) or names a price (PRICED), then COMPLETED once the brand approves that
// price, or straight from ACCEPTED when there is no price to approve. COMPLETED says the deal is
// agreed and says nothing about whether the visit happened; that is the execution axis below.
// VISIT_BOOKED, CHECKED_IN, CONTENT_SUBMITTED and PUBLISHED stay in the type for rows written before
// the split and are no longer reachable: state.ts refuses them on this axis.
export const invitationStatus = pgEnum('invitation_status', [
  'PENDING', 'ACCEPTED', 'PRICED', 'DECLINED', 'EXPIRED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED', 'CANCELED',
]);
// The execution axis: the work an agreement sets in motion. NO_SHOW is the exit for a visit that never
// happened: it frees the slot and is never counted as a visit. CONTENT_APPROVED is the only state in
// which content reads as published.
export const invitationExecutionStatus = pgEnum('invitation_execution_status', [
  'NOT_BOOKED', 'BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'CONTENT_APPROVED', 'NO_SHOW', 'CANCELED',
]);
// Who decided a coverage. Null is not a value here on purpose: "the brand decided" and "nobody
// recorded who decided" must not share a representation, or an audit cannot tell them apart.
export const coverageDeciderKind = pgEnum('coverage_decider_kind', ['BRAND', 'PLATFORM', 'UNKNOWN']);
export const coverageStatus = pgEnum('coverage_status', ['PENDING', 'APPROVED', 'REVISION_REQUESTED', 'REJECTED']);
// What the platform owes a person for a campaign. ACCRUED is an agreement with no delivery behind it yet;
// PAYABLE is the same row once the execution axis shows the work happened; PAID is money sent, and a
// correction after that is a REVERSED pair of rows rather than an edit.
export const settlementStatus = pgEnum('settlement_status', ['ACCRUED', 'PAYABLE', 'PAID', 'VOID', 'REVERSED']);
// Which agreement number the row carries: the offer she accepted, or the counter the brand approved.
export const settlementBasis = pgEnum('settlement_basis', ['OFFER_ACCEPTED', 'COUNTER_APPROVED']);
// How she wants a withdrawal sent. The three rails are the ones the platform pays out on: a bank
// transfer, an InstaPay address, or a mobile wallet. The bank's own wallet is one of the providers
// rather than a fourth rail, because to the person it is the same thing: a wallet number and a phone.
export const withdrawalMethod = pgEnum('withdrawal_method', ['BANK_TRANSFER', 'INSTAPAY', 'WALLET']);
// The wallets the platform pays into. A new provider is an ADD VALUE here and one line in the app's
// list: the code is stored, so a label can change without a migration.
export const walletProvider = pgEnum('wallet_provider', ['VODAFONE_CASH', 'ORANGE_CASH', 'WE_PAY', 'ETISALAT_CASH', 'BANK_WALLET']);
// A withdrawal's life. REQUESTED is the reservation: the amount is held against the wallet while an
// admin decides. APPROVED means the transfer went out and the ledger rows behind it were paid.
// REJECTED and FAILED both return the reservation, and they are separate states because "we decided
// not to send it" and "we tried and the transfer did not go through" are different things to explain.
export const withdrawalStatus = pgEnum('withdrawal_status', ['REQUESTED', 'APPROVED', 'REJECTED', 'FAILED']);
// What a campaign asks influencers to do. Stored and shown, and gating nothing yet: only BRANCH_VISIT
// and POST_SHARE have mechanics behind them today, and a type that promised a mechanic it does not
// have would be a label lying about behaviour.
export const campaignTypeKey = pgEnum('campaign_type_key', [
  'BRANCH_VISIT', 'DELIVERY_REVIEW', 'POST_SHARE', 'POST_PUBLISH',
]);
// How a campaign pays money. PER_INFLUENCER carries one amount that prefills every invitation's offer;
// CAMPAIGN_TOTAL carries the campaign's own budget and leaves each invitation to be priced. The two
// are exclusive because a campaign that had both would have two answers to what it pays. A campaign
// with no money component at all stores null here: the design lets money and a gift be chosen
// independently, so "no money" is a real state and not the absence of a decision.
export const campaignPaymentModel = pgEnum('campaign_payment_model', ['PER_INFLUENCER', 'CAMPAIGN_TOTAL']);
// Whether the campaign pays money at all. Separate from `payment_model`, which says how a budget is
// expressed: a gift campaign is still per influencer, so the two questions are not the same one.
// CASH pays the influencer money. GIFT and VOUCHER pay in kind - the gift or the voucher is the value - so
// neither carries an amount and the platform's revenue on both is the fixed fee per participant. VOUCHER was
// added for the portal's third compensation card; it shares the gift-only money path rather than growing a
// second one, which is why every branch that used to test `=== 'GIFT'` now asks `offersCash()`.
export const campaignCompensation = pgEnum('campaign_compensation', ['CASH', 'GIFT', 'VOUCHER']);
// The language a campaign asks for in its content. Null is a real answer: a campaign created before this
// column existed has no language recorded, and giving it one would be inventing an instruction to influencers.
export const campaignContentLanguage = pgEnum('campaign_content_language', ['AR', 'AR_EN', 'EN']);
export const licenseStatus = pgEnum('license_status', ['NONE', 'PENDING', 'VERIFIED', 'REJECTED', 'EXPIRED']);
// Whether an influencer profile has been approved by the platform. An influencer signs herself up,
// so the profile starts PENDING and no advertiser sees her until an operator approves it. The column
// defaults to APPROVED because every profile that existed before self signup (seeded and
// admin-created) is already one the platform stands behind; only the signup path writes PENDING.
export const influencerApprovalStatus = pgEnum('influencer_approval_status', ['PENDING', 'APPROVED', 'REJECTED']);
export const paymentStatus = pgEnum('payment_status', ['SUBMITTED', 'APPROVED', 'REJECTED']);
// Whether a linked account has been proven to belong to the influencer. The link-only entry point
// creates a PENDING row, which is hers to see and nobody else's: every advertiser-facing read filters
// to VERIFIED, so a handle she typed but nobody checked cannot move a follower count or a picture onto
// a profile a brand is looking at. Defaults to VERIFIED because every account that existed before the
// entry point was written came from a read of the platform itself.
export const influencerAccountStatus = pgEnum('influencer_account_status', ['PENDING', 'VERIFIED']);

// One fine-grained category per notification, chosen by the emitter. The chips a surface shows are a
// client-side set over these values, so no grouping or chip name ever reaches the payload.
export const notificationCategory = pgEnum('notification_category', [
  'campaigns', 'coverages', 'invitations', 'messages', 'branches_visits', 'payments', 'verification_licences', 'system', 'disputes',
]);
// The tone is fixed by the value the emitter picks: requires_action reads red, deadline amber, amount
// green, pending a neutral chip, none has no chip. A client-side rule over the category cannot
// reproduce that. pending is for a row waiting on somebody without being urgent: a licence under
// review says قيد المراجعة and needs no action from the reader. Appended rather than grouped so the
// migration is an ADD VALUE and no column is rewritten.
export const notificationStatus = pgEnum('notification_status', ['requires_action', 'deadline', 'amount', 'none', 'pending']);
export const notificationActorKind = pgEnum('notification_actor_kind', ['influencer', 'brand', 'staff', 'system']);
export const notificationActionKind = pgEnum('notification_action_kind', ['primary', 'secondary']);

// Where a device can receive an OS-level notification. Both values are addressed through the same
// FCM project: Android with its own registration token, iOS with the APNs token that FCM forwards
// once the project holds an APNs auth key.
export const devicePlatform = pgEnum('device_platform', ['IOS', 'ANDROID', 'WEB']);
// What happened to one push, for one device. SKIPPED is a decision rather than a failure: iOS stays
// off until the Firebase project has an APNs key, and a row that says why beats one that says FAILED.
export const pushDeliveryStatus = pgEnum('push_delivery_status', ['SENT', 'FAILED', 'SKIPPED']);

// A change to a brand's team. Kept as an event rather than a column because the membership row it
// describes may not exist afterwards: a removal deletes it. UPDATED carries role and branch scope on
// both sides in one row, since one request can change both and splitting them would invent two acts.
export const brandMemberEventAction = pgEnum('brand_member_event_action', ['UPDATED', 'REMOVED']);

// Chat, one model for all three relationships: the kind names the pair of sides a thread joins, and
// that is the whole permission rule. A fourth kind is a new pair, not a new table.
export const conversationKind = pgEnum('conversation_kind', ['ADMIN_INFLUENCER', 'ADMIN_BRAND', 'BRAND_INFLUENCER']);
// Which side of a thread a person or a message is on. Stored on the message as it was written: a
// person who later joins the brand must not rewrite who said what before they arrived.
// Who may see a message. PUBLIC is what the two sides of a thread read. INTERNAL is the platform's own
// note about a thread: written in the console, read only there, and never counted in a preview, an
// unread badge or a notification, because a party must not even learn that one exists.
export const messageVisibility = pgEnum('message_visibility', ['PUBLIC', 'INTERNAL']);
export const conversationSide = pgEnum('conversation_side', ['PLATFORM', 'BRAND', 'INFLUENCER']);
// What a message is about, when it is about something. No default: most messages are about nothing
// but the conversation, and a reference invented to fill the column would be a claim.
export const messageRefKind = pgEnum('message_ref_kind', ['CAMPAIGN', 'INVITATION', 'COVERAGE']);

// Who an audit row is for, not who wrote it: BRAND rows are read by the organization named on the row,
// PLATFORM rows only by the platform. The scope is the audience, so a writer that cannot name the
// audience writes no row.
export const auditScope = pgEnum('audit_scope', ['BRAND', 'PLATFORM']);
// A person acted, or the platform did: the no-show sweep and a migration have no user behind them.
export const auditActorKind = pgEnum('audit_actor_kind', ['USER', 'SYSTEM']);

// A verification request is her own ask, separate from is_verified (the badge) and from approval_status
// (the signup gate). A REJECTED request must be readable as a refused verification, never as a refused
// signup, so it carries its own state and its own reason.
export const verificationRequestStatus = pgEnum('verification_request_status', ['PENDING', 'APPROVED', 'REJECTED']);
// The brand's wallet has five kinds of movement and no balance column. A transfer in, a campaign paid for
// out of the balance, the unspent part of a closed campaign coming back, a voided settlement coming back,
// and support returning money to the brand's bank account. The direction is the kind, never a sign, so a
// reader cannot mistake an out for an in.
export const brandLedgerKind = pgEnum('brand_ledger_kind', ['TRANSFER_IN', 'SPEND', 'RELEASE', 'RETURN', 'REFUND']);
// What paid for a campaign. A TRANSFER is money the platform received and approved; a BALANCE is the
// brand's own wallet money, spent without a transfer. The wallet needs the difference: a transfer credits
// the balance before it is spent, a balance payment does not credit anything.
// The transfer-like methods are the ones that arrive with a receipt and are reviewed: a bank transfer, an
// InstaPay transfer, and a transfer into a digital wallet. They differ in where the money landed, which is a
// fact an admin checking the receipt needs, so each is its own value rather than one TRANSFER with a note.
// BALANCE stays the odd one out: nothing arrives from outside, the brand's own wallet pays, and there is no
// receipt to check.
export const paymentFundingSource = pgEnum('payment_funding_source', ['TRANSFER', 'BALANCE', 'INSTAPAY', 'DIGITAL_WALLET']);

// A self-serve top-up's life. SUBMITTED is the brand having sent the money and shown the receipt - nothing has
// reached the wallet. CONFIRMED is the platform having checked it, which is the moment the single TRANSFER_IN row
// is written. CANCELLED is the platform refusing it: no ledger row at all, so nothing has to be reversed.
// There is no EXPIRED state on purpose: money that really arrived does not become unreal because a clock passed,
// so lateness is shown as a flag on the row and a person still decides.
export const walletTopupStatus = pgEnum('wallet_topup_status', ['SUBMITTED', 'CONFIRMED', 'CANCELLED']);
// Where the brand says it sent the money. The same three rails the campaign receipts already accept, named
// separately so a top-up never has to pretend to be a campaign payment to say where its money went.
export const walletTopupMethod = pgEnum('wallet_topup_method', ['BANK_TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET']);

// The kinds of cooperation a profile says she prefers. Codes, not free text, so a filter can use them later.
export const collaborationType = pgEnum('collaboration_type', ['PAID_CAMPAIGNS', 'FIELD_VISITS', 'PRODUCT_SHIPPING', 'VOUCHERS']);
// The licence categories the frames name, in their own words: a trusted-licence individual (category A), an
// advertising licence for companies, and an independent content-creation permit.
export const licenseCategory = pgEnum('license_category', ['TRUSTED_INDIVIDUAL_A', 'ADVERTISING_COMPANY', 'INDEPENDENT_CONTENT']);

// How a brand pays. The same words the payment itself carries (`payment_funding_source`), because a saved
// method that calls itself WALLET while the receipt it fills calls itself DIGITAL_WALLET is two names for one
// thing, and the receipt's name is the one on the money. BALANCE is not here on purpose: a balance is not a
// destination a brand saves, it is money already in the account.
export const brandPaymentMethod = pgEnum('brand_payment_method', ['TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET']);

// Which way a WhatsApp message crossed the line.
//
// Stored rather than derived from who sent it: a message the console sends and a message typed on the
// phone itself are both OUTBOUND, and a reader that asked "was the sender the platform" would file the
// second one as inbound and show a person their own words coming back.
export const whatsappMessageDirection = pgEnum('whatsapp_message_direction', ['INBOUND', 'OUTBOUND']);

/**
 * Where a message entered the platform, which direction alone cannot say.
 *
 * OUTBOUND covers two different things: words the platform sent through the console, and words the owner of
 * the number typed on their own phone. The thread drew both as «إدارة المنصة», which attributed a person's
 * sentence to the platform - the one thing a record of who said what must never do.
 *
 * NOT_RECORDED exists because the rows written before this column existed cannot be told apart, and guessing
 * them into either bucket would invent history. A gap that says it is a gap is the only honest reading.
 */
export const whatsappMessageSource = pgEnum('whatsapp_message_source', ['PLATFORM', 'LINE', 'NOT_RECORDED']);

/**
 * How far a message got, as WhatsApp reports it after the send.
 *
 * The console drew every outbound message the same way, so a message that never left the phone and one that
 * was read looked identical - and a brand reading that screen takes it as truth. The states are WhatsApp's
 * own: PENDING before the server answered, SENT once it did, DELIVERED when the handset took it, READ when it
 * was opened. FAILED is the one the provider refused. RECEIVED is the state of a message that came to us: its
 * delivery is not ours to report. NOT_RECORDED is a gap, for rows written before any of this was kept.
 *
 * The order of the values is the order of progress, and the code that applies an update relies on it: a late
 * acknowledgement may move a message forward and must never move it back.
 */
export const whatsappMessageStatus = pgEnum('whatsapp_message_status', [
  'FAILED',
  'NOT_RECORDED',
  'RECEIVED',
  'PENDING',
  'SENT',
  'DELIVERED',
  'READ',
]);

// Where a message the console asked to send has got to. SENDING is a claim, not a progress bar: it is what
// stops a second poller from sending the same sentence twice, and a row left in it is a send that died
// with its worker rather than one still in flight.
export const whatsappOutboxStatus = pgEnum('whatsapp_outbox_status', ['PENDING', 'SENDING', 'SENT', 'FAILED']);

// Which website chrome menu a CMS link belongs to.
export const cmsMenuKey = pgEnum('cms_menu_key', ['HEADER', 'FOOTER_PLATFORM', 'FOOTER_LEGAL']);
// Visual tone of a CMS contact channel badge on the website contact page.
export const cmsBadgeVariant = pgEnum('cms_badge_variant', ['PRIMARY', 'TINTED', 'MONO']);

// Where a brand's request to leave has got to. Four states rather than a boolean: "someone looked at it" and
// "the money went back" are different facts, and a request that was withdrawn is not a request that was
// refused - the brand is still trading.
export const brandClosureStatus = pgEnum('brand_closure_status', ['PENDING', 'REVIEWED', 'RETURNED', 'WITHDRAWN']);

// How often the platform's scrapers should refresh a country's public profiles. The console's add-country screen
// draws three choices with the cadence beside them (عالية = every 6 hours, متوسطة = daily, منخفضة = weekly), so the
// three are stored rather than a free-text interval: a number typed per country is a number nobody can compare.
export const countryScrapingPriority = pgEnum('country_scraping_priority', ['HIGH', 'MEDIUM', 'LOW']);

// Where a country is in its launch, as the console draws it: ACTIVE is a live market, PILOT is a trial that runs
// but is not announced, DRAFT is a market set up ahead of time and hidden from clients. Three states because
// "running in a trial" is neither of the two a boolean can say, and a country half-configured must not read as
// live. `campaigns_enabled` stays the gate every reader uses and is derived from this, so the two cannot disagree.
export const countryLaunchState = pgEnum('country_launch_state', ['ACTIVE', 'PILOT', 'DRAFT']);
