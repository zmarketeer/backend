import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { AdminOrganizationsService } from './admin-organizations.service.js';
import { organizationExportQuerySchema, organizationQuerySchema, pageQuerySchema } from './admin.service.js';
import { dateKeyInOperatingZone } from '../../common/local-day.js';

const createOrganizationBrandSchema = z.object({
  name: z.string().min(2).max(120),
  countryCode: z.string().length(2),
});

const organizationPatchSchema = z
  .object({
    isActive: z.boolean().optional(),
    commercialRegister: z.string().trim().max(80).nullable().optional(),
    // The organisation's own contact and identity. Null clears a value that is already there; a field left out
    // is left alone, so a console form that does not carry the tax number cannot wipe it by saving the page.
    phone: z.string().trim().max(40).nullable().optional(),
    taxNumber: z.string().trim().max(60).nullable().optional(),
    countryCode: z.string().trim().length(2).nullable().optional(),
    city: z.string().trim().max(120).nullable().optional(),
    accountManagerUserId: z.string().uuid().nullable().optional(),
    about: z.string().trim().max(1000).nullable().optional(),
    website: z.string().trim().url().max(300).nullable().optional(),
    accounts: z
      .array(z.object({ platform: z.enum(['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK']), handle: z.string().trim().min(1).max(80) }))
      .max(12)
      .optional(),
    verified: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'Nothing to update');

/**
 * The counts behind the performance block, and the two rates that need no weighting.
 *
 * There is deliberately no composite score: one number out of these would be a weighting nobody has chosen, and the
 * console asking for "a score" is a question for the product owner rather than a field for this read. `null` on a
 * rate means its denominator is zero - "no campaign has ended yet" is not "none of them finished".
 */
const organizationPerformanceSchema = z.object({
  campaigns: z.object({ total: z.number().int(), active: z.number().int(), completed: z.number().int(), cancelled: z.number().int() }),
  invitations: z.object({ sent: z.number().int(), accepted: z.number().int(), declined: z.number().int(), expired: z.number().int() }),
  acceptanceRate: z.number().nullable(),
  completionRate: z.number().nullable(),
});

const organizationDetailSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  isActive: z.boolean(),
  createdAt: z.coerce.date(),
  owner: z.object({ id: z.string().uuid(), name: z.string(), email: z.string() }),
  brandCount: z.number().int(),
  branchCount: z.number().int(),
  campaignCount: z.number().int(),
  /** What the performance block prints, with its inputs. */
  performance: organizationPerformanceSchema,
  commercialRegister: z.string().nullable(),
  /** The organisation's own contact and identity, null until somebody fills them in. */
  phone: z.string().nullable(),
  taxNumber: z.string().nullable(),
  countryCode: z.string().length(2).nullable(),
  city: z.string().nullable(),
  /** The page's first tile and the list behind it: who is under this organisation, and in what role. */
  team: z.object({
    total: z.number().int(),
    managers: z.number().int(),
    members: z.number().int(),
    users: z.array(
      z.object({
        id: z.string().uuid(),
        name: z.string(),
        email: z.string(),
        role: z.enum(['ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF']),
        isActive: z.boolean(),
        // Null when nothing has ever recorded this person proving who they are - not an old date.
        lastActiveAt: z.string().nullable(),
        brands: z.array(z.string()),
        /**
         * The codes this person actually holds, from `users.permissions`.
         *
         * The same shape the per-user route returns, on a read the console already makes. Without it the team list
         * can say a person's role and nothing about what they may do, and the route that carries grants is reachable
         * for platform staff alone - a brand owner's id 404s there.
         *
         * An empty array is a real answer and is passed through as one. A role does not imply its codes - 0143 fills
         * only rows whose array was empty *and* had no recorded decision - so an owner holding nothing is exactly
         * what this field exists to show, and a default that filled it from the role would hide it.
         */
        permissions: z.array(z.string()),
      }),
    ),
  }),
  accountManager: z.object({ id: z.string().uuid(), name: z.string(), email: z.string() }).nullable(),
  about: z.string().nullable(),
  website: z.string().nullable(),
  accounts: z.array(z.object({ platform: z.string(), handle: z.string() })),
  verified: z.object({ isVerified: z.boolean(), at: z.string().nullable(), by: z.string().nullable() }),
  paymentCommitmentPct: z.number().int().nullable(),
  totalSpend: z.array(z.object({ currency: z.string().length(3), amount: z.number().int(), paid: z.number().int() })),
  brandGrowth: z
    .object({ campaigns: z.number().int(), beforeAvg: z.number().int(), afterAvg: z.number().int(), deltaAvg: z.number().int() })
    .nullable(),
  // Why `brandGrowth` is null, as one of three facts rather than a sentence the console invents: no provider
  // registered for the platform (configuration), a provider registered with no usable read yet (time), or a
  // provider that answered short or failed so the snapshot was refused (a defect). Null when growth is present.
  brandGrowthState: z.enum(['NO_PROVIDER', 'NO_READ_YET', 'AWAITING_PAIR', 'COVERAGE_CHANGED', 'REFUSED']).nullable(),
});

