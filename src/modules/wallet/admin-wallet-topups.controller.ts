import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import {
  WalletTopupsService,
  adminTopupListSchema,
  cancelTopupSchema,
  confirmTopupSchema,
  topupSchema,
} from './wallet-topups.service.js';

/**
 * The console's side of a brand's self-serve top-up: read the receipt, then confirm the money or refuse it.
 *
 * Confirming is the only door that puts money in a brand's wallet from outside, and it writes exactly one ledger
 * row. Refusing writes none, so a refusal leaves no trace in the balance and needs nothing reversed - and it
 * carries a reason the brand reads on its own row.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/wallet/topups')
export class AdminWalletTopupsController {
  constructor(private readonly topups: WalletTopupsService) {}

  @ZodApi({ summary: 'Every top-up a brand submitted, newest first, with its brand and who decided it', response: adminTopupListSchema })
  @Get()
  queue() {
    return this.topups.queue();
  }

  @ZodApi({
    summary: 'A short-lived link to the receipt behind a submitted top-up',
    response: z.object({ url: z.string(), expiresAt: z.number().int().nullable() }),
  })
  @Get(':id/receipt')
  receipt(@Param('id', ParseUUIDPipe) id: string) {
    return this.topups.receipt(id);
  }

  @ZodApi({
    summary: 'The transfer was checked and is in the account: this credits the wallet, once',
    body: confirmTopupSchema,
    response: topupSchema,
  })
  @Post(':id/confirm')
  confirm(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(confirmTopupSchema)) body: any) {
    return this.topups.confirm(id, req.user.id, body);
  }

  @ZodApi({
    summary: 'Refuse a submitted top-up, with the reason the brand will read. Nothing is credited',
    body: cancelTopupSchema,
    response: topupSchema,
  })
  @Post(':id/cancel')
  cancel(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(cancelTopupSchema)) body: any) {
    return this.topups.cancel(id, req.user.id, body);
  }
}
