# Feature Specification: A categories table, in both languages

**Feature Branch**: `004-categories-table`

**Created**: 2026-12-19

**Status**: Draft - three questions are with Ahmed; each design choice below says which one it assumes

**Input**: Ahmed asked on 2026-12-17 for a categories table with Arabic and English titles, wired to the rest of
the data. Today the categories are a TypeScript constant: ten codes with an Arabic label, no English, no row in
the database, and no way to add one without a deploy.

## What exists today

`src/common/taxonomy.ts` holds `CATEGORY_TAXONOMY`: ten entries of `{ code, labelAr }` - FASHION/أزياء,
BEAUTY/جمال, FOOD/طعام, TRAVEL/سفر, TECH/تقنية, FITNESS/لياقة, PARENTING/أمومة وأبوة, AUTOMOTIVE/سيارات,
HOME/منزل, ENTERTAINMENT/ترفيه. The code is what is stored: `influencers.categories` is a `jsonb` array of those
codes, campaigns name them, and the settings endpoint serves the list as codes (`settings.service.ts:186`). The
label exists only in Arabic and only in code.

There is no English title anywhere, and adding a category means editing a constant and deploying.

## What this spec builds

One table, `categories`, with:

| column | why |
| --- | --- |
| `code` | the stored value, unchanged - every existing row keeps working without a backfill |
| `title_ar` | the Arabic title, today's label |
| `title_en` | the English title, which does not exist today |
| `parent_code` | null for a top-level category, the parent's code otherwise |
| `sort_order` | so the order a person sees is data, not the order of an array in a file |
| `is_active` | a category can be retired without deleting the rows that point at it |
| `created_at`, `updated_at` | |

Seeded from today's constant, both languages, so the table starts as exactly what the platform already means.

The read path keeps serving codes: the settings taxonomy, the influencer card and the filters all speak codes,
and none of them changes shape. What changes is where the code's titles come from - the table, not the constant -
so a title can be corrected without a deploy.

## The three questions, and what each choice assumes

Each design choice in this spec assumes an answer. When he answers, the answer should change one thing rather
than the shape.

1. **Whose wording: his, or the drafted English?** The English titles in the seed are drafted by us (Fashion,
   Beauty, Food, Travel, Technology, Fitness, Parenting, Automotive, Home, Entertainment). **Assumes: our draft
   stands until he replaces a title, and the table is the place he replaces it** - which is the point of moving
   the labels out of code.
2. **Two levels, or more?** `parent_code` is a self-reference, so the table supports any depth. **Assumes: two
   levels are enough to start** - a category and its subcategories - and the seed ships no subcategory, because
   inventing a taxonomy he did not ask for is worse than an empty second level. If he wants three, nothing about
   the table changes; the screens and the filters do.
3. **Does `influencers.categories` become a join table?** It stays a `jsonb` array of codes in this spec.
   **Assumes: no** - the join table is the right shape the day a category needs its own data on the
   relationship (a primary category, a strength, a verified-by), and until then it is a second copy of the same
   fact with a foreign key to maintain. If he says yes, the change is a migration and a read path, and the codes
   in the array are the data that fills it.

## Requirements

**R1.** A category has a code, an Arabic title and an English title, and no title is ever empty: a category with
no English title is a screen with a blank cell, so the column is not nullable.

**R2.** The stored value stays the code. No existing row is rewritten, and every payload that carries a code
today carries the same code after this change.

**R3.** The taxonomy read (`GET /v1/public/taxonomy`, the settings list, the influencer card) serves both titles,
so an English screen and an Arabic screen read the same rows.

**R4.** Retiring a category is `is_active = false`: it stops being offered for new selections, and the rows that
already carry its code keep reading it. Nothing deletes a category that has been used.

**R5.** The order a person sees is `sort_order`, not insertion order and not the alphabet.

**R6.** Seeding is idempotent: running it twice leaves ten rows, not twenty, and a title he has corrected is not
overwritten by the seed.

**R7.** A code that is not in the table is refused where a category is chosen, with a message naming the code -
the constant used to make that impossible, and a table has to do it explicitly.

## Out of scope

- The screen that manages categories. This is the table, the seed and the read path; a console screen is a
  separate change and waits for the redesign like the others.
- Any change to `influencers.categories`'s shape (question 3).
- Merging two categories, or remapping historical rows.
