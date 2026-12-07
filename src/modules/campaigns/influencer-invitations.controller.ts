import { Body, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { DB, schema, type Db } from '../../db/db.js';
import { InfluencersService } from '../influencers/influencers.service.js';
import { CampaignsService } from './campaigns.service.js';

@ApiTags('influencer')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('INFLUENCER')
@Controller('v1/influencer/invitations')
export class InfluencerInvitationsController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly influencers: InfluencersService,
    private readonly campaigns: CampaignsService,
  ) {}

  @Get()
  async list(@Req() req: any) {
    const me = await this.influencers.requireByUserId(req.user.id);
    return this.db
      .select({
        id: schema.invitations.id,
        status: schema.invitations.status,
        offerNet: schema.invitations.offerNet,
        currency: schema.campaigns.currency,
        visitAt: schema.invitations.visitAt,
        expiresAt: schema.invitations.expiresAt,
        qrToken: schema.invitations.qrToken,
        couponCode: schema.invitations.couponCode,
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        brandName: schema.brands.name,
        brandIndustry: schema.brands.industry,
        campaignStatus: schema.campaigns.status,
        startsOn: schema.campaigns.startsOn,
        endsOn: schema.campaigns.endsOn,
        branchId: schema.invitations.branchId,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .where(eq(schema.invitations.influencerId, me.id))
      .orderBy(desc(schema.invitations.createdAt));
  }

  @Post(':id/accept')
  async accept(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.owned(me.id, id);
    return this.campaigns.setInvitationStatus(owned.id, 'ACCEPTED');
  }

  @Post(':id/decline')
  async decline(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.owned(me.id, id);
    return this.campaigns.setInvitationStatus(owned.id, 'DECLINED');
  }

  @Post(':id/book-visit')
  async book(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ visitAt: z.string().datetime() }))) body: any) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.owned(me.id, id);
    return this.campaigns.bookVisit(owned.id, new Date(body.visitAt));
  }

  private async owned(influencerId: string, invitationId: string) {
    const [row] = await this.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.influencerId, influencerId)));
    if (!row) throw new NotFoundException('Invitation not found');
    return row;
  }
}
