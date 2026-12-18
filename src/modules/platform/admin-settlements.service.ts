import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { SettlementsService } from '../campaigns/settlements.service.js';
import { BrandLedgerService } from '../wallet/brand-ledger.service.js';
import { recordAudit } from './audit.service.js';

@Injectable()
export class AdminSettlementsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: SettlementsService,
    private readonly brandLedger: BrandLedgerService,
  ) {}

  async settlements(campaignId: string) {
    const ledger = await this.ledger.forCampaign(campaignId);
    if (!ledger) throw new NotFoundException('Campaign not found');
    return ledger;
  }

  async markSettlementPaid(settlementId: string, adminUserId: string, input: { paymentReference: string | null }) {
    await this.ledger.assertPayable(settlementId);
    return this.db.transaction(async (tx) => {
      const [before] = await tx
        .select({
          status: schema.settlements.status,
          invitationId: schema.settlements.invitationId,
          amount: schema.settlements.amount,
          currency: schema.settlements.currency,
        })
        .from(schema.settlements)
        .where(eq(schema.settlements.id, settlementId));
      if (!before) throw new NotFoundException('Settlement not found');
      const row = await this.ledger.markPaid(tx as unknown as Db, settlementId, {
        paidByUserId: adminUserId,
        paymentReference: input.paymentReference,
      });
      if (!row) {
        throw new ConflictException({
          code: 'SETTLEMENT_NOT_PAYABLE',
          message: `This settlement is ${before.status}; only a PAYABLE row can be paid`,
          status: before.status,
        });
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: 'SETTLEMENT_PAID',
        subjectKind: 'SETTLEMENT',
        subjectId: settlementId,
        from: { status: before.status },
        to: { status: 'PAID', amount: row.amount, currency: row.currency },
        metadata: { invitationId: before.invitationId, paymentReference: input.paymentReference },
      });
      return row;
    });
  }

  async voidSettlement(settlementId: string, adminUserId: string, input: { reason: string }) {
    return this.db.transaction(async (tx) => {
      const [before] = await tx
        .select({
          status: schema.settlements.status,
          invitationId: schema.settlements.invitationId,
          amount: schema.settlements.amount,
          currency: schema.settlements.currency,
        })
        .from(schema.settlements)
        .where(eq(schema.settlements.id, settlementId));
      if (!before) throw new NotFoundException('Settlement not found');
      const row = await this.ledger.voidById(tx as unknown as Db, settlementId, input.reason);
      if (!row) {
        throw new ConflictException({
          code: 'SETTLEMENT_NOT_VOIDABLE',
          message: `This settlement is ${before.status}; a paid row is corrected by a reversal, not a void`,
          status: before.status,
        });
      }
      await this.brandLedger.creditReturn(tx as unknown as Db, {
        settlementId,
        reason: `إلغاء مستحق: ${input.reason}`,
        actorUserId: adminUserId,
      });
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: 'SETTLEMENT_VOIDED',
        subjectKind: 'SETTLEMENT',
        subjectId: settlementId,
        from: { status: before.status },
        to: { status: 'VOID', reason: input.reason },
        metadata: { invitationId: before.invitationId, amount: before.amount, currency: before.currency },
      });
      return row;
    });
  }

  async reverseSettlement(settlementId: string, adminUserId: string, input: { reason: string }) {
    return this.db.transaction(async (tx) => {
      const result = await this.ledger.reverse(tx as unknown as Db, settlementId);
      if (result.kind === 'NOT_FOUND') throw new NotFoundException('Settlement not found');
      if (result.kind === 'NOT_PAID') {
        throw new ConflictException({
          code: 'SETTLEMENT_NOT_PAID',
          message: `This settlement is ${result.status}; only a PAID row can be reversed`,
          status: result.status,
        });
      }
      if (result.kind === 'ALREADY_REVERSED') {
        throw new ConflictException({ code: 'SETTLEMENT_ALREADY_REVERSED', message: 'This payment was already reversed', reversalId: result.id });
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: 'SETTLEMENT_REVERSED',
        subjectKind: 'SETTLEMENT',
        subjectId: result.row.id,
        from: { status: 'PAID', settlementId: result.original.id },
        to: { status: 'PAYABLE', amount: result.row.amount, currency: result.row.currency },
        metadata: { reason: input.reason, reversalOfId: result.original.id, invitationId: result.original.invitationId },
      });
      return result.row;
    });
  }
}
