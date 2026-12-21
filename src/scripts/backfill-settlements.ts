/**
 * One-off backfill: the settlement rows for agreements that completed before the accrual shipped.
 *
 * The accrual writes only on the transition, so every agreement that completed earlier has no row and
 * the brand's ledger reads empty on real data. This writes those rows by calling the same
 * `SettlementsService.accrue` the live path calls, so there is one writer for the money and no second
 * copy of the rule.
 *
 * Run inside the api container:
 *   node dist/scripts/backfill-settlements.js --dry-run
 *   node dist/scripts/backfill-settlements.js --write
 *
 * A dry run does the whole thing in one transaction and rolls it back, so the budget ceiling is checked
 * against the rows written before it exactly as the real run checks it. Both modes are idempotent: the
 * candidate list is invitations with no live settlement row, and `accrue` itself is onConflictDoNothing
 * on the partial unique index. A second run writes nothing.
 *
 * A row that cannot be computed cleanly is skipped and its invitation id printed with the reason. It is
 * never written as a zero.
 *
 * A row this writes is a record of one moment. It does not follow the coverage afterwards, so a database that
 * has run this - or a seeded one - can hold settlements at `PAYABLE` whose only coverage for the same
 * invitation is `REJECTED`. That is history from before the rejection rule, not money about to be paid: no
 * payout happens without a person pressing pay, and a rejection from now on flips the row instead of leaving
 * it sitting there. Read it as a past state, not as live money.
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { and, eq, isNull, notExists, sql } from 'drizzle-orm';
import { schema } from '../db/db.js';
import { SettingsService } from '../modules/platform/settings.service.js';
import { SettlementsService } from '../modules/campaigns/settlements.service.js';
import { recordAudit } from '../modules/platform/audit.service.js';

const dryRun = process.argv.includes('--dry-run');
const write = process.argv.includes('--write');

type Skipped = { invitationId: string; reason: string };
type Written = { invitationId: string; settlementId: string; amount: number; currency: string; status: string };

async function main() {
  if (dryRun === write) {
    console.error('Pass exactly one of --dry-run or --write');
    process.exit(2);
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = drizzle(pool, { schema });
  // The backfill also writes the gift fee row for a participant it settles, so it needs the same settings
  // the service reads its rates from.
  const service = new SettlementsService(db, new SettingsService(db));

  const candidates = await db
    .select({ id: schema.invitations.id })
    .from(schema.invitations)
    .where(
      and(
        eq(schema.invitations.status, 'COMPLETED'),
        notExists(
          db
            .select({ one: sql`1` })
            .from(schema.settlements)
            .where(and(eq(schema.settlements.invitationId, schema.invitations.id), isNull(schema.settlements.reversalOfId))),
        ),
      ),
    );

  const written: Written[] = [];
  const skipped: Skipped[] = [];
  const rollback = new Error('dry-run rollback');

  try {
    await db.transaction(async (tx) => {
      for (const invitation of candidates) {
        // A savepoint per invitation: a refusal on one row (the budget ceiling, most often) rolls back
        // that row alone, so the rows after it are still checked against the ones before it.
        await tx
          .transaction(async (row) => {
            const created = await service.accrue(row, invitation.id);
            if (!created) {
              skipped.push({ invitationId: invitation.id, reason: 'no agreed amount (gift-only or unpriced)' });
              return;
            }
            await recordAudit(row, {
              scope: 'PLATFORM',
              actorKind: 'SYSTEM',
              action: 'SETTLEMENT_BACKFILLED',
              subjectKind: 'SETTLEMENT',
              subjectId: created.id,
              to: { status: created.status, amount: created.amount, currency: created.currency },
              metadata: { invitationId: invitation.id, campaignId: created.campaignId, basis: created.basis },
            });
            written.push({
              invitationId: invitation.id,
              settlementId: created.id,
              amount: created.amount,
              currency: created.currency,
              status: created.status,
            });
          })
          // The refusal itself is already recorded above; this only stops it taking the batch down.
          .catch((error: unknown) => {
            if (skipped.every((entry) => entry.invitationId !== invitation.id)) {
              skipped.push({ invitationId: invitation.id, reason: error instanceof Error ? error.message : String(error) });
            }
          });
      }
      if (dryRun) throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }

  // Per currency, never one total: a campaign's currency is its own and two are never added.
  const totalsByCurrency: Record<string, number> = {};
  for (const row of written) totalsByCurrency[row.currency] = (totalsByCurrency[row.currency] ?? 0) + row.amount;

  console.log(
    JSON.stringify(
      {
        mode: dryRun ? 'dry-run' : 'write',
        candidates: candidates.length,
        written: written.length,
        totalsByCurrency,
        skipped,
      },
      null,
      2,
    ),
  );
  await pool.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
