import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { ZodPipe } from '../../common/zod.js';
import { Public } from '../auth/jwt-auth.guard.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { acceptSchema, inviteSchema, TeamService } from './team.service.js';

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: true })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/team')
export class TeamController {
  constructor(private readonly team: TeamService) {}

  @Get('members')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  members(@Req() req: any) {
    return this.team.listMembers(req.brand);
  }

  @Get('invites')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  invites(@Req() req: any) {
    return this.team.listInvites(req.brand);
  }

  @Post('invites')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  invite(@Req() req: any, @Body(new ZodPipe(inviteSchema)) body: any) {
    return this.team.invite(req.brand, body);
  }
}

@ApiTags('auth')
@Controller('v1/auth/invites')
export class InviteAcceptController {
  constructor(private readonly team: TeamService) {}

  @Public() @Post(':token/accept')
  accept(@Req() req: any, @Body(new ZodPipe(acceptSchema)) body: any) {
    return this.team.accept(req.params.token, body);
  }
}
