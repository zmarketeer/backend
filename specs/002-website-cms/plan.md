# Implementation Plan: Website CMS content service

**Branch**: `002-website-cms` | **Date**: 2026-12-19 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/002-website-cms/spec.md`

## Summary

Add a `cms` module to the backend: four tables (`cms_pages`, `cms_menu_items`, `cms_contact_channels`, `cms_site_settings`), one admin controller under `/v1/admin/cms` (PLATFORM_ADMIN, `@ZodApi`), one public controller under `/v1/public/content` (`@Public()`, `@ZodApi`), zod schemas mirroring the website's page copy interfaces, a defaults module extracted from the current website content, and an idempotent seed. Page bodies use draft/published JSON documents validated per page key; navigation, contact channels and site settings save immediately.

The public surface serves published content only, with 60-second shared caching headers. The website consumes it with a fallback to its checked-in copy, so a backend outage or 404 degrades to today's site.

## Technical Context

**Language/Version**: TypeScript 5.x, Node 22, ESM, NestJS, Drizzle ORM, Postgres (PGlite in tests)

**Primary Dependencies**: existing only - `@nestjs/common`, `@nestjs/swagger`, `drizzle-orm`, `zod`, existing `ZodPipe`, `ZodApi`, `RolesGuard`, `recordAudit`, `AdminRouteAssertion`. No new dependency.

**Storage**: Postgres. Four new tables in a new `src/db/schema/cms.ts` exported from `src/db/schema/index.ts`; one generated migration (`0091_website_cms.sql`).

**Testing**: `pnpm test` (vitest + PGlite). Tests mount the real controller/service against a migrated PGlite database, following `test/admin-countries-tax.spec.ts` and `test/admin-route-assertion.spec.ts`.

**Target Platform**: existing api entrypoint (`src/main.api.ts`, `AppModule.forRoot`).

**Project Constraints**:
- Migrations guarded / `CREATE TABLE IF NOT EXISTS`, statements split by `--> statement-breakpoint`, one journal entry (`test/migration-safety.spec.ts`).
- `AdminRouteAssertion` refuses to boot unless every `/v1/admin` controller declares class-level `@Roles('PLATFORM_ADMIN')`.
- `@ZodApi` on every handler so `pnpm openapi` documents request/query/response shapes; response schemas are explicit whitelists, never table types.
- No `this.db` queries inside `db.transaction` (use the transaction handle `tx`).
- Backend code, comments and errors are English; admin maps errors to Arabic.

**Scale/Scope**: 12 page rows (6 keys × 2 locales), ~3 menus with < 20 items each, < 10 contact channels, one settings row. Low write volume; read volume equals website traffic behind a 60s CDN cache.

## Constitution Check

No populated constitution file exists (`.specify/memory/constitution.md` is the template). The repo rules from `AGENTS.md` / the 001 precedent are the gate:

- migrations are guarded and idempotent with a journal entry - planned via `CREATE TABLE IF NOT EXISTS` + breakpoints;
- refusals are typed `BadRequestException` / `NotFoundException` with a stable error code, never bare throws;
- no secrets stored in CMS rows (contact email is public content, not a credential);
- tests choose their rows and leave fixtures unmutated;
- OpenAPI is regenerated and committed in the same change as the endpoints;
- audit rows are written for every state change (publish and chrome updates).

## Project Structure

### Documentation (this feature)

```text
specs/002-website-cms/
├── spec.md          # what the CMS service must do
├── plan.md          # this file
└── tasks.md         # ordered build
```

### Source Code (repository root)

```text
src/
├── db/
│   ├── schema/
│   │   ├── cms.ts                     # NEW: cmsPages, cmsMenuItems, cmsContactChannels, cmsSiteSettings
│   │   ├── enums.ts                   # EDIT: cmsMenuKey, cmsBadgeVariant pgEnums
│   │   └── index.ts                   # EDIT: export * from './cms.js'
│   └── seed.ts (or existing seed entry) # EDIT: idempotent CMS defaults seed
├── modules/
│   ├── cms/                           # NEW module
│   │   ├── cms.module.ts
│   │   ├── cms.schemas.ts             # page key/locale + per-page zod schemas + list/settings schemas
│   │   ├── cms-defaults.ts            # current website copy/chrome as typed defaults
│   │   ├── cms.service.ts             # read/write/publish/discard/chrome + audit
│   │   ├── cms-admin.controller.ts    # /v1/admin/cms, PLATFORM_ADMIN, @ZodApi
│   │   └── cms-public.controller.ts   # /v1/public/content, @Public(), @ZodApi
│   └── platform/platform-admin.module.ts # EDIT: register CmsAdminController/Service (or AppModule imports CmsModule)
└── app.module.ts                      # EDIT: import CmsModule

drizzle/
├── 0091_website_cms.sql               # NEW generated migration
└── meta/_journal.json                 # NEW journal entry (via pnpm db:generate)

