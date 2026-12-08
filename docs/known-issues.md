# Known issues

Behaviour found while reading the code, not explained away, not fixed. Each
entry says what is wrong, what would trip it, and what would settle it.

## Check-in compares UTC days, so it only matches the branch's own day for now

**What:** `checkIn` (`src/modules/campaigns/campaigns.service.ts`) accepts a
visit only when the invitation's `visitAt`, sliced to its UTC date, equals the
server's UTC date. The branch's own day is never consulted, unlike lateness,
which reads the day in the branch's country through `endOfDayInZone`.

**Why it holds today:** Egypt is UTC+2/+3 and Saudi Arabia is UTC+3, and both
open and close well inside the local day, so a visit slot inside opening hours
has the same UTC date as the local date. Check-in works for every branch in the
two enabled countries.

**What would trip it:** a branch whose visit window reaches past local midnight
in a country ahead of UTC (a 00:30 visit in Cairo is 21:30Z the day before, so
staff checking in just after midnight would be refused "The visit is not booked
for today"), or any country behind UTC (a 20:00 visit at -05:00 is 01:00Z the
next day, so staff checking in on the evening of the visit would be refused for
the same reason). Both are one-line failures that look like a wrong QR code.

**What would settle it:** comparing the visit's date in the branch's timezone to
today in the branch's timezone, the way lateness already does, and a test that
books a visit at 00:30 local and checks in at 00:35 local.

## Three tests fail on main, and none of them is about the visit windows

**What:** a full `npx vitest run` on main reports three failing cases:

- `test/openapi.spec.ts` > "is what the routes say it is"
- `test/openapi.spec.ts` > "declares the query string of every operation that reads one"
- `test/team.spec.ts` > "invites a manager, accepts the invite, and lists the new member"

**What they assert:** the two openapi cases compare the generated OpenAPI
document against a hand-kept expectation in the same file (which paths exist,
and which query parameters each read operation declares). The team case expects
`POST /v1/auth/invites/:token/accept` to answer 201; the route answers 200, so
the invite is accepted and the test still fails on the status code.

**Why it is not a regression:** all three fail identically at `11e3a4c` with the
visit-window change stashed, so they were already failing on main before it.

**What would settle it:** decide per case which side is right - regenerate the
openapi expectation from the routes, or add the routes and query parameters the
expectation names - and either return 201 from invite accept or change that test
to 200. A suite that is red for reasons nobody wrote down is a suite where the
next real failure goes unnoticed.
