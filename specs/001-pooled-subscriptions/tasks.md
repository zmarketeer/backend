# Tasks: Pooled scraping subscriptions

**Branch**: `001-pooled-subscriptions` | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

Ordered so that each step is provable on its own. A step is done when its test is in the suite, not
when the file exists.

## Phase 1 - the reservation, because everything else assumes it

- [x] **T001** `provider-headers.ts`: read `x-ratelimit-*` off a response into `{ limit, remaining, resetAt, retryAfterSeconds }`, converting the provider's relative reset into an instant at the moment of the response. Tested against the numbers a live call actually returned (`20 / 18 / 2676772`).
- [ ] **T002** `ScrapingKeyPool.takeSlot` is the reservation: one statement, both windows or neither. Already in place; the new work is the proof, not the mechanism.
- [x] **T003** **The two-worker proof, before any happy call.** One subscription with one request left, two reservations at the same instant: exactly one succeeds, the other is refused rather than both spending the last unit. Then the same with two subscriptions: the second reservation lands on the *other* subscription, and the total across both never exceeds the two ceilings. This is the property the whole feature exists for.
- [x] **T004** `ScrapingKeyPool.release`: give a reserved unit back, both windows, floored at zero, rows only.

## Phase 2 - settling a reserved call

- [x] **T005** **Release is its own step, not an afterthought.** `settle(keyId, outcome)` with five outcomes:
  - `consumed` - keep the reservation, reconcile from the provider's headers, mark the account good;
  - `unspent` - **release**, then count the failure: a 5xx before any body, a refused connection, a timeout before the response. The provider cannot have counted a request it never answered;
  - `unknown` - keep the reservation: a connection that dropped after the request was sent. This is the case the reservation exists for, and the one unit of quota is the price of not knowing;
  - `rate_limited` - keep it, rest the account for `Retry-After` or a minute;
  - `refused` - keep it, rest the account an hour.
- [x] **T006** Test each of the five outcomes against the counters: `unspent` leaves the account exactly where it started, `unknown` leaves it one higher, `consumed` follows the headers even when they disagree with the count.
- [x] **T007** `ScrapingKeyPool.reconcile`: the provider's spent count (`limit - remaining`) overwrites the stored one, records `storedUsed` and `observedUsed` so a correction is visible, and does nothing on half a report.

## Phase 3 - the cache, keyed by capability

- [x] **T008** `social_facts` table: `(platform, handle, capability)` unique, `payload` jsonb, `learned_at`, `expires_at`. Migration guarded with `to_regclass`, statements split by `--> statement-breakpoint`, journal entry added.
- [x] **T009** `SocialFactsService.get(platform, handle, capability)`: fresh row answers with no call and no quota; stale or absent row goes to the provider.
- [x] **T010** Test that a second read of the same fact makes no call, and that a stale one does - the difference between the cache and a rate limiter.

## Phase 4 - the provider boundary

- [x] **T011** `CapabilityProvider` interface (`fetchProfile` / `fetchPosts` / `fetchEngagement` / `capabilities()`) beside its consumer in `capabilities.ts`.
- [x] **T012** `RapidApiProvider`: one adapter, any host, resolving a subscription through the pool. One fall-through on a refusal, never a loop.
- [x] **T013** A test provider registered alongside it, proving the collector is written against the interface: adding a provider changes no caller.

## Phase 4b - what the rows must be allowed to say

- [x] **T013a** Arbitrary limits: a subscription's ceiling is whatever its row says. Twenty beside a thousand in one pool, proven by a test that spends past the small one and lets the large one carry it.
- [x] **T013b** Capability coverage per subscription: `scraping_accounts.capabilities` (migration 0090, `NULL` = undeclared), a filter in selection rather than a rule in the caller, and a refusal that names the capability when nothing can fill it. The provider hands the capability to the pool, so an engagement request never lands on a search-only host.

## Phase 5 - wiring, only after the owner's call

- [x] **T014** The full capability path, on his answer of 18:29: search to discover, profile for the numbers, engagement where a subscription can fill it. A capability that cannot be filled is recorded and the run keeps the facts it did get.
- [x] **T015** `SocialModule` was already imported by `AppModule`; what was missing was the capability path inside it, now registered (facts, provider, collector).

## Not in this feature

The plan tier (capacity, not shape), the nightly backup task, and anything touching Ahmed's own
influencer account.
