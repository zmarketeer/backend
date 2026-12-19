# Feature Specification: Website CMS content service

**Feature Branch**: `002-website-cms`

**Created**: 2026-12-19

**Status**: Draft

**Input**: User description: "Connect the website to the backend API so the admin console controls the site's content - menus, pages, home page sections, contact info - without a code deploy, while the website keeps rendering when the API is down."

## Why this exists

Every word on the public site today is a compile-time TypeScript constant in `website/content/*.ts`, and navigation labels and contact details are written inline in `website/components/Navbar.tsx` and `Footer.tsx`. Changing a headline, a FAQ item, a menu label or the contact email means a code change, a review and a redeploy of the website.

The platform already has an admin console and an API. This feature makes the API the store for published website content and gives the admin console a validated write surface. The website reads published content from a public endpoint and falls back to its checked-in copy whenever the API is unconfigured, unreachable or returns something invalid.

The six pages are fixed (`home`, `how-it-works`, `influencers`, `contact`, `privacy-policy`, `terms`) and match the website's `RouteKey`. Creating new routes from the console is out of scope; the routing and locale model in `website/lib/i18n.ts` does not change.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - The public site reads published page copy (Priority: P1)

A website build or revalidation asks the API for a page by key and locale and receives the last published version of that page: SEO title, SEO description and the page's typed content document. It never receives a draft.

**Why this priority**: This is the read contract the website depends on. Without it nothing else in the feature has a consumer.

**Independent Test**: Seed a published row for one page and locale, request the public endpoint, assert the exact payload. Save a draft change and request again; assert the published payload is unchanged.

**Acceptance Scenarios**:

1. **Given** a page has published content for `ar`, **When** `GET /v1/public/content/pages/{pageKey}?locale=ar` is called, **Then** the response is `{ pageKey, locale, metaTitle, metaDescription, content, publishedAt }` with no draft or internal fields.
2. **Given** a draft edit exists that has not been published, **When** the public endpoint is called, **Then** the published version is still returned.
3. **Given** a page/locale has never been published, **When** the public endpoint is called, **Then** it answers 404.
4. **Given** an unknown page key or a locale other than `ar`/`en`, **When** the public endpoint is called, **Then** it answers 400 with a typed error.

---

### User Story 2 - An admin edits a draft, previews what is saved, and publishes it (Priority: P1)

A platform admin opens a page/locale, saves a draft with new copy, sees that the draft differs from what is published, and publishes the draft. The published copy becomes what the public endpoint serves. The admin can also discard a draft and return to the published version.

**Why this priority**: Editing and publishing is the core admin capability; without it the store never changes from the seed.

**Independent Test**: Call the admin draft endpoint with a valid document, assert the public endpoint still serves the old copy, call publish, assert the public endpoint serves the new copy, and assert an audit row was written.

**Acceptance Scenarios**:

1. **Given** a published page, **When** a valid draft is saved, **Then** the draft is stored, `hasUnpublishedChanges` is true, and the public endpoint still serves the published version.
2. **Given** a stored draft, **When** publish is called, **Then** published becomes a copy of the draft, `publishedAt`/`publishedBy` are set, the public endpoint serves it, and an audit row `cms.page.published` is recorded in the same transaction.
3. **Given** a stored draft that differs from published, **When** discard-draft is called, **Then** the draft is replaced by the published document and `hasUnpublishedChanges` is false.
4. **Given** a draft whose document does not satisfy that page's schema, **When** save-draft is called, **Then** the write is rejected with 400 naming the invalid field; nothing is stored.

---

### User Story 3 - Site chrome is edited without touching a page body (Priority: P2)

A platform admin edits the header and footer menus (labels in both languages, target, order, enabled), the footer tagline, copyright, contact email and address, and the contact channels shown on the site. The public site endpoint returns all chrome for a locale.

**Why this priority**: Navigation and contact information are the most frequent content changes and do not need the draft/publish ceremony of long page copy.

**Independent Test**: PUT a navigation list, a channel list and site settings through the admin endpoints, call `GET /v1/public/content/site?locale=...`, and assert the returned chrome reflects each change.

**Acceptance Scenarios**:

1. **Given** the chrome endpoints, **When** a menu item is saved with both `routeKey` and `href` or with neither, **Then** the write is rejected with 400.
2. **Given** a menu item referencing a `routeKey` outside the six page keys, **When** saved, **Then** the write is rejected with 400.
3. **Given** navigation, contact channels and site settings are saved, **When** the public site endpoint is called for a locale, **Then** labels/values for that locale are returned alongside only enabled items in `sortOrder`.
4. **Given** a saved change, **When** it succeeds, **Then** an audit row is recorded (`cms.navigation.updated`, `cms.contact.updated`, `cms.site.updated`).

---

### User Story 4 - The current website content is the seed (Priority: P2)

On first deploy the CMS holds the exact copy the site renders today, both locales, already published, plus the current menus, contact channels and site settings. Enabling the CMS changes no visible text on the site.

**Why this priority**: A first deploy that changes the live site is not acceptable; the seed also proves every default satisfies the validators.

**Independent Test**: Apply migrations and the seed to an empty database, then assert each of the six pages × two locales exists, is published, and parses against its page schema; assert the seeded chrome matches the current site strings.

**Acceptance Scenarios**:

1. **Given** a fresh database, **When** migrations and seed run, **Then** 12 published page rows, the three menus, the contact channels and the site settings row exist.
2. **Given** the seed runs twice, **When** rows already exist, **Then** it changes nothing (idempotent).
3. **Given** any seeded page document in either locale, **When** parsed by that page's zod schema, **Then** it validates.

