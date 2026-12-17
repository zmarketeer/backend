import { Body, Controller, Delete, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import {
  addPayoutMethodSchema,
  payoutMethodListSchema,
  payoutMethodRemovedSchema,
  payoutMethodSchema,
  requestWithdrawalSchema,
  savedDestinationsSchema,
  settlementInvoicesSchema,
  walletTransactionsSchema,
  walletSchema,
  withdrawalSchema,
} from './wallet.schema.js';
import { WalletService } from './wallet.service.js';

/**
 * The influencer's own money. Two reads and one write, and the write is a request rather than a payout:
 * the platform's people decide, and the transfer is theirs to make.
 */
@ApiTags('influencer')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('INFLUENCER')
@Controller('v1/influencer/wallet')
export class InfluencerWalletController {
  constructor(private readonly wallet: WalletService) {}

  @ZodApi({
    summary: 'Her wallet: what she can withdraw now, what is accrued, what is held, and what was paid',
    response: walletSchema,
  })
  @Get()
  read(@Req() req: any) {
    return this.wallet.read(req.user.id);
  }

  @ZodApi({ summary: 'Her withdrawal requests, newest first, every state', response: { schema: withdrawalSchema, isArray: true } })
  @Get('withdrawals')
  history(@Req() req: any) {
    return this.wallet.history(req.user.id);
  }

  @ZodApi({
    summary: 'Her invoices: one per settlement line that owes her money or has paid her, tax from the country setting',
    response: settlementInvoicesSchema,
  })
  @Get('invoices')
  invoices(@Req() req: any) {
    return this.wallet.invoices(req.user.id);
  }

  @ZodApi({
    summary: 'Her ledger as one list: deposits and requests, signed, newest first, never summed',
    response: walletTransactionsSchema,
  })
  @Get('transactions')
  transactions(@Req() req: any) {
    return this.wallet.transactions(req.user.id);
  }

  @ZodApi({
    summary: 'The destinations she has already used, masked for display, so she does not retype an IBAN',
    response: savedDestinationsSchema,
  })
  @Get('destinations')
  destinations(@Req() req: any) {
    return this.wallet.destinations(req.user.id);
  }

  @ZodApi({
    summary: 'The payout methods she saved, default first, so the form fills itself instead of asking again',
    response: payoutMethodListSchema,
  })
  @Get('payout-methods')
  payoutMethods(@Req() req: any) {
    return this.wallet.payoutMethods(req.user.id);
  }

  @ZodApi({
    summary: 'Save a payout method; the first one she saves becomes the default by itself',
    body: addPayoutMethodSchema,
    response: payoutMethodSchema,
  })
  @Post('payout-methods')
  addPayoutMethod(@Req() req: any, @Body(new ZodPipe(addPayoutMethodSchema)) body: z.infer<typeof addPayoutMethodSchema>) {
    return this.wallet.addPayoutMethod(req.user.id, body);
  }

  @ZodApi({
    summary: 'Remove a saved payout method; removing the default leaves none rather than promoting another',
    response: payoutMethodRemovedSchema,
  })
  @Delete('payout-methods/:id')
  removePayoutMethod(@Req() req: any, @Param('id') id: string) {
    return this.wallet.removePayoutMethod(req.user.id, id);
  }

  @ZodApi({
    summary: 'Make one saved method the default, in one transaction so there is never a moment with two',
    response: payoutMethodSchema,
  })
  @Post('payout-methods/:id/default')
  setDefaultPayoutMethod(@Req() req: any, @Param('id') id: string) {
    return this.wallet.setDefaultPayoutMethod(req.user.id, id);
  }

  @ZodApi({
    summary: 'Ask for a withdrawal: the amount is reserved while an admin decides, and nothing is sent automatically',
    body: requestWithdrawalSchema,
    response: withdrawalSchema,
  })
  @Post('withdrawals')
  request(@Req() req: any, @Body(new ZodPipe(requestWithdrawalSchema)) body: z.infer<typeof requestWithdrawalSchema>) {
    return this.wallet.request(req.user.id, body);
  }
}
