import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandLedgerService } from './brand-ledger.service.js';

const figureSchema = z.object({
  currency: z.string().length(3),
  received: z.number().int(),
  spent: z.number().int(),
  released: z.number().int(),
  returned: z.number().int(),
  refunded: z.number().int(),
  available: z.number().int(),
});

const entrySchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['TRANSFER_IN', 'SPEND', 'RELEASE', 'RETURN', 'REFUND']),
  amount: z.number().int(),
  currency: z.string().length(3),
  reason: z.string(),
  externalRef: z.string().nullable(),
  occurredAt: z.coerce.date(),
  campaignId: z.string().uuid().nullable(),
});

export const refundBrandSchema = z.object({
  amount: z.number().int().positive(),
  currency: z.string().length(3),
  // The reference of the transfer support actually made. A refund with no transfer behind it is money
  // leaving on somebody's word, so it is required rather than optional.
  bankReference: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(1).max(500),
});

/**
 * The console's side of a brand's wallet: read it, and return money to the brand's bank.
 *
 * A brand cannot ask to withdraw, so this is not a queue of requests like the influencer withdrawals. It is
 * a decision an admin makes when a brand ends its contract and asks support for what is left.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/brands')
export class AdminBrandWalletController {
  constructor(private readonly ledger: BrandLedgerService) {}

  @ZodApi({ summary: "A brand's wallet: what came in, what it spent, what came back, what support returned", response: z.object({ currencies: z.array(figureSchema) }) })
  @Get(':id/wallet')
  wallet(@Param('id', ParseUUIDPipe) id: string) {
    return this.ledger.read(id);
  }

  @ZodApi({ summary: 'Every movement of a brand’s money, newest first', response: z.object({ items: z.array(entrySchema) }) })
  @Get(':id/wallet/entries')
  entries(@Param('id', ParseUUIDPipe) id: string) {
    return this.ledger.list(id);
  }

  @ZodApi({
    summary: "Return money to a brand's bank account: never more than the balance, once per transfer",
    body: refundBrandSchema,
    response: z.object({ available: z.number().int(), availableAfter: z.number().int(), entry: entrySchema }),
  })
  @Post(':id/refunds')
  refund(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: any,
    @Body(new ZodPipe(refundBrandSchema)) body: z.infer<typeof refundBrandSchema>,
  ) {
    return this.ledger.refund(id, req.user.id, body);
  }
}
