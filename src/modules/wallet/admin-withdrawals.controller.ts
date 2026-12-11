import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import {
  adminWithdrawalDetailSchema,
  adminWithdrawalSchema,
  approveWithdrawalSchema,
  rejectWithdrawalSchema,
  withdrawalQueueQuerySchema,
} from './wallet.schema.js';
import { WalletService } from './wallet.service.js';

/**
 * The platform's queue of withdrawal requests. The destination is on the row before any transfer is
 * made, because the admin is the one who types it into a bank, and the decision is the admin's: nothing
 * here pays out by itself.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/withdrawals')
export class AdminWithdrawalsController {
  constructor(private readonly wallet: WalletService) {}

  @ZodApi({
    summary: 'Withdrawal requests, with the destination in front of the decider',
    query: withdrawalQueueQuerySchema,
    response: z.object({
      items: z.array(adminWithdrawalSchema),
      total: z.number().int(),
      limit: z.number().int(),
    }),
  })
  @Get()
  queue(@Query(new ZodPipe(withdrawalQueueQuerySchema)) query: z.infer<typeof withdrawalQueueQuerySchema>) {
    return this.wallet.queue(query.status);
  }

  @ZodApi({
    summary: 'One withdrawal request, with who asked, who decided, and the wallet behind it',
    response: adminWithdrawalDetailSchema,
  })
  @Get(':id')
  detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.wallet.detail(id);
  }

  @ZodApi({
    summary: 'Approve a request with the transfer reference: this is what pays the ledger rows behind it',
    body: approveWithdrawalSchema,
    response: adminWithdrawalSchema,
  })
  @Post(':id/approve')
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(approveWithdrawalSchema)) body: z.infer<typeof approveWithdrawalSchema>,
    @Req() req: any,
  ) {
    return this.wallet.approve(id, req.user.id, body);
  }

  @ZodApi({
    summary: 'Reject a request with the reason she reads; the reserved amount goes back to available',
    body: rejectWithdrawalSchema,
    response: adminWithdrawalSchema,
  })
  @Post(':id/reject')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(rejectWithdrawalSchema)) body: z.infer<typeof rejectWithdrawalSchema>,
    @Req() req: any,
  ) {
    return this.wallet.decide(id, req.user.id, 'REJECTED', body);
  }

  @ZodApi({
    summary: 'Record a transfer that was attempted and did not go through; the reserved amount is released the same way',
    body: rejectWithdrawalSchema,
    response: adminWithdrawalSchema,
  })
  @Post(':id/fail')
  fail(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(rejectWithdrawalSchema)) body: z.infer<typeof rejectWithdrawalSchema>,
    @Req() req: any,
  ) {
    return this.wallet.decide(id, req.user.id, 'FAILED', body);
  }
}
