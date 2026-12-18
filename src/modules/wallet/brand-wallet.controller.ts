import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { BrandLedgerService } from './brand-ledger.service.js';
import { brandLedgerEntryBaseSchema, brandWalletSchema } from './wallet.schema.js';

const brandLedgerEntrySchema = brandLedgerEntryBaseSchema.extend({
  // Which way the money went, said out loud rather than read off a minus sign.
  direction: z.enum(['IN', 'OUT']),
  campaignName: z.string().nullable(),
  settlementId: z.string().uuid().nullable(),
});

const brandLedgerSchema = z.object({ items: z.array(brandLedgerEntrySchema) });

/**
 * The brand's own money: what came in, what it spent on campaigns, what came back, and what support sent
 * back to its bank. Two reads and no write: a brand cannot ask to withdraw, and the only path out of the
 * balance is a refund an admin makes.
 */
@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/wallet')
export class BrandWalletController {
  constructor(private readonly ledger: BrandLedgerService) {}

  @ZodApi({
    summary: "The brand's balance per currency: what came in, what it spent, what came back",
    response: brandWalletSchema,
  })
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  @Get()
  read(@Req() req: any) {
    return this.ledger.read(req.brand.brandId);
  }

  @ZodApi({
    summary: "Every movement of the brand's money, newest first, with the reason each one happened",
    response: brandLedgerSchema,
  })
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  @Get('entries')
  entries(@Req() req: any) {
    return this.ledger.list(req.brand.brandId);
  }
}
