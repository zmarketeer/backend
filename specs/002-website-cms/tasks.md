# Tasks: Website CMS content service

**Branch**: `002-website-cms` | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

Ordered so each step is provable on its own. A step is done when its test is in the suite, not when the file exists.

## Phase 1 - schema and validation contract

- [ ] **T001** Add `cmsMenuKey` and `cmsBadgeVariant` enums to `src/db/schema/enums.ts`.
- [ ] **T002** Add `src/db/schema/cms.ts` with `cmsPages`, `cmsMenuItems`, `cmsContactChannels`, `cmsSiteSettings` (unique `(page_key, locale)`, XOR target check, singleton check), export from `schema/index.ts`.
- [ ] **T003** Generate migration with `pnpm db:generate` (`0091_website_cms.sql`); confirm `CREATE TABLE IF NOT EXISTS`, breakpoints and journal entry; `migration-safety.spec.ts` green.
- [ ] **T004** `src/modules/cms/cms.schemas.ts`: `localeSchema`, `pageKeySchema`, the six page schemas mirroring the website interfaces (unique legal section ids; `sec-6` required in privacy), `pageDraftSchemaFor`, menu/navigation/contact/site schemas.

## Phase 2 - defaults and seed

- [ ] **T005** `src/modules/cms/cms-defaults.ts` (contact defaults exclude `channels`; channels come from `cms_contact_channels`): current website copy for all six pages × two locales, default navigation, contact channels and site settings.
- [ ] **T006** `test/cms-defaults.spec.ts`: every default parses in both locales; every navigation item satisfies XOR target rule.
- [ ] **T007** Idempotent seed inserting published page rows and chrome only when absent; `test/cms-seed.spec.ts` proves fresh seed produces 12 published pages and a second run changes nothing.

## Phase 3 - service and admin surface

- [ ] **T008** `CmsService` draft save / read single / list summaries (`hasUnpublishedChanges` via `isDeepStrictEqual` from `node:util`, `true` when `published === null`).
- [ ] **T009** `publish`: transactional copy draft→published, timestamps, actor, `cms.page.published` audit; no-op when unchanged.
- [ ] **T010** `discardDraft`: restore draft from published; 400 when nothing is published.
- [ ] **T011** Chrome service methods: get/replace navigation, channels, site settings; transactional replace; audit rows.
- [ ] **T012** `CmsAdminController` at `/v1/admin/cms` with class-level `@Roles('PLATFORM_ADMIN')`, `RolesGuard`, `@ZodApi` on every handler; wire module into `AppModule`.
- [ ] **T013** `test/cms-read-write.spec.ts`: save draft leaves public unchanged; publish exposes new copy; discard restores; invalid shapes 400; unknown key/locale 400.
- [ ] **T014** `test/cms-role-gate.spec.ts`: non-`PLATFORM_ADMIN` refused; boot assertion passes.

## Phase 4 - public surface

- [ ] **T015** `CmsPublicController` at `/v1/public/content`: `GET site`, `GET pages/:pageKey` with `@Public()`, `@ZodApi`, `locale` required; only published read; 404 unpublished, 400 bad key/locale.
- [ ] **T016** Cache headers on public responses (`s-maxage=60, stale-while-revalidate=300`).
- [ ] **T017** `test/cms-chrome.spec.ts` public site locale projection (labels/values per locale, enabled-only, order); site fallback to defaults when row missing.
- [ ] **T018** Add public/read cases to `test/cms-read-write.spec.ts` covering 404 before publish and explicit projection (no draft fields).

## Phase 5 - contract and gates

- [ ] **T019** Run `pnpm openapi`; commit updated `openapi.json`; assert new paths documented.
- [ ] **T020** Run `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm build`; report results.
