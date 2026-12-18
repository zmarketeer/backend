# Implementation Plan: Pooled scraping subscriptions

**Branch**: `001-pooled-subscriptions` | **Date**: 2026-12-18 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/001-pooled-subscriptions/spec.md`

## Summary

A pool of scraping subscriptions behind the social module's adapters. A request asks for a **capability** - profile, posts, engagement - for a platform and handle; the pool picks a subscription with headroom, spends it, and the adapter that answers is invisible to the caller.

Capability-first rather than endpoint-first is the whole design decision. A stored fact is keyed by `(platform, handle, capability)` and stamped with when it was learned. Whether engagement arrives inside the posts call or needs its own is then a property of the adapter, not of the model, the cache keys, or the pool - and cost is counted per capability actually needed rather than per endpoint we happened to call.

## Technical Context

**Language/Version**: TypeScript 5.x, Node 22, ESM (the repo's existing setup)

**Primary Dependencies**: NestJS, Drizzle ORM, Postgres, Redis/BullMQ (already present), `zod` for validation. No new dependency: the pool is a table, a transaction and a header parse.

**Storage**: Postgres for subscriptions, counters and cached facts. Redis is not used for counters - a counter in Redis that survives a flush but not a restart is the wrong half of the guarantee.

**Testing**: `pnpm test` (PGlite). The provider is a seam: a fake transport that can be told to answer 200, 403, 429, 5xx, or to carry rate-limit headers, so every branch is testable without spending a call.

**Target Platform**: the existing api and worker entrypoints.

**Project Constraints**: migrations are guarded with `to_regclass` and separated by `--> statement-breakpoint` (`migration-safety.spec.ts` enforces it); refusals write their audit row outside the caller's transaction; a transaction holds a pool connection, so no `this.db` query inside `db.transaction`.

**Scale/Scope**: tens of subscriptions per type at the start, hundreds later; thousands of cached facts. Not a high-QPS feature - the point is to be frugal, not fast.

## Constitution Check

No project constitution file exists yet, so the checks are the repo's own rules, which the plan obeys:

- migrations guarded and idempotent (0089 onward), journal entry per migration;
- every refusal is a typed `ConflictException`/`BadRequestException` with a `code`, never a bare throw;
- secrets are vault references, never columns, never logged;
- tests choose their rows and leave fixtures unmutated.

## Project Structure

### Documentation (this feature)

```
specs/001-pooled-subscriptions/
├── spec.md          # what the pool must do (written first)
├── plan.md          # this file
└── tasks.md         # the ordered build, written after this is agreed
```

### Source Code (repository root)

```
src/modules/social/
├── subscriptions/
│   ├── subscriptions.service.ts      # CRUD for subscriptions, console-facing
│   ├── subscription-pool.service.ts  # selection, reservation, cooldown, header reconciliation
│   ├── subscription-counters.ts      # the two counters and the reservation transaction
│   └── provider-headers.ts           # parse x-ratelimit-* into observed limits and a reset instant
├── capabilities.ts                   # the vocabulary: PROFILE | POSTS | ENGAGEMENT
├── facts/
│   ├── social-facts.service.ts       # read-through cache keyed by (platform, handle, capability)
│   └── social-facts.schema.ts        # drizzle table
├── adapters/
│   ├── rapidapi.adapter.ts           # one adapter, any host; the pool decides which subscription
│   └── (existing) instagram.adapter.ts, youtube.adapter.ts stay as they are until migrated
└── social.module.ts                  # registers the pool; still not imported by AppModule until decided
```

## The capability boundary

This is the part meant to outlive the collector.

```
Collector / screen
      │  asks for: (platform, handle, capability)
      ▼
SocialFactsService ── fresh? ──► answer from Postgres, no call, no quota
      │ stale or absent
      ▼
CapabilityProvider (interface)
      │  fetchProfile(handle) | fetchPosts(handle) | fetchEngagement(handle)
      ├── RapidApiProvider   → SubscriptionPoolService → one subscription → one HTTP call
      └── ApifyProvider      → existing adapter, no pool (Apify bills differently)