---

### User Story 5 - Every publish and chrome change is traceable (Priority: P3)

A platform admin reviewing the audit trail can see who published which page/locale and when, and who changed navigation, contact channels or site settings.

**Why this priority**: The console is platform-admin-only and content is public-facing; tracing changes is routine hygiene, but not required for the feature to work.

**Independent Test**: Perform one publish and one chrome update, query the audit trail rows, assert subject kind, subject id, actor and action.

**Acceptance Scenarios**:

1. **Given** a publish by admin A, **When** the audit trail is read, **Then** there is a `PLATFORM` row with action `cms.page.published`, subject kind `cms_page` and admin A as actor.
2. **Given** a rejected publish, **When** the audit trail is read, **Then** no success row was written.

### Edge Cases

- Public read for a page/locale that was never seeded or published returns 404; the website falls back to static copy.
- A draft saved for locale `ar` must not change `en`; each `(pageKey, locale)` pair is independent.
- Deleting `sec-6` from the privacy policy breaks the footer anchor and the website's `#sec-6` link; the privacy schema requires that section id.
- Publishing when draft equals published is a no-op success (updates `publishedAt`? No: returns current summary without rewriting the audit copy; see plan).
- A locale value other than `ar`/`en` (including `ar-SA`) is rejected as 400, not narrowed silently.
- A menu with zero enabled items is allowed by validation but the website's fallback rules decide rendering; the admin form warns.
- Non-`PLATFORM_ADMIN` callers hit the admin routes and are refused; the process must still boot with the new admin controller (`AdminRouteAssertion`).

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The backend MUST store website page content per `(pageKey, locale)` with separate `draft` and `published` documents, each shaped `{ metaTitle, metaDescription, content }`.
- **FR-002**: The backend MUST expose admin-only endpoints under `/v1/admin/cms` for listing pages, reading one page/locale, saving a draft, publishing a draft, discarding a draft, and reading/writing navigation, contact channels and site settings.
- **FR-003**: All admin CMS endpoints MUST require the `PLATFORM_ADMIN` role and MUST be documented in `openapi.json` via `@ZodApi`.
- **FR-004**: Every write MUST validate against the zod schema for its page key or list shape; invalid input MUST be rejected with 400, never stored.
- **FR-005**: Publish MUST copy the validated draft into `published`, set `publishedAt`/`publishedBy`, and record an audit row in the same transaction.
- **FR-006**: The backend MUST expose public endpoints under `/v1/public/content` for one published page/locale and for site chrome by locale; only published content may be served.
- **FR-007**: The public page endpoint MUST return 404 for a page/locale with no published row and 400 for an unknown page key or locale.
- **FR-008**: Menu items MUST have exactly one of `routeKey` (one of the six fixed keys) or `href` (`#…`, `/…` or `https://…`), non-empty labels in both locales, a sort order and an enabled flag.
- **FR-009**: Site settings MUST hold tagline, contact email, address and copyright in both locales; contact channels MUST hold bilingual label, value and badge plus badge variant, order and enabled flag.
- **FR-010**: The backend MUST ship defaults extracted from the current website copy and chrome, and MUST provide an idempotent seed that inserts them published on a fresh database.
- **FR-011**: Every default document MUST validate against its schema in tests, in both locales.
- **FR-012**: The backend MUST emit cache headers on public responses (`Cache-Control: public, max-age=0, s-maxage=60, stale-while-revalidate=300`).
- **FR-013**: The migration MUST follow the repo migration-safety rule (guarded / `CREATE TABLE IF NOT EXISTS`, statements separated by `--> statement-breakpoint`, journal entry present).
- **FR-014**: The public site endpoint MUST return only enabled menu items and channels, ordered by `sortOrder`, with the requested locale's labels/values.

### Key Entities *(include if feature involves data)*

- **CmsPage**: one row per `(pageKey, locale)`; `draft` and `published` JSON documents of `{ metaTitle, metaDescription, content }`; draft/publish timestamps and actor user ids.
- **CmsMenuItem**: belongs to one menu (`HEADER`, `FOOTER_PLATFORM`, `FOOTER_LEGAL`); bilingual label; target (`routeKey` or `href`); order; enabled.
- **CmsContactChannel**: bilingual label, value and badge; `badgeVariant`; optional `href`; order; enabled.
- **CmsSiteSettings**: singleton row; bilingual tagline, address, copyright; contact email.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A platform admin can change any page, menu item, contact channel or site setting and see it served by the public endpoint after a publish (pages) or save (chrome), with no code change.
- **SC-002**: A draft edit is never visible on either public endpoint before publish, proven by tests.
- **SC-003**: Seeding a fresh database reproduces the current website copy for all six pages in both locales, and every seeded document validates.
- **SC-004**: All admin CMS routes enforce `PLATFORM_ADMIN`, the app boots with the new controller, and `openapi.json` contains the new admin and public paths with schemas.
- **SC-005**: Public page response is a single query result (no N+1) and can be cached by a CDN for 60 seconds.

## Assumptions

- Page keys are fixed to the six `RouteKey` values; adding a seventh page remains a website spec-kit change, not a CMS action.
- The website owns rendering and fallback; the backend does not need to know a page is unavailable.
- Navigation, contact channels and site settings save immediately (no draft/publish), matching the existing platform settings screens.
- Notifications/webhooks from admin to website are out of scope; the website's revalidation window is the propagation mechanism.
- Media uploads, rich-text editing, revisions history and scheduling are out of scope.
