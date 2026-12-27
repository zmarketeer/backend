import { Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard, FINANCE_ROLES } from '../brands/brand-workspace.guard.js';
import { WalletTopupsService, createTopupSchema, topupListSchema, topupSchema, topupTermsSchema } from './wallet-topups.service.js';

/**
 * The brand's self-serve top-ups: what it needs to send money, and what it has sent.
 *
 * Nothing here touches the balance. A submission waits as SUBMITTED with no ledger row at all, and the single
 * credit is written when an admin confirms it - which is what keeps the wallet free of money the platform has
 * not checked.
 *
 * A controller of its own rather than routes added to the wallet read: the OpenAPI document lists operations in
 * controller-registration order, so appending here keeps the document's existing order untouched and a small
 * feature from arriving as a whole-document diff.
 */
@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/wallet/topups')
export class BrandWalletTopupsController {
  constructor(private readonly topups: WalletTopupsService) {}

  @ZodApi({
    summary: 'What a top-up needs: the floor, how long a submitted one may sit, and where to send the money',
    response: topupTermsSchema,
  })
  @BrandRoles(...FINANCE_ROLES)
  @Get('terms')
  terms() {
    return this.topups.terms();
  }

  @ZodApi({ summary: "The brand's top-ups, newest first, with the words an admin refused one in", response: topupListSchema })
  @BrandRoles(...FINANCE_ROLES)
  @Get()
  list(@Req() req: any) {
    return this.topups.list(req.brand.brandId);
  }

  @ZodApi({
    summary: 'Submit a top-up with its receipt. It waits for the platform and does not move the balance',
    body: createTopupSchema,
    response: topupSchema,
  })
  @BrandRoles(...FINANCE_ROLES)
  @Post()
  create(@Req() req: any, @Body(new ZodPipe(createTopupSchema)) body: any) {
    return this.topups.create(req.brand.brandId, req.user?.id ?? null, body);
  }

  @ZodApi({
    summary: "A short-lived link to the receipt behind one of the brand's own top-ups",
    response: z.object({ url: z.string(), expiresAt: z.number().int().nullable() }),
  })
  @BrandRoles(...FINANCE_ROLES)
  @Get(':id/receipt')
  async receipt(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    // The brand may open its own receipt; the id alone is not a permission, so ownership is checked first.
    const own = await this.topups.list(req.brand.brandId);
    if (!own.items.some((item) => item.id === id)) {
      throw new NotFoundException({ code: 'TOPUP_NOT_FOUND', message: 'مفيش شحن بالرقم ده' });
    }
    return this.topups.receipt(id);
  }
}