```

A provider declares which capabilities it can fill; the pool is one provider's problem, not the collector's. Adding a second provider means registering it, not editing the caller - and the same table of facts answers either way, so a fact learned through Apify is not re-bought through RapidAPI.

**Where it lives**: the interface sits with its consumer, in `capabilities.ts` beside the collector, not next to the RapidAPI code. That is the dependency rule the repo already follows elsewhere.

## What the pool must not assume

Two things are properties of the rows, not of the code:

- **The limit is whatever the row says.** Free plans are not all twenty requests a month; some hosts give a
  thousand. A subscription's ceiling is two integers on its row, enforced as read, and no code path knows a
  number. Twenty beside a thousand is a test, not a comment.
- **Capability coverage is per subscription.** A host that serves search and nothing else cannot answer an
  engagement request, and spending a request of a twenty-a-month plan on an answer that gets thrown away is
  the feature failing. Each subscription declares the capabilities it can fill (`NULL` = undeclared, asked
  for anything, which is the truth about rows written before the column); selection filters on it, so a
  subscription that cannot answer is not a worse candidate, it is not a candidate.

## Data model

- **scraping_accounts** (the existing table, extended rather than duplicated): `id`, `provider`, `label`, `secret_sealed`, `enabled`, `hourly_call_ceiling`, `monthly_call_ceiling`, `capabilities` (what this subscription can fill; `NULL` = undeclared), `last_used_at`, `last_ok_at`, `consecutive_failures`, `last_error_code`. Counters live in `social_key_usage` per `(key_id, window, window_start)`; rests in `social_key_cooldowns`.
- **scraping_subscription_events**: subscription, `at`, `capability`, `outcome` (CONSUMED | RATE_LIMITED | REFUSED | FAILED | HEADER_CORRECTION), `status_code`, `observed_remaining`. The audit trail behind FR-008 and the place a mistyped limit becomes visible.
- **social_facts**: `platform`, `handle`, `capability`, `payload` (jsonb), `learned_at`, `expires_at`, unique on the first three.

Counters are columns on the subscription row, not a separate ledger: they are read and written in one statement inside the reservation transaction, which is what makes two workers unable to double-spend.

## Selection and reservation

One transaction per request:

1. `SELECT ... FOR UPDATE SKIP LOCKED` over subscriptions for `(provider, platform, capability)` where `state = ACTIVE` and `cooldown_until <= now()` and `period_used < period_quota` and the minute window allows one more, ordered by `period_used ASC, last_used_at ASC NULLS FIRST`.
2. Skip any subscription whose remaining is 1 if another candidate has more (FR-012): the query orders by remaining descending when the minimum candidate remaining is 1.
3. Increment `period_used`, roll the minute window if it has expired, set `last_used_at`, commit.
4. Make the call outside the transaction. The reservation is already durable, so a crash after commit loses one request of quota rather than the pool's consistency - the safer direction.

`SKIP LOCKED` is what lets two workers reserve two different subscriptions instead of blocking on the same row.

## Header reconciliation

After every response, `provider-headers.ts` reads `x-ratelimit-requests-limit`, `-remaining` and `-reset` when present and writes them as observed values. If observed remaining differs from `period_quota - period_used`, the observed number wins, `period_used` is corrected, and a `HEADER_CORRECTION` event records both numbers. The reset is a **relative duration in seconds** on this provider, so it is converted to an instant at the moment of the response and stored as `period_reset_at`; the calendar month is used only before a subscription has ever answered.

## Error mapping

| Provider answer | Subscription state | Retry |
| --- | --- | --- |
| 200 | counters reconciled from headers | - |
| 401 / 403 | `UNUSABLE` until an operator re-enables | once, on another subscription |
| 429 | `RESTING` for `Retry-After`, else 60s | once, on another subscription |
| 5xx | `RESTING` 60s, quota **not** consumed | once, on another subscription |
| network failure | no state change, quota consumed | once, then the typed failure |

One fall-through, never a loop: a second failure returns the error the first subscription gave, so a pool of dead keys fails fast instead of walking the whole table.

## Complexity Tracking

Two things here are more machinery than the happy path needs, and both are deliberate:

- **The reservation transaction.** A plain increment would be simpler and would over-spend under two workers - the exact failure that makes a free tier unusable.
- **Header reconciliation.** Reading the provider's own numbers doubles the bookkeeping, and it is what turns a mistyped limit from a stream of 429s into one visible correction.

Everything else is deliberately plain: one table of facts, one pool, one adapter, no queue and no scheduler in this feature.

## What this plan does not decide

- **The plan tier.** Capacity, not shape. The same code runs on 20 calls a month or 50,000.
- **Whether the collector reads search only, or profiles too.** That is the owner's call, and the capability boundary means either answer is a caller-side decision.
- **Wiring `SocialModule` into `AppModule`.** A module nobody imports is not a feature, and that decision is already on the board.