const organizationRow = z.object({
  id: z.string().uuid(),
  name: z.string(),
  isActive: z.boolean(),
  createdAt: z.coerce.date(),
  // The الدولة والنشاط column: the country codes its branches are in and the industries its brands work in,
  // as the list already filters by both. Joined with ' · ' and empty when there is nothing to say, exactly as
  // the CSV export writes them.
  country: z.string(),
  industry: z.string(),
  brandCount: z.number().int(),
  branchCount: z.number().int(),
});

const brandRow = z.object({
  id: z.string().uuid(),
  name: z.string(),
  industry: z.string(),
  organizationId: z.string().uuid(),
  organizationName: z.string(),
  branchCount: z.number().int(),
  campaignCount: z.number().int(),
  // The column's two numbers. They do not add up to campaignCount and are not meant to: a draft is neither
  // نشطة nor منتهية, and the row's campaigns link is where the drafts are read.
  activeCampaignCount: z.number().int(),
  finishedCampaignCount: z.number().int(),
  currencies: z.array(z.string().length(3)),
});

const branchHoursRow = z.object({
  dayOfWeek: z.number().int(),
  isClosed: z.boolean(),
  // Null on a closed day, which is a shut day rather than a day open from midnight.
  opensAt: z.string().nullable(),
  closesAt: z.string().nullable(),
});

const branchRow = z.object({
  id: z.string().uuid(),
  name: z.string(),
  city: z.string(),
  // The block's own line: an address an operator can read out, and the phone that reaches the branch.
  address: z.string().nullable(),
  phone: z.string().nullable(),
  /** Public opening hours and the hours an influencer may visit, per day. Empty when nobody has set them. */
  openingHours: z.array(branchHoursRow),
  visitHours: z.array(branchHoursRow),
  countryCode: z.string().length(2),
  currency: z.string().length(3),
  isDefault: z.boolean(),
  isActive: z.boolean(),
  // The edge the admin console cannot draw without: "the branches of this brand" is a brand id, not a name.
  // Two brands in one organisation can share a name, and a rename would silently move branches to the other
  // one - the exact shape of wrong that looks right. The column is on the row already; this exposes it.
  brandId: z.string().uuid(),
  brandName: z.string(),
  organizationName: z.string(),
});

const brandQuery = pageQuerySchema.extend({ organizationId: z.string().uuid().optional(), industry: z.string().optional() });
const branchQuery = pageQuerySchema.extend({ organizationId: z.string().uuid().optional() });

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin')
export class AdminOrganizationsController {
  constructor(private readonly orgs: AdminOrganizationsService) {}

  @ZodApi({
    summary: 'One page of organizations, with their brand and branch counts and the total',
    query: organizationQuerySchema,
    response: z.object({ items: z.array(organizationRow), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() }),
  })
  @Get('organizations')
  organizations(@Query(new ZodPipe(organizationQuerySchema)) query: z.infer<typeof organizationQuerySchema>) {
    return this.orgs.organizations(query);
  }

