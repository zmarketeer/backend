# Tasks: Unspent campaign budget as wallet credit

Ordered. Each is small enough to review on its own, and the whole thing is one PR because the request and the
return are one story.

1. **Migration `0092_brand_closure_requests`** - the table above, guarded with `to_regclass`, journal entry
   appended, `whatsapp_messages`-style comment explaining why the balance is stored rather than derived.
2. **Drizzle schema** - `brandClosureRequests` in `core.ts` beside `brands`, with the partial unique index and a
   status enum (`brandClosureStatus`: `PENDING`, `REVIEWED`, `RETURNED`, `WITHDRAWN`).
3. **`BrandClosureService`** - `request(brandId, userId, reason)`: reads `figures()` and stores the balance
   snapshot; `review(...)`; `returnBalance(...)`: the `REFUND` write plus the status move, in one transaction,
   with the overdraw guard.
4. **Routes** - `POST /v1/admin/brands/:id/closure-requests` (admin), `GET` the open request with its balance,
   `POST .../return` (admin, with amount, currency, method, reference). `ZodApi` on each, so `openapi.json`
   regenerates.
5. **Tests** - `test/brand-closure-return.spec.ts`, the five cases in the plan, mutation-proved.
6. **`openapi.json`** - regenerate (`node dist/openapi/export.js` with `WHATSAPP_CREDENTIAL_KEY` set).

Not in this PR: any screen, any automatic rule, any change to the release path.
