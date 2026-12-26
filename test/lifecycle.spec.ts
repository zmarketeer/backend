import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  AGREEMENT_TRANSITIONS,
  EXECUTION_TRANSITIONS,
  OCCUPYING_EXECUTION,
  assertAgreementTransition,
  assertExecutionTransition,
} from '../src/modules/campaigns/state.js';
import * as schema from '../src/db/schema/index.js';
import { createTestDb } from './db-fixtures.js';
import { seedDemo } from '../src/db/seed-data.js';

describe('invitation agreement axis', () => {
  it('agrees a review that carries no price by accepting it', () => {
    expect(() => assertAgreementTransition('PENDING', 'ACCEPTED')).not.toThrow();
    expect(() => assertAgreementTransition('ACCEPTED', 'COMPLETED')).not.toThrow();
  });

  it('settles the campaign offer on acceptance, and a counter-offer only with the brand', () => {
    expect(() => assertAgreementTransition('PENDING', 'COMPLETED')).not.toThrow();
    expect(() => assertAgreementTransition('PENDING', 'PRICED')).not.toThrow();
    expect(() => assertAgreementTransition('PRICED', 'COMPLETED')).not.toThrow();
    expect(() => assertAgreementTransition('PRICED', 'ACCEPTED')).toThrow(/cannot move/);
  });

  it('refuses the visit and content states on the agreement axis', () => {
    for (const legacy of ['VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED']) {
      expect(() => assertAgreementTransition('ACCEPTED', legacy as never)).toThrow(/cannot move/);
      expect(() => assertAgreementTransition('COMPLETED', legacy as never)).toThrow(/cannot move/);
    }
  });

  it('keeps a refused or withdrawn agreement terminal', () => {
    for (const ended of ['COMPLETED', 'DECLINED', 'EXPIRED', 'CANCELED'] as const) {
      expect(AGREEMENT_TRANSITIONS[ended]).toEqual([]);
    }
  });
});

describe('invitation execution axis', () => {
  it('opens execution with a booking and nothing else', () => {
    expect(() => assertExecutionTransition('NOT_BOOKED', 'BOOKED')).not.toThrow();
    expect(() => assertExecutionTransition('NOT_BOOKED', 'CHECKED_IN')).toThrow(/cannot move/);
    expect(() => assertExecutionTransition('NOT_BOOKED', 'CONTENT_APPROVED')).toThrow(/cannot move/);
  });

  it('lets a booked visit end as a no-show, and stops it there', () => {
    expect(() => assertExecutionTransition('BOOKED', 'NO_SHOW')).not.toThrow();
    expect(() => assertExecutionTransition('NO_SHOW', 'CHECKED_IN')).toThrow(/cannot move/);
    expect(() => assertExecutionTransition('NO_SHOW', 'CONTENT_SUBMITTED')).toThrow(/cannot move/);
  });

  it('reaches approved content only through submission', () => {
    expect(() => assertExecutionTransition('CHECKED_IN', 'CONTENT_SUBMITTED')).not.toThrow();
    expect(() => assertExecutionTransition('CONTENT_SUBMITTED', 'CONTENT_APPROVED')).not.toThrow();
    expect(() => assertExecutionTransition('CHECKED_IN', 'CONTENT_APPROVED')).toThrow(/cannot move/);
  });

  it('counts a slot for a booked visit and gives it back on a no-show', () => {
    expect(OCCUPYING_EXECUTION).toContain('BOOKED');
    expect(OCCUPYING_EXECUTION).toContain('CHECKED_IN');
    expect(OCCUPYING_EXECUTION).toContain('CONTENT_SUBMITTED');
    expect(OCCUPYING_EXECUTION).toContain('CONTENT_APPROVED');
    expect(OCCUPYING_EXECUTION).not.toContain('NO_SHOW');
    expect(OCCUPYING_EXECUTION).not.toContain('CANCELED');
    expect(OCCUPYING_EXECUTION).not.toContain('NOT_BOOKED');
  });

  it('keeps every execution state in the table', () => {
    expect(Object.keys(EXECUTION_TRANSITIONS).sort()).toEqual(
      ['BOOKED', 'CANCELED', 'CHECKED_IN', 'CONTENT_APPROVED', 'CONTENT_SUBMITTED', 'NOT_BOOKED', 'NO_SHOW'],
    );
  });
});

describe('0009 backfill', () => {
  const migration = readFileSync('./drizzle/0009_invitation_lifecycle.sql', 'utf8');
  const backfill = migration
    .split('--> statement-breakpoint')
    .map((part) => part.trim())
    .filter((part) => part.includes('UPDATE "invitations"'));

  // Ninety seconds, not thirty: this case boots the application, seeds 200+ influencers, then replays
  // the 0009 backfill eleven times. It ran 20s on an idle box and crossed thirty on three different
  // runs on 2026-12-14, failing unrelated pull requests. The work is real; the ceiling was generic.
  it('maps every row written before the split onto the two axes', async () => {
    const ctx = await createTestDb();
    try {
      await seedDemo(ctx.db, { reset: true, influencerCount: 6, demoPush: false });
      const [invitation] = await ctx.db.select({ id: schema.invitations.id }).from(schema.invitations).limit(1);
      expect(invitation).toBeDefined();

      const cases: [string, string, string][] = [
        ['PENDING', 'PENDING', 'NOT_BOOKED'],
        ['ACCEPTED', 'ACCEPTED', 'NOT_BOOKED'],
        ['PRICED', 'PRICED', 'NOT_BOOKED'],
        ['VISIT_BOOKED', 'COMPLETED', 'BOOKED'],
        ['CHECKED_IN', 'COMPLETED', 'CHECKED_IN'],
        ['CONTENT_SUBMITTED', 'COMPLETED', 'CONTENT_SUBMITTED'],
        ['PUBLISHED', 'COMPLETED', 'CONTENT_APPROVED'],
        ['COMPLETED', 'COMPLETED', 'CONTENT_APPROVED'],
        ['DECLINED', 'DECLINED', 'NOT_BOOKED'],
        ['EXPIRED', 'EXPIRED', 'NOT_BOOKED'],
        ['CANCELED', 'CANCELED', 'NOT_BOOKED'],
      ];

      for (const [legacy, agreement, execution] of cases) {
        await ctx.db
          .update(schema.invitations)
          .set({ status: legacy as never, executionStatus: 'NOT_BOOKED' })
          .where(eq(schema.invitations.id, invitation.id));
        for (const statement of backfill) await ctx.db.execute(sql.raw(statement));
        const [row] = await ctx.db
          .select({ status: schema.invitations.status, executionStatus: schema.invitations.executionStatus })
          .from(schema.invitations)
          .where(eq(schema.invitations.id, invitation.id));
        expect({ legacy, status: row.status, executionStatus: row.executionStatus }).toEqual({
          legacy,
          status: agreement,
          executionStatus: execution,
        });
      }
    } finally {
      await ctx.close();
    }
  }, 90_000);

  it('carries the two statements that do the work', () => {
    expect(backfill).toHaveLength(2);
    expect(backfill[0]).toMatch(/execution_status/);
    expect(backfill[1]).toMatch(/status.*COMPLETED/);
  });
});