test/
├── cms-read-write.spec.ts             # NEW draft/publish/discard/public read
├── cms-navigation-contact.spec.ts     # NEW navigation/contact/site validation + public site
├── cms-defaults.spec.ts               # NEW every default validates in both locales + idempotent seed
└── cms-role-gate.spec.ts              # NEW non-admin refused
```

**Structure Decision**: A dedicated `src/modules/cms/` module mirrors `src/modules/countries/` (controller + service) and `src/modules/platform/` (admin controller with role guard). Keeping the schemas and defaults beside the module makes the validation contract and seed data one unit; the admin/public controllers are separate files so the two audiences never share decorators.

## Design

### Data model

Enums (`src/db/schema/enums.ts`):
- `cmsMenuKey`: `'HEADER' | 'FOOTER_PLATFORM' | 'FOOTER_LEGAL'` (db name `cms_menu_key`)
- `cmsBadgeVariant`: `'PRIMARY' | 'TINTED' | 'MONO'` (db name `cms_badge_variant`)

Tables (`src/db/schema/cms.ts`):

- `cms_pages`
  - `id uuid pk default gen_random_uuid()`
  - `page_key text not null` — one of the six keys (validated in app; no pg enum so adding a page stays an app-schema change)
  - `locale text not null` — `'ar' | 'en'`
  - `draft jsonb not null` — `{ metaTitle: string, metaDescription: string, content: unknown }`
  - `published jsonb` — same shape or null
  - `draft_updated_at timestamptz not null default now()`, `draft_updated_by uuid references users(id)`
  - `published_at timestamptz`, `published_by uuid references users(id)`
  - `created_at`, `updated_at`
  - unique index on `(page_key, locale)`
- `cms_menu_items`
  - `id`, `menu cms_menu_key not null`, `label_ar text not null`, `label_en text not null`
  - `route_key text` (nullable), `href text` (nullable) — check constraint `(route_key IS NULL) <> (href IS NULL)`; route key whitelist enforced in zod (and rechecked in service)
  - `sort_order integer not null`, `enabled boolean not null default true`
  - index on `(menu, sort_order)`
- `cms_contact_channels`
  - `id`, `label_ar`, `label_en`, `value_ar`, `value_en`, `href text` (nullable)
  - `badge_ar`, `badge_en`, `badge_variant cms_badge_variant not null`
  - `sort_order integer not null`, `enabled boolean not null default true`
- `cms_site_settings`
  - `id smallint pk default 1` with check `id = 1`
  - `tagline_ar`, `tagline_en`, `contact_email text not null`, `address_ar`, `address_en`, `copyright_ar`, `copyright_en`
  - `updated_at`, `updated_by uuid references users(id)`

Migration: `pnpm db:generate` creates `0091_website_cms.sql`; verify it uses `CREATE TABLE IF NOT EXISTS` and breakpoints. If Drizzle emits unguarded statements, hand-edit as the guarded pattern requires while keeping the snapshot/journal consistent.

### Validation schemas (`src/modules/cms/cms.schemas.ts`)

- `localeSchema = z.enum(['ar', 'en'])`
- `pageKeySchema = z.enum(['home', 'how-it-works', 'influencers', 'contact', 'privacy-policy', 'terms'])`
- One schema per page key mirroring the website TS interface exactly:
  - `homeSchema` ↔ `LandingPageCopy` (`website/content/landing.ts`)
  - `howItWorksSchema` ↔ `HowItWorksPageCopy`
  - `influencersSchema` ↔ `CreatorsPageCopy`
  - `contactSchema` ↔ `ContactPageCopy` **without `channels`** — channels live only in `cms_contact_channels` (edited at `/content/contact`), so page JSON never duplicates them
  - `privacyPolicySchema` / `termsSchema` ↔ `LegalDocumentCopy`, with unique section `id` and `sec-6` required in privacy (footer anchor)
- `PAGE_SCHEMAS: Record<PageKey, z.ZodType>` and `pageDraftSchemaFor(pageKey)` wrapping `{ metaTitle (1..200), metaDescription (1..500), content }`.
- `menuItemSchema` (labels trimmed non-empty; exactly one of `routeKey`/`href`; href regex `^(#|/|https://)`; sortOrder int ≥ 0; enabled bool), `navigationSchema` with three arrays capped (e.g. 20 each) and unique ordering normalized by service.
- `contactChannelSchema`, `contactChannelsSchema` (max 12), `siteSettingsSchema` (email format, required bilingual fields non-empty). `contactChannelSchema` validates non-null `href` to allow only `https://`, `mailto:`, or `tel:`; `javascript:` and any other scheme are rejected.

### Service (`cms.service.ts`)

- `listPages()` returns the 12 expected summaries (6 page keys × 2 locales; missing rows reported as absent so admin shows "not seeded" rather than hiding them). `hasUnpublishedChanges` uses `isDeepStrictEqual(draft, published)` from Node's built-in `node:util`, returning `true` when `published === null`. Do **not** compare with `JSON.stringify(draft) !== JSON.stringify(published)` because PostgreSQL `JSONB` reorders object keys internally, producing false positives after publish.
- `getPage(pageKey, locale)` returns draft + published + flags; 404 if neither exists.
- `saveDraft(pageKey, locale, body, actorId)`: validate with the page schema; upsert row (insert with draft and `published = null` if absent); update `draftUpdatedAt/By`.
- `publish(pageKey, locale, actorId)`: inside `db.transaction`: read row, 404 if missing, validate draft again with page schema, if published equals draft return summary without a new audit row (no-op), else set `published = draft`, `publishedAt = now`, `publishedBy = actorId`, write `recordAudit(tx, { scope: 'PLATFORM', action: 'cms.page.published', subjectKind: 'cms_page', subjectId: row.id, actorUserId: actorId, metadata: { pageKey, locale } })`.
- `discardDraft(pageKey, locale)`: if published is null → 409/400 cannot discard with nothing published (or delete draft row); simplest rule: require published exists, set `draft = published`; refuses with 400 when there is no published version. Record audit? Discard is local draft cleanup; audit optional - include `cms.page.draft_discarded` for traceability.
- Chrome: `getNavigation()` returns enabled-only for public, full rows for admin; `replaceNavigation(nav, actorId)` validates, deletes and inserts the three lists in a transaction, audit `cms.navigation.updated`. Same shape for contact channels and site settings (`cms.contact.updated`, `cms.site.updated`).
- Public `getPublishedPage(pageKey, locale)`: 400 unknown key/locale; select published; 404 if null; return explicit projection. Public `getSite(locale)`: returns settings (fallback to defaults if row missing? No - row is seeded; if missing return the defaults from `cms-defaults.ts` so the website receives a valid payload even on an unseeded DB; state this explicitly), enabled menu items grouped by menu with locale-picked label, enabled channels with locale-picked strings.

### Routes

Admin — `cms-admin.controller.ts`:
`@ApiTags('admin')`, `@ApiBearerAuth()`, `@UseGuards(RolesGuard)`, `@Roles('PLATFORM_ADMIN')`, `@Controller('v1/admin/cms')`.

| Method | Path | Input | Response |
|---|---|---|---|
| GET | `pages` | — | summaries array |
| GET | `pages/:pageKey/:locale` | params zod-validated | page detail (draft, published, flags) |
| PUT | `pages/:pageKey/:locale/draft` | `pageDraftSchemaFor(pageKey)` | saved summary |
| POST | `pages/:pageKey/:locale/publish` | — | published summary |
| POST | `pages/:pageKey/:locale/discard-draft` | — | summary |
| GET | `navigation` | — | all menu items grouped |
| PUT | `navigation` | `navigationSchema` | grouped items |
| GET | `contact` | — | channels + site |
| PUT | `contact` | `contactChannelsSchema` wrapper | channels |
| GET | `site` | — | site settings |
| PUT | `site` | `siteSettingsSchema` | site settings |

Param parsing: validate `pageKey`/`locale` through a small zod pipe (or in controller/service) returning 400 on mismatch. Actor id comes from the authenticated request user (same extraction as existing admin controllers).

Public — `cms-public.controller.ts`:
`@ApiTags('public')`, `@Controller('v1/public/content')`.

| Method | Path | Query | Response |
|---|---|---|---|
| GET | `site` | `locale` required `ar\|en` | `{ locale, site, navigation: { header, footerPlatform, footerLegal }, contactChannels }` |
| GET | `pages/:pageKey` | `locale` required `ar\|en` | `{ pageKey, locale, metaTitle, metaDescription, content, publishedAt }` |

Both `@Public()` and `@ZodApi` with explicit response schemas. Set `Cache-Control: public, max-age=0, s-maxage=60, stale-while-revalidate=300` on public responses (via `@Res({ passthrough: true })` or an interceptor).

### Defaults and seed

- `cms-defaults.ts` holds the current website content for both locales per page key, default navigation (parsed from current Navbar/Footer labels), channels and site settings. Extraction must be faithful; a diff of rendered copy is the verification.
- `test/cms-defaults.spec.ts` parses every default through `pageDraftSchemaFor` and the chrome schemas, in both locales.
- Seed function (called from the existing seed path and/or a guarded SQL seed) inserts each `(pageKey, locale)` with `draft = published = default`, `publishedAt = now()` only when the table has no row for that key/locale; inserts menu items/channels/settings only when their tables are empty. Second run inserts nothing.

### OpenAPI and contract

- `pnpm openapi` regenerates `openapi.json`; verify all admin and public paths are present with schemas.
- Admin consumes these endpoints after `pnpm sync:api`; the shared cross-repo contract is documented in `docs/website-cms-plan.md` (monorepo root).

## Complexity Tracking

No constitution violations. The one notable choice is JSONB documents for page bodies rather than normalized tables: the website copy interfaces contain deeply nested arrays and ~100 fields per page, and the admin forms already mirror those interfaces; normalizing would create dozens of tables that only mirror TS types and require a migration per copy field. Validation is enforced at the boundary with per-page zod schemas.

## Verification

- `pnpm test` (all new `test/cms-*.spec.ts` + existing `admin-route-assertion.spec.ts` and `migration-safety.spec.ts`).
- `pnpm typecheck`, `pnpm lint`, `pnpm build`.
- `pnpm db:generate` migrates cleanly on PGlite; `pnpm openapi` updates `openapi.json`.
