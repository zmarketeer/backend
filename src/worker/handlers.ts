import { and, eq, lt, sql } from 'drizzle-orm';
import { schema, type Db } from '../db/db.js';

/** Copies the latest snapshot forward with a small deterministic daily drift when today's is missing. */
export async function runMetricsSnapshot(db: Db, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const accounts = await db.select({ id: schema.influencerAccounts.id }).from(schema.influencerAccounts);
  let written = 0;
  for (const account of accounts) {
    const [today] = await db
      .select({ id: schema.metricSnapshots.id })
      .from(schema.metricSnapshots)
      .where(and(eq(schema.metricSnapshots.accountId, account.id), eq(schema.metricSnapshots.day, day)));
    if (today) continue;
    const [latest] = await db
      .select()
      .from(schema.metricSnapshots)
      .where(eq(schema.metricSnapshots.accountId, account.id))
      .orderBy(sql`${schema.metricSnapshots.day} desc`)
      .limit(1);
    const base = latest?.followers ?? 0;
    const drift = Math.round(base * 0.004);
    await db
      .insert(schema.metricSnapshots)
      .values({
        accountId: account.id,
        day,
        followers: base + drift,
        avgViews: latest?.avgViews ?? null,
        avgLikes: latest?.avgLikes ?? null,
        avgComments: latest?.avgComments ?? null,
      })
      .onConflictDoNothing();
    written += 1;
  }
  return { day, written };
}

/** Expires invitations nobody answered before their deadline. */
export async function expireInvitations(db: Db, now = new Date()) {
  const expired = await db
    .update(schema.invitations)
    .set({ status: 'EXPIRED', updatedAt: now })
    .where(and(eq(schema.invitations.status, 'PENDING'), lt(schema.invitations.expiresAt, now)))
    .returning({ id: schema.invitations.id });
  return { expired: expired.length };
}