  @ZodApi({
    summary: 'Every organization matching the list filters, as a CSV file',
    query: organizationExportQuerySchema,
    response: z.string(),
    produces: 'text/csv',
  })
  @Get('organizations/export')
  async organizationsExport(
    @Query(new ZodPipe(organizationExportQuerySchema)) query: z.infer<typeof organizationExportQuerySchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { csv } = await this.orgs.organizationsCsv(query);
    // The operator who downloads this reads the date in their own day.
    const stamp = dateKeyInOperatingZone(new Date());
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="organizations-${stamp}.csv"`);
    return csv;
  }

  @ZodApi({
    summary: 'One organization: its registration date, its owner, its counts, and what it has spent',
    response: organizationDetailSchema,
  })
  @Get('organizations/:id')
  organization(@Param('id', ParseUUIDPipe) id: string) {
    return this.orgs.organization(id);
  }

  @ZodApi({
    summary: 'Update an organization: the sign-in switch, the register, the manager, its own words, its handles and the badge',
    body: organizationPatchSchema,
    response: organizationDetailSchema,
  })
  @Patch('organizations/:id')
  updateOrganization(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(organizationPatchSchema)) body: z.infer<typeof organizationPatchSchema>,
  ) {
    return this.orgs.updateOrganization(id, body, req.user.id);
  }

  @ZodApi({
    summary: 'Add a brand to an organization, with the default branch its currency comes from',
    body: createOrganizationBrandSchema,
    response: z.object({
      id: z.string().uuid(),
      name: z.string(),
      organizationId: z.string().uuid(),
      branchId: z.string().uuid(),
      countryCode: z.string().length(2),
      currency: z.string().length(3),
    }),
  })
  @Post('organizations/:id/brands')
  createOrganizationBrand(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(createOrganizationBrandSchema)) body: z.infer<typeof createOrganizationBrandSchema>,
  ) {
    return this.orgs.createOrganizationBrand(id, body, req.user.id);
  }

  @ZodApi({
    summary: 'One page of brands, with the total',
    query: brandQuery,
    response: z.object({ items: z.array(brandRow), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() }),
  })
  @Get('brands')
  brands(@Query(new ZodPipe(brandQuery)) query: z.infer<typeof brandQuery>) {
    return this.orgs.brands(query);
  }

  @ZodApi({
    summary: 'One brand, with the fields its list row leaves to the page',
    response: z.object({
      id: z.string().uuid(),
      name: z.string(),
      industry: z.string().nullable(),
      socialHandle: z.string().nullable(),
      createdAt: z.coerce.date(),
      organizationId: z.string().uuid(),
      organizationName: z.string(),
      branchCount: z.number().int(),
      campaignCount: z.number().int(),
      currencies: z.array(z.string().length(3)),
    }),
  })
  @Get('brands/:id')
  brand(@Param('id', ParseUUIDPipe) id: string) {
    return this.orgs.brand(id);
  }

  @ZodApi({
    summary: 'One page of branches, with the total',
    query: branchQuery,
    response: z.object({ items: z.array(branchRow), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() }),
  })
  @Get('branches')
  branches(@Query(new ZodPipe(branchQuery)) query: z.infer<typeof branchQuery>) {
    return this.orgs.branches(query);
  }

  @ZodApi({
    summary: 'One branch, with the address and coordinates the list row does not carry',
    response: z.object({
      id: z.string().uuid(),
      name: z.string(),
      countryCode: z.string(),
      city: z.string().nullable(),
      address: z.string().nullable(),
      phone: z.string().nullable(),
      latitude: z.number().nullable(),
      longitude: z.number().nullable(),
      currency: z.string(),
      isDefault: z.boolean(),
      isActive: z.boolean(),
      createdAt: z.coerce.date(),
      updatedAt: z.coerce.date(),
      brandId: z.string().uuid(),
      brandName: z.string(),
      organizationId: z.string().uuid(),
      organizationName: z.string(),
    }),
  })
  @Get('branches/:id')
  branch(@Param('id', ParseUUIDPipe) id: string) {
    return this.orgs.branch(id);
  }

  @ZodApi({
    summary: 'The opening and visit hours of a branch, as the brand-scope read returns them',
    response: {
      schema: z.object({
        id: z.string().uuid(),
        branchId: z.string().uuid(),
        kind: z.string(),
        dayOfWeek: z.number().int(),
        isClosed: z.boolean(),
        opensAt: z.string().nullable(),
        closesAt: z.string().nullable(),
      }),
      isArray: true,
    },
  })
  @Get('branches/:id/working-hours')
  branchWorkingHours(@Param('id', ParseUUIDPipe) id: string) {
    return this.orgs.branchWorkingHours(id);
  }

  @ZodApi({
    summary: 'The bookable visit windows of a branch, as the brand-scope read returns them',
    response: {
      schema: z.object({
        id: z.string().uuid(),
        branchId: z.string().uuid(),
        dayOfWeek: z.number().int(),
        startsAt: z.string(),
        endsAt: z.string(),
        maxVisitors: z.number().int(),
      }),
      isArray: true,
    },
  })
  @Get('branches/:id/visit-windows')
  branchVisitWindows(@Param('id', ParseUUIDPipe) id: string) {
    return this.orgs.branchVisitWindows(id);
  }
}
