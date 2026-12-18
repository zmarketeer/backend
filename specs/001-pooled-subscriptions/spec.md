# Feature Specification: Pooled scraping subscriptions

**Feature Branch**: `001-pooled-subscriptions`

**Created**: 2026-12-18

**Status**: Draft

**Input**: Ahmed is on the RapidAPI free plan. He will supply several subscriptions for the same kind of scraping, each with different usage limits, and the adapter must respect each subscription's limits when making a request.

## What the pool is for

Not a capacity optimisation bolted on later. At the start there will be several free subscriptions per scraping type, all in one pool, until they cover the need; at production scale the same pool holds paid subscriptions instead. So the pool's first job is to **aggregate many small quotas into one usable one** - twenty requests a month each is the starting case, not the edge case - and its second job is to make upgrading a matter of adding a subscription rather than changing code.

That also sets the collector's call pattern, which the pool cannot fix on its own: search first, because it is one call and tells you who exists; profile only for the candidates worth it; and cache what was learned, so the same question is never paid for twice.

### The arithmetic, worked out

Twenty requests a month per free subscription. Profile numbers are one call per influencer; posts and engagement are a second, and per-post detail a possible third. Taking the two-call case as the honest planning number:

| Subscriptions in the pool | Calls a month | Influencers a month (2 calls each) |
| --- | --- | --- |
| 1 | 20 | 10 |
| 10 | 200 | 100 |
| 50 | 1,000 | 500 |
| 500 | 10,000 | 5,000 |

On free tiers this is a **bounded refresh of a chosen list**, not a sweep of the discovery pool. The $28.99 tier - 50,000 calls a month - is what turns the same code into a sweep, and it is one subscription rather than fifty.

## Why this exists

One host with one key is a single point of failure that fails by running out. The free plan is 20 requests a month; the paid tier is 50 a minute. A collector that assumes one subscription either stops on the 21st request of the month, or - worse - keeps calling and takes 429s that look like provider trouble.

Several subscriptions for one scraping type turn "we ran out" into "this one is resting, use the next". The whole feature is the bookkeeping that makes that true.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A scraping call picks a subscription with headroom (Priority: P1)

The collector needs an Instagram profile. Two subscriptions for Instagram profiles exist; one has 3 requests left this month, the other has 900. The call goes to the one with headroom, and the response is the profile.

**Why this priority**: this is the feature. Without it, a second subscription changes nothing.

**Independent Test**: seed two subscriptions for one type with different counters, make one call, assert the call used the one with headroom and that its counters moved.

**Acceptance Scenarios**:

1. **Given** two subscriptions for a type, both with headroom, **When** a request is made, **Then** exactly one is chosen and both of its counters are incremented before the request leaves.
2. **Given** one subscription at its per-minute limit and one with room, **When** a request is made, **Then** the one with room is used.
3. **Given** one subscription out of monthly quota and one with room, **When** a request is made, **Then** the one with room is used.

---

### User Story 2 - Every subscription is out, and the caller is told why (Priority: P1)

All subscriptions for a type are exhausted. The call fails with a sentence that names the limit and when it resets - "the Instagram profile subscriptions are out until 2027-01-01 00:00 UTC (monthly) and one of them is free again in 40 seconds (minute)" - rather than retrying into a wall.

**Why this priority**: a silent retry burns the next subscription's quota and looks, in logs, exactly like the provider being down.

**Independent Test**: set every subscription to zero headroom, make a call, assert the error type, the named limit and the reset time.

**Acceptance Scenarios**:

1. **Given** every subscription for a type is out of monthly quota, **When** a request is made, **Then** it fails immediately with a message naming the monthly limit and the earliest reset.
2. **Given** every subscription is rate-limited but none is out of quota, **When** a request is made, **Then** the message says the rate limit and the seconds until the earliest one frees.

---

### User Story 3 - A provider refusal marks one subscription, not the pool (Priority: P2)

