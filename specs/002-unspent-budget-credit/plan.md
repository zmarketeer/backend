# Implementation Plan: Unspent campaign budget as wallet credit

**Branch**: `feat/brand-closure-return` | **Date**: 2026-12-19 | **Spec**: [spec.md](./spec.md)

## Summary

Most of the spec is already true in the code: a campaign's close credits the brand's wallet with a `RELEASE`
ledger entry, the balance is the sum of entries per currency, and nothing expires or cashes a credit out. What
does not exist is the end of the story - a brand closure request, and the manual return a person makes after it.

So this build is two things and no more:

1. **A closure request** that carries the wallet balance with it, per currency, as it stood when the request was
   made. Not a status flag on the brand: a request is a thing a person reads, and it has to say what is owed.
2. **A manual return**, written as a ledger entry with the amount, the admin who did it, the method agreed with
   the client and the date.

## What already exists, checked rather than assumed

- `recordRelease()` (`campaigns.service.ts:959`) writes `brand_ledger.creditRelease()` with `kind: 'RELEASE'`
  inside the closing transaction, amount = the release row's own `released`.
- `brandLedger.figures()` (`brand-ledger.service.ts:249`) reads the balance as the sum of entries per currency
  with a `SIGN` per kind, and never sums across currencies. That is D1 already, and this build does not add a
  balance column.
- `brand_ledger_entries` (`core.ts:1036`) already carries everything R10 asks for: `amount`, `actor_user_id`
  (the admin), `external_ref` (the bank reference for money that moved), `reason` (in the brand's words),
  `occurred_at` (the date). **No new ledger columns are needed**, and no new kind is needed either: `REFUND` is
  already documented as support returning money to the brand's bank account, which is exactly a manual closure
  return.
- Nothing in the codebase expires, forfeits or cashes out a credit today, so R7 and R8 of the spec are already
  true. They are recorded in the spec so nobody adds one by accident.

## What does not exist

- No closure or deletion request of any kind: `grep -rn "closureRequest|deletionRequest|closeAccount" src` finds
  nothing, and `brands` has no status column that says a brand asked to leave.
- No route that writes a `REFUND` entry by hand. The kind exists; nothing produces it.

## Design

### The request

A new table, `brand_closure_requests`:

| column | why |
| --- | --- |
| `id` | |
| `brand_id` | who is leaving |
| `requested_by_user_id` | the person who asked, nullable so a request outlives the account |
| `reason` | their words, optional |
| `balance` (jsonb) | **the balance at the moment of the request**, per currency: `[{ currency, available }]`. Stored, not derived: the review has to see what was owed when the request was made, not what is left after someone spent it. |
| `status` | `PENDING` -> `REVIEWED` -> `RETURNED`, or `WITHDRAWN`. Not a boolean: "someone looked at it" and "the money went back" are different facts. |
| `reviewed_by_user_id`, `reviewed_at` | who did the manual review |
| `created_at`, `updated_at` | |

One open request per brand (`unique index on brand_id where status = 'PENDING'`), because two open requests for one
brand is two people reviewing the same money.

### The return

An admin route that writes a `REFUND` entry through the existing `brandLedger.write()`:

- the amount, in a currency the brand actually holds;
- `actor_user_id` = the admin (never null: money leaving by hand must name a person);
- `external_ref` = the reference of the transfer that was made, and `reason` = the method agreed with the client,
  in words the brand will read;
- refuses an amount larger than the balance at the time of the write (the balance is read in the same
  transaction), so a return cannot overdraw a wallet.

Then the request moves to `RETURNED` with the entry's id, in the same transaction.

### The wind-down, and why the snapshot needs it

A closure request that is a note in a table while the brand keeps trading makes the number in the review
decorative: the snapshot says what was owed when the request was made, and the live balance moves away from it
in the one direction that looks like a mistake to whoever reads it. So an open request freezes spend, in three
places and no more:

- **No new campaign submitted** by that brand, and no top-up approved on an existing one.
- **No balance spend**: a campaign cannot be paid out of the wallet while the request is open.
- **Existing campaigns keep running.** The freeze stops new commitments, not work in flight; a campaign that
  should stop is cancelled by the same manual review, deliberately and by a person, not as a side effect of the
  request.

Two consequences worth writing down rather than discovering:

- **Withdrawal lifts the freeze in the same transaction.** A brand that withdraws its request trades again
  immediately, and the request row keeps the snapshot it took so the history says what was owed when it was
  asked.
- **If the balance moves anyway while the request is open** - a campaign closing and crediting a release, a
  settlement voided - the request is not silently stale. The return writes against the balance read at that
  moment, and the review sees both numbers: what was owed at the request, and what is owed now.

This is one paragraph of behaviour and one query in three places, and it is the difference between a closure
process and a comment. It is in this build unless Main says otherwise.

### What is deliberately not here

- No automatic anything at closure: no job, no sweep, no expiry. D5 and R11 of the spec.
- No admin screen. The route and the row exist; the console redesign is paused, and R12 says the API does not wait.
- No change to the release path, which is already right.

## Testing

- A close credits `RELEASE` exactly once, and the balance reads as the sum of entries (`figures`), per currency.
- A closure request stores the balance it saw, and a second open request is refused.
- A manual return writes one `REFUND` entry with the admin, method and reference, and moves the request to
  `RETURNED`.
- A return larger than the balance is refused, and writes nothing.
- A return with no admin is refused (the column is not nullable in the service's input, and the route is
  admin-only).

Mutation checks: drop the balance snapshot from the request and the "stores the balance it saw" case must fail;
drop the overdraw guard and the refusal case must fail.
