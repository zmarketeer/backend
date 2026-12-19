import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { BrandClosureService } from './brand-closure.service.js';
import { brandClosureRequestSchema } from './wallet.schema.js';

const closureRequestBody = z.object({ reason: z.string().trim().max(2000).optional() });
const returnBody = z.object({
  currency: z.string().length(3),
  // Whole units, like every other amount on this platform: the ledger stores integers, and a fractional return
  // would be a number no other row in the wallet can add up against.
  amount: z.number().int().positive(),
  // The method agreed with the client, in words the brand will read on its wallet: a bank transfer, InstaPay, a
  // wallet transfer. Free text because the agreement is with a person, not with an enum.
  method: z.string().trim().min(3).max(500),
  // The transfer's own reference, so the row can be matched against a bank statement later.
  reference: z.string().trim().max(200).nullable().optional(),
});

/**
 * The brand's side of leaving: ask, look, withdraw.
 *
 * A closure request is not a delete button. Asking freezes new spend, which is why the brand can see and undo it
 * itself - a request made by mistake should not need support to unmake.
 */
@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/closure-request')
export class BrandClosureController {
  constructor(private readonly closure: BrandClosureService) {}

  @ZodApi({ summary: 'The open request to close this brand, with the balance it saw', response: brandClosureRequestSchema.nullable() })
  @BrandRoles('ORG_OWNER')
  @Get()
  read(@Req() req: any) {
    return this.closure.openFor(req.brand.brandId).then((row) => row ?? null);
  }

  @ZodApi({
    summary: 'Ask to close this brand. Freezes new spend until withdrawn or returned',
    body: closureRequestBody,
    response: brandClosureRequestSchema,
  })
  @BrandRoles('ORG_OWNER')
  @Post()
  request(@Req() req: any, @Body(new ZodPipe(closureRequestBody)) body: z.infer<typeof closureRequestBody>) {
    return this.closure.request(req.brand.brandId, req.user?.userId ?? null, body.reason ?? null);
  }

  @ZodApi({ summary: 'Withdraw the request and lift the freeze in the same transaction', response: brandClosureRequestSchema })
  @BrandRoles('ORG_OWNER')
  @HttpCode(200)
  @Delete()
  withdraw(@Req() req: any) {
    return this.closure.withdraw(req.brand.brandId);
  }
}

/**
 * The admin's side: read the request beside the balance, record the review, send the money back by hand.
 *
 * Every route here is PLATFORM_ADMIN, and the return names the admin in the ledger row it writes - money does not
 * leave the platform without a row saying who moved it.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/brands/:brandId/closure-requests')
export class AdminBrandClosureController {
  constructor(private readonly closure: BrandClosureService) {}

  @ZodApi({ summary: 'Every closure request for a brand, newest first', response: z.object({ items: z.array(brandClosureRequestSchema) }) })
  @Get()
  async list(@Param('brandId') _brandId: string) {
    return { items: await this.closure.list() };
  }

  @ZodApi({ summary: 'Record that a person has reviewed the request', response: brandClosureRequestSchema })
  @HttpCode(200)
  @Post(':requestId/review')
  review(@Param('requestId') requestId: string, @Req() req: any) {
    return this.closure.review(requestId, req.user.userId);
  }

  @ZodApi({
    summary: 'Send the remaining balance back: one REFUND ledger entry naming the admin, the method and the date',
    body: returnBody,
    response: z.object({ request: brandClosureRequestSchema, entry: z.any() }),
  })
  @HttpCode(200)
  @Post(':requestId/return')
  send(@Param('requestId') requestId: string, @Req() req: any, @Body(new ZodPipe(returnBody)) body: z.infer<typeof returnBody>) {
    // The body is validated by ZodPipe before it reaches this line: the amount is money and the currency decides
    // which balance it comes out of, so a malformed body is a 400 before anything is read.
    return this.closure.returnBalance(requestId, req.user.userId, {
      currency: body.currency,
      amount: body.amount,
      method: body.method,
      reference: body.reference ?? null,
    });
  }
}