A key is refused with 403 "not subscribed" - the subscription was cancelled on the dashboard. That one subscription is marked unusable; the next call uses another. A 429 rests that subscription for its `Retry-After`. A 5xx rests it briefly and does not count against the monthly quota.

**Why this priority**: without the distinction, one dead key takes the whole type down, and one bad minute takes a good key out for the month.

**Independent Test**: force each status from a fake transport and assert the subscription's state and cooldown, and that the monthly counter moved only for the cases that actually consumed a request.

**Acceptance Scenarios**:

1. **Given** a 403 from a subscription, **When** the response is read, **Then** that subscription is marked unusable until an operator re-enables it, and the call is retried once on another subscription for the same type.
2. **Given** a 429 with `Retry-After: 30`, **Then** that subscription rests 30 seconds and the request is retried on another subscription.
3. **Given** a 5xx, **Then** the subscription rests for a short fixed period and its monthly counter is not incremented again.

---

### User Story 4 - A new subscription is added without a deploy (Priority: P1)

Ahmed buys a second Instagram subscription. An operator adds it in the console - host, key, type, limits - and the collector uses it on the next call. No deploy, no env change, no restart.

**Why this priority**: he said he will supply several; if adding one needs a release, the feature is unusable in practice.

**Independent Test**: insert a subscription through the admin route, make a call, assert it was eligible.

**Acceptance Scenarios**:

1. **Given** a new subscription added through the console, **When** the next request for its type runs, **Then** it is a candidate without a restart.
2. **Given** a subscription disabled in the console, **When** a request runs, **Then** it is not chosen.

### Edge Cases

- Two workers ask for the same subscription at the same instant: the counter must not go to 2 while the provider sees 1, and the second worker must see the first's increment.
- A request that fails before reaching the provider (timeout, DNS) must not consume monthly quota - or must be treated as consumed deliberately and said so.
- The month boundary: a counter that resets at a fixed UTC instant, not "30 days after creation", so two subscriptions added a week apart reset together and the operator has one date to reason about.
- A subscription whose key is replaced (same host, new key) is a new credential on the same limits; it should not silently inherit a cooldown caused by the old key.
- Clock skew between workers: the reset comparison uses the database's clock, not each process's.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: A subscription MUST be identified by: provider host, credential (a vault-held key reference, never a plaintext column), scraping type, and its limits. It MUST be creatable, editable and disableable without a deploy.
- **FR-002**: A subscription MUST carry two independent limits: a **period quota** (count per calendar period, free tier is 20 per month) and a **rate limit** (count per minute, paid tier is 50 per minute). Both are per subscription.
- **FR-003**: Both counters MUST be checked **before** every request, and incremented in the same transaction that reserves the request, so two workers cannot both spend the last slot.
- **FR-004**: The counters MUST live in Postgres, not in process memory, so a restart does not hand out a fresh quota and two workers share one count.
- **FR-005**: When no subscription for a type has headroom, the request MUST fail with a typed error naming **which limit** blocked it and **when** the earliest subscription frees up. It MUST NOT silently retry.
- **FR-006**: Provider responses MUST map to subscription state: 403 "not subscribed" marks unusable until an operator acts; 429 rests for `Retry-After` (default one minute); 5xx rests for a short fixed period; 2xx consumes the period quota. A failed attempt on one subscription MUST fall through to the next for the same type, once.
- **FR-007**: Selection among eligible subscriptions MUST be deterministic and explainable: least-used-this-period first, ties broken by the oldest last-used, so load spreads and the log can say why.
- **FR-012**: The pool MUST NOT spend the last of a subscription's headroom on a request another subscription could serve. A call that would leave a subscription at zero goes to the one with the most remaining instead, so a small quota is not consumed by work a larger one could have done.
- **FR-013**: The collector MUST cache what it learns, keyed by the question asked (platform + handle + capability), with the time it was learned, so a refresh does not re-buy a figure it already holds. A cached answer older than its freshness window is a reason to spend a call; a fresh one is not.
- **FR-008**: Every refusal and every fall-through MUST be recorded - which subscription, which status, which counter - so an operator can see the pool's health without reading provider dashboards.
- **FR-009**: The period reset MUST default to a fixed calendar instant in UTC, stored as a date, so all subscriptions reset together.
- **FR-010**: When a provider response carries rate-limit headers, the pool MUST record what the provider said beside what the operator typed: requests remaining and the reset it reports. **The header wins for the next decision**, and the subscription is marked stale so the console can say the typed number is out of date. A mistyped limit then becomes one visible correction instead of a stream of 429s.
- **FR-011**: The provider's own reported reset overrides the calendar default. RapidAPI reports its reset as a **relative duration in seconds** (`x-ratelimit-requests-reset: 2676762` on a real response), not as a date, so the pool stores "resets in N seconds, measured at time T" and never assumes the provider resets on the calendar month. Calendar UTC is what we plan against; the header is what we believe.

