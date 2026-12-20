import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { BrandLedgerService, type BrandWalletFigure } from './brand-ledger.service.js';
import { dateKeyInOperatingZone } from '../../common/local-day.js';

/**
 * A brand leaving: the request, the freeze it puts on spending, and the manual return that ends it.
 *
 * Three rules shape this file, and each of them exists because the alternative is a number somebody cannot
 * explain later:
 *
 *   - The request stores the balance it saw. A review has to know what was owed when the brand asked, not what
 *     is left after the days in between.
 *   - An open request stops new spend. A closure request that lets the brand keep trading makes the snapshot
 *     decoration, so the freeze is a query the spend paths ask, not a note on a screen.
 *   - The return is written by a person and names them. Money does not leave the platform without a row that
 *     says who moved it, by what method, and when.
 */
@Injectable()
export class BrandClosureService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: BrandLedgerService,
  ) {}

  /** What a spend path is trying to do, so the refusal can name the action rather than say "not allowed". */
  private static readonly ACTION_WORDS: Record<'CAMPAIGN' | 'TOPUP' | 'BALANCE', string> = {
    CAMPAIGN: 'launch a new campaign',
    TOPUP: 'add more budget to a campaign',
    BALANCE: 'pay for a campaign out of the wallet balance',
  };

  /** The open request for a brand, if there is one. */
  async openFor(brandId: string) {
    const [row] = await this.db
      .select()
      .from(schema.brandClosureRequests)
      .where(and(eq(schema.brandClosureRequests.brandId, brandId), eq(schema.brandClosureRequests.status, 'PENDING')))
      .limit(1);
    return row;
  }

  /**
   * Refuses a spend while a closure request is open, in words the brand can act on.
   *
   * Called from the three places that create a new commitment: submitting a campaign, approving a top-up, and
   * paying out of the balance. It answers, it does not throw for the common case - the caller decides which
   * exception its surface wants, and every caller here wants the same one.
   */
  async assertCanSpend(brandId: string, action: 'CAMPAIGN' | 'TOPUP' | 'BALANCE'): Promise<void> {
    const open = await this.openFor(brandId);
    if (!open) return;
    throw new ConflictException({
      code: 'BRAND_CLOSURE_REQUEST_OPEN',
      message:
        `This brand has an open request to close its account (sent ${dateKeyInOperatingZone(open.createdAt)}), ` +
        `so it cannot ${BrandClosureService.ACTION_WORDS[action]} until the request is withdrawn or the account is closed. ` +
        'Withdraw the request first if the brand is staying.',
      closureRequestId: open.id,
    });
  }

  /**
   * A brand asks to leave.
   *
   * The balance is read now and stored, per currency, because nothing on this platform converts: a single total
   * across two currencies would be a number with an invented exchange rate behind it.
   */
  async request(brandId: string, requestedByUserId: string | null, reason: string | null = null) {
    const existing = await this.openFor(brandId);
    if (existing) {
      throw new ConflictException({
        code: 'CLOSURE_REQUEST_ALREADY_OPEN',
        message: 'This brand already has an open closure request',
        closureRequestId: existing.id,
      });
    }
    const figures = await this.ledger.figures(this.db as never, brandId);
    const balance = figures
      .filter((figure) => figure.available > 0)
      .map((figure) => ({ currency: figure.currency, available: figure.available }));
    const [row] = await this.db
      .insert(schema.brandClosureRequests)
      .values({ brandId, requestedByUserId, reason, balance })
      .returning();
    return row!;
  }

  /**
   * The brand is staying after all.
   *
   * The freeze lifts in this same transaction - it was never a stored flag, it is the presence of a PENDING row,
   * so moving the row to WITHDRAWN is the whole unfreeze. The snapshot stays: the history still says what was
   * owed when it was asked.
   */
  async withdraw(brandId: string) {
    const open = await this.openFor(brandId);
    if (!open) throw new NotFoundException({ code: 'CLOSURE_REQUEST_NONE', message: 'This brand has no open closure request' });
    const [row] = await this.db
      .update(schema.brandClosureRequests)
      .set({ status: 'WITHDRAWN', withdrawnAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.brandClosureRequests.id, open.id))
      .returning();
    return row!;
  }

  /** A person has looked at it. Separate from the return, because the review and the money are different acts. */
  async review(requestId: string, adminUserId: string) {
    const [row] = await this.db
      .update(schema.brandClosureRequests)
      .set({ status: 'REVIEWED', reviewedByUserId: adminUserId, reviewedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(schema.brandClosureRequests.id, requestId), eq(schema.brandClosureRequests.status, 'PENDING')))
      .returning();
    if (!row) throw new ConflictException({ code: 'CLOSURE_REQUEST_NOT_PENDING', message: 'That request is not open' });
    return row;
  }

  /**
   * Send the remaining balance back, by the method agreed with the client.
   *
   * The amount is checked against the balance read inside the same transaction that writes the entry, so a return
   * cannot overdraw a wallet that moved a second earlier. The request moves to RETURNED with the entry's id, so
   * the row and the money are one fact rather than two that can drift.
   */
  async returnBalance(
    requestId: string,
    adminUserId: string,
    input: { currency: string; amount: number; method: string; reference: string | null },
  ) {
    return this.db.transaction(async (tx) => {
      const [request] = await tx
        .select()
        .from(schema.brandClosureRequests)
        .where(eq(schema.brandClosureRequests.id, requestId));
      if (!request) throw new NotFoundException({ code: 'CLOSURE_REQUEST_NONE', message: 'No such closure request' });
      if (request.status === 'RETURNED') {
        throw new ConflictException({ code: 'CLOSURE_ALREADY_RETURNED', message: 'This request has already returned its balance' });
      }
      const figures = await this.ledger.figures(tx as unknown as Db, request.brandId);
      const held = figures.find((figure: BrandWalletFigure) => figure.currency === input.currency);
      const available = held?.available ?? 0;
      if (input.amount > available) {
        throw new ConflictException({
          code: 'CLOSURE_RETURN_EXCEEDS_BALANCE',
          message: `The brand holds ${available} ${input.currency}, so ${input.amount} cannot be returned`,
          currency: input.currency,
          available,
        });
      }
      const entry = await this.ledger.creditRefund(tx as unknown as Db, {
        brandId: request.brandId,
        currency: input.currency,
        amount: input.amount,
        reason: input.method,
        actorUserId: adminUserId,
        externalRef: input.reference,
      });
      const [row] = await tx
        .update(schema.brandClosureRequests)
        .set({
          status: 'RETURNED',
          refundEntryId: entry?.id ?? null,
          reviewedByUserId: request.reviewedByUserId ?? adminUserId,
          reviewedAt: request.reviewedAt ?? new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.brandClosureRequests.id, requestId))
        .returning();
      return { request: row!, entry };
    });
  }

  /** The requests a console lists, newest first. */
  async list(limit = 50) {
    return this.db
      .select()
      .from(schema.brandClosureRequests)
      .orderBy(desc(schema.brandClosureRequests.createdAt))
      .limit(limit);
  }
}
