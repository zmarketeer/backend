import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { Public } from '../auth/jwt-auth.guard.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { acceptSchema, inviteSchema, inviteStatuses, rosterStatuses, TeamService, updateMemberSchema } from './team.service.js';
import { signupResponseSchema } from '../auth/auth.service.js';
import { z } from 'zod';

const teamPageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});

const invitePageQuery = teamPageQuery.extend({
  status: z.enum(inviteStatuses).default('all'),
});

const rosterQuery = teamPageQuery.extend({
  status: z.enum(rosterStatuses).default('all'),
});

const roleSchema = z.enum(['ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF', 'MARKETING_MANAGER', 'FINANCE_MANAGER', 'INFLUENCER', 'PLATFORM_ADMIN']);

const rosterRowSchema = z.object({
  kind: z.enum(['MEMBER', 'INVITE']),
  // ACTIVE or SUSPENDED for a member, PENDING or EXPIRED for an invite. The kind alone could not say
  // whether an invite had run out, which is the difference between a team and a wish.
  state: z.enum(['ACTIVE', 'SUSPENDED', 'PENDING', 'EXPIRED']),
  id: z.string(),
  memberId: z.string().uuid().nullable(),
  userId: z.string().uuid().nullable(),
  inviteId: z.string().uuid().nullable(),
  email: z.string(),
  fullName: z.string().nullable(),
  role: z.enum(['ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF', 'MARKETING_MANAGER', 'FINANCE_MANAGER', 'INFLUENCER', 'PLATFORM_ADMIN']),
  isActive: z.boolean().nullable(),
  branchIds: z.array(z.string().uuid()),
  expiresAt: z.coerce.date().nullable(),
});

const memberSchema = z.object({
  memberId: z.string().uuid(),
  userId: z.string().uuid(),
  email: z.string().email(),
  fullName: z.string(),
  role: roleSchema,
  isActive: z.boolean(),
});

const teamInviteSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  role: roleSchema,
  branchIds: z.array(z.string().uuid()),
  expiresAt: z.coerce.date(),
  acceptedAt: z.coerce.date().nullable(),
});

const createdInviteSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  role: roleSchema,
  expiresAt: z.coerce.date(),
  token: z.string(),
});

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/team')
export class TeamController {
  constructor(private readonly team: TeamService) {}

  @ZodApi({
    summary: 'One page of the team table: the members, then the pending invites, with the count',
    query: rosterQuery,
    response: z.object({ items: z.array(rosterRowSchema), total: z.number().int(), limit: z.number().int(), page: z.number().int(), ownerCount: z.number().int() }),
  })
  @Get('roster')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  roster(@Req() req: any, @Query(new ZodPipe(rosterQuery)) query: z.infer<typeof rosterQuery>) {
    return this.team.listRoster(req.brand, query);
  }

  @ZodApi({
    summary: 'One page of the brand team, with the count the brand has',
    query: teamPageQuery,
    response: z.object({ items: z.array(memberSchema), total: z.number().int(), limit: z.number().int(), page: z.number().int() }),
  })
  @Get('members')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  members(@Req() req: any, @Query(new ZodPipe(teamPageQuery)) query: z.infer<typeof teamPageQuery>) {
    return this.team.listMembers(req.brand, query);
  }

  @ZodApi({
    summary: 'One page of the brand team invites, with the count',
    query: invitePageQuery,
    response: z.object({ items: z.array(teamInviteSchema), total: z.number().int(), limit: z.number().int(), page: z.number().int() }),
  })
  @Get('invites')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  invites(@Req() req: any, @Query(new ZodPipe(invitePageQuery)) query: z.infer<typeof invitePageQuery>) {
    return this.team.listInvites(req.brand, query);
  }

  @ZodApi({ summary: 'Invite someone to the brand team', body: inviteSchema, response: createdInviteSchema })
  @Post('invites')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  invite(@Req() req: any, @Body(new ZodPipe(inviteSchema)) body: any) {
    return this.team.invite(req.brand, body);
  }

  @ZodApi({
    summary: 'Change one member role and branch scope',
    body: updateMemberSchema,
    response: z.object({ memberId: z.string().uuid(), role: roleSchema, branchIds: z.array(z.string().uuid()) }),
  })
  @Patch('members/:memberId')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  updateMember(@Req() req: any, @Param('memberId', ParseUUIDPipe) memberId: string, @Body(new ZodPipe(updateMemberSchema)) body: any) {
    return this.team.updateMember(req.brand, req.user?.id, memberId, body);
  }

  @ZodApi({ summary: 'Remove one member from the brand', response: z.object({ memberId: z.string().uuid(), removed: z.boolean() }) })
  @Delete('members/:memberId')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  removeMember(@Req() req: any, @Param('memberId', ParseUUIDPipe) memberId: string) {
    return this.team.removeMember(req.brand, req.user?.id, memberId);
  }
}

@ApiTags('auth')
@Controller('v1/auth/invites')
export class InviteAcceptController {
  constructor(private readonly team: TeamService) {}

  @ZodApi({
    summary: 'What an invite is for, before accepting it',
    response: z.object({
      email: z.string().email(),
      role: roleSchema,
      brandName: z.string(),
      organizationName: z.string(),
      expiresAt: z.coerce.date(),
      acceptedAt: z.coerce.date().nullable(),
      expired: z.boolean(),
      used: z.boolean(),
    }),
  })
  @Public() @Get(':token')
  preview(@Param('token') token: string) {
    return this.team.previewInvite(token);
  }

  @ZodApi({ summary: 'Accept a team invite and sign in', body: acceptSchema, response: signupResponseSchema, status: 200 })
  @Public() @Post(':token/accept') @HttpCode(200)
  accept(@Req() req: any, @Body(new ZodPipe(acceptSchema)) body: any) {
    return this.team.accept(req.params.token, body);
  }
}