### Key Entities

- **Scraping subscription**: host, type, credential reference, period quota and period count, rate limit and per-minute count, state (active / resting / unusable), cooldown until, last used at, period start.
- **Subscription usage event**: subscription, timestamp, outcome (consumed, rate-limited, refused, failed), status code. The audit trail behind FR-008.
- **Scraping type**: what is being read - profile, posts, hashtag search - the unit the pool is chosen for. It is the same vocabulary the social module already uses for its adapters.

## Success Criteria *(mandatory)*

- Adding a subscription in the console makes it usable on the next call with no deploy. Verified by test.
- A pool with one exhausted and one healthy subscription serves every request from the healthy one, and the exhausted one's counters do not move.
- A request against a fully exhausted pool fails in under 50ms with a message naming the limit and the reset time - it does not wait, retry, or hit the provider.
- Two concurrent requests cannot exceed a subscription's per-minute limit by more than the pool's other subscriptions allow.
- Restarting the API mid-period does not restore spent quota.

## Evidence from a real response

One live call on 18 December 2026, `POST /search_ig.php` with `search_query=nike`, answered 200 with these headers:

```
x-ratelimit-requests-limit: 20
x-ratelimit-requests-remaining: 18
x-ratelimit-requests-reset: 2676772          (seconds, relative - not a date)
x-ratelimit-rapid-free-plans-hard-limit-limit: 500000
x-ratelimit-rapid-free-plans-hard-limit-remaining: 499998
```

So both counters the feature tracks are reported by the provider, and the reset is relative. No `Retry-After` appeared on a 200; it is expected only on a 429 and the pool treats its absence as "rest one minute".

The response body is a **search hit list**: `users` (5 for that query), `hashtags`, `places`, `see_more`, `inform_module`, `rank_token`. Each user carries 15 fields, and the follower count appears only as display prose - `search_social_context: "289M followers"` - with no post count and no recent posts. Profile numbers therefore need the User Data and User Posts endpoints, two further calls per influencer, which is the number that decides whether a plan can carry a sweep.

## Risk to record, not to design around

RapidAPI's terms generally forbid holding multiple accounts in order to get around a usage limit, and accounts can be closed for it. This has been put to the product owner; it is his decision, and it is recorded here so no reader mistakes the pool for a licence.

The pool is right regardless: it is the same pool that will hold his paid subscriptions later, and it is what makes adding a second paid subscription a console action instead of a deploy. **Nothing in this design assumes unlimited free accounts** - the capacity target is a bounded refresh at whatever the pool actually holds, and the arithmetic above is the only capacity claim made.

## Assumptions

- The keys live in the vault, and the database holds a reference to the vault item rather than the key itself. This follows the rule already in force for the RapidAPI key: the secret is set once and never read back.
- Limits are recorded per subscription by hand when it is added, as the planning number. They are corrected by what the provider reports on its responses (FR-010, FR-011) rather than trusted indefinitely: the typed number is a starting point that the provider is allowed to overrule.
- The social module's provider contract stays as it is; this feature is the pool behind it, not a rewrite of the adapters.
- Free-tier limits change. The numbers are data, not constants.
