import { BadRequestException, Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard, FINANCE_ROLES, RequirePermission } from './brand-workspace.guard.js';
import { PERMISSIONS } from '../../common/permissions.js';
import { BrandsService, createBranchSchema, updateBranchSchema, visitWindowSchema, workingHoursSchema } from './brands.service.js';
import { BrandPaymentMethodsService, addBrandPaymentMethodSchema } from './brand-payment-methods.service.js';
import { WALLET_PROVIDERS } from '../wallet/wallet.schema.js';

const branchSchema = z.object({
  id: z.string().uuid(),
  brandId: z.string().uuid(),
  name: z.string(),
  countryCode: z.string().length(2),
  phone: z.string().nullable(),
  city: z.string(),
  address: z.string(),
  latitude: z.union([z.string(), z.number()]).nullable(),
  longitude: z.union([z.string(), z.number()]).nullable(),
  placeLabel: z.string().nullable(),
  currency: z.string().length(3),
  isDefault: z.boolean(),
  isActive: z.boolean(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

/** The list adds the counts a branch card shows; create and update still answer with the bare row. */
const branchListSchema = branchSchema.extend({
  openDays: z.number().int(),
  staffCount: z.number().int(),
  activeCampaigns: z.number().int(),
});

const branchPageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  q: z.string().trim().max(120).default(''),
});

const workingHourSchema = z.object({
  id: z.string().uuid(),
  branchId: z.string().uuid(),
  kind: z.enum(['OPENING', 'VISIT']),
  dayOfWeek: z.number().int().min(0).max(6),
  isClosed: z.boolean(),
  opensAt: z.string().nullable(),
  closesAt: z.string().nullable(),
});

const myBrandSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  industry: z.string(),
  organizationId: z.string().uuid(),
  organizationName: z.string(),
  // The organisation's identity behind the brand: the country it is registered in, its commercial registry
  // number and the key of its logo. Null means nobody has given them, which the organisation tab prints as
  // "not available" rather than as an empty field. The logo is a key, not a URL: the object is private and
  // a screen asks `/v1/brand/uploads/download?key=` for a link it can render.
  organizationCountryCode: z.string().length(2).nullable(),
  organizationRegistryNumber: z.string().nullable(),
  // The organisation's tax registration number, as the console's organisation page prints it. Null means nobody
  // has given it, which the billing block says in words rather than drawing an empty field as a value.
  organizationTaxNumber: z.string().nullable(),
  logoKey: z.string().nullable(),
  role: z.enum(['ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF', 'INFLUENCER', 'PLATFORM_ADMIN']),
  currencies: z.array(z.string().length(3)),
  // What `branchCount` counts for a branch staff member, and the list a branch picker offers them: the branches
  // they are assigned to, not the branches the brand has. Absent for a brand-level member, who works across the
  // brand and is not scoped to a branch; a client that does not read it behaves exactly as it does today.
  branches: z.array(z.object({ id: z.string().uuid(), name: z.string() })).optional(),
  branchCount: z.number().int(),
  defaultBranchId: z.string().uuid().nullable(),
});

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand')
export class BrandsController {
  constructor(private readonly brands: BrandsService) {}

  // The code the paged sibling below already asks for, on the array route too. A branch-staff member holds
  // `branches.view` (a BRANCH-scoped code), so the read is hers - and `listBranches` scopes the rows to her branch,
  // which is what makes the grant safe. Without this line her rail entry for the branch screen opened a page whose
  // first request answered 403, which is a control that exists only to be refused.
  @ZodApi({ summary: 'Branches of this brand, with the counts a branch card shows', response: { schema: branchListSchema, isArray: true } })
  @Get('branches')
  @RequirePermission(PERMISSIONS.BRANCHES_VIEW)
  list(@Req() req: any) {
    return this.brands.listBranches(req.brand);
  }

  @ZodApi({
    summary: 'One page of the branch list, with the count the brand has',
    query: branchPageQuery,
    response: z.object({ items: z.array(branchListSchema), total: z.number().int(), limit: z.number().int(), page: z.number().int() }),
  })
  @Get('branches/search')
  @RequirePermission(PERMISSIONS.BRANCHES_VIEW)
  search(@Req() req: any, @Query(new ZodPipe(branchPageQuery)) query: z.infer<typeof branchPageQuery>) {
    return this.brands.searchBranches(req.brand, query);
  }

  @ZodApi({ summary: 'Create a branch; the currency comes from its country', body: createBranchSchema, response: branchSchema })
  @Post('branches')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  create(@Req() req: any, @Body(new ZodPipe(createBranchSchema)) body: any) {
    return this.brands.createBranch(req.brand, body);
  }

  @ZodApi({ summary: 'Update a branch', body: updateBranchSchema, response: branchSchema })
  @Patch('branches/:id')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  update(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(updateBranchSchema)) body: any) {
    return this.brands.updateBranch(req.brand, id, body);
  }

  @ZodApi({ summary: 'The opening and visit hours of a branch', response: { schema: workingHourSchema, isArray: true } })
  @Get('branches/:id/working-hours')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF')
  workingHours(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.brands.workingHours(req.brand, id);
  }

  @ZodApi({ summary: 'Replace the opening and visit hours of a branch', body: workingHoursSchema, response: { schema: workingHourSchema, isArray: true } })
  @Put('branches/:id/working-hours')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  hours(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(workingHoursSchema)) body: any) {
    return this.brands.setWorkingHours(req.brand, id, body);
  }

  @ZodApi({ summary: 'Delete a branch that no campaign uses', response: z.object({ deleted: z.boolean() }) })
  @Delete('branches/:id')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  remove(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.brands.deleteBranch(req.brand, id);
  }

  @ZodApi({ summary: 'The fixed sector list, code and Arabic label', response: { schema: z.object({ code: z.string(), labelAr: z.string() }), isArray: true } })
  @Get('industries')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  industries() {
    return this.brands.industries();
  }

  @ZodApi({
    summary: 'Take the brand with this id out of the workspace; nothing is deleted',
    response: z.object({ id: z.string().uuid(), archivedAt: z.coerce.date().nullable() }),
  })
  // `brands/:id`, not a bare `:id`: a bare one captured `DELETE /v1/brand/closure-request` - another controller's
  // route - and answered "uuid is expected" instead of letting it through, and Express 5 no longer supports a regex
  // in the path to constrain it. The literal segment is the constraint, and it matches `branches/:id` above.
  @Delete('brands/:id')
  @BrandRoles('ORG_OWNER')
  archiveById(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.brands.archiveBrandById(req.user.id, id);
  }

  @ZodApi({
    summary: 'Take the brand out of the workspace; nothing is deleted',
    response: z.object({ id: z.string().uuid(), archivedAt: z.coerce.date().nullable() }),
  })
  @Delete()
  @BrandRoles('ORG_OWNER')
  archive(@Req() req: any) {
    return this.brands.archiveBrand(req.brand);
  }

  @ZodApi({
    summary: 'Set the brand sector from the configured list, or its public handle',
    body: z.object({
      industry: z.string().min(1).optional(),
      socialHandle: z.string().max(60).nullable().optional(),
      // The organisation behind the brand: where it is registered, its commercial registry number, and the
      // key of a logo it has already uploaded through `/v1/brand/uploads/object?area=logo`.
      countryCode: z.string().trim().length(2).nullable().optional(),
      registryNumber: z.string().max(40).nullable().optional(),
      logoKey: z.string().max(300).nullable().optional(),
    }),
    response: z
      .object({
        id: z.string().uuid(),
        industry: z.string().nullable(),
        industryLabelAr: z.string().nullable(),
        socialHandle: z.string().nullable(),
        organizationCountryCode: z.string().nullable(),
        organizationRegistryNumber: z.string().nullable(),
        organizationTaxNumber: z.string().nullable(),
        logoKey: z.string().nullable(),
      })
      .passthrough(),
  })
  @Patch('profile')
  @BrandRoles('ORG_OWNER')
  updateProfile(
    @Req() req: any,
    @Body(
      new ZodPipe(
        z.object({
          industry: z.string().min(1).optional(),
          socialHandle: z.string().max(60).nullable().optional(),
          countryCode: z.string().trim().length(2).nullable().optional(),
          registryNumber: z.string().max(40).nullable().optional(),
          logoKey: z.string().max(300).nullable().optional(),
        }),
      ),
    )
    body: { industry?: string; socialHandle?: string | null; countryCode?: string | null; registryNumber?: string | null; logoKey?: string | null },
  ) {
    if (Object.keys(body).length === 0) throw new BadRequestException('Nothing to update');
    return this.brands.updateProfile(req.brand, body);
  }

  @ZodApi({
    summary: 'The bookable visit windows of a branch',
    response: {
      schema: z.object({ id: z.string().uuid(), branchId: z.string().uuid(), dayOfWeek: z.number().int(), startsAt: z.string(), endsAt: z.string(), maxVisitors: z.number().int() }),
      isArray: true,
    },
  })
  @Get('branches/:id/visit-windows')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF')
  visitWindows(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.brands.visitWindows(req.brand, id);
  }

  @ZodApi({
    summary: 'Replace the bookable visit windows of a branch',
    body: visitWindowSchema,
    response: {
      schema: z.object({ id: z.string().uuid(), branchId: z.string().uuid(), dayOfWeek: z.number().int(), startsAt: z.string(), endsAt: z.string(), maxVisitors: z.number().int() }),
      isArray: true,
    },
  })
  @Put('branches/:id/visit-windows')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  setVisitWindows(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(visitWindowSchema)) body: any) {
    return this.brands.setVisitWindows(req.brand, id, body);
  }

  @ZodApi({
    summary: 'Brand-level participation figures',
    // Every field the service returns is declared here. This shape is the response the document publishes, and a
    // field it leaves out is missing from the client built on it even though the wire carries it.
    response: z.object({
      participatingInfluencers: z.number().int(),
      avgEngagementRate: z.number(),
      // DEMO, MEASURED, MIXED, or null when the brand has no engagement reading at all. An average over a seeded
      // line is a seeded average, and the dashboard says which one it is drawing.
      avgEngagementSource: z.enum(['DEMO', 'MEASURED', 'MIXED']).nullable(),
    }),
  })
  @Get('stats')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  @RequirePermission(PERMISSIONS.DASHBOARD_VIEW)
  stats(@Req() req: any) {
    return this.brands.stats(req.brand);
  }

  @ZodApi({
    summary: 'Committed budget and approved spend per currency, never summed across currencies',
    response: { schema: z.object({ currency: z.string().length(3), totalBudget: z.number(), spent: z.number() }), isArray: true },
  })
  @Get('budget-by-currency')
  // One decorator, because only one is ever read: `getAllAndOverride` takes the handler's value, so a second
  // `@BrandRoles` above this line would be dead metadata that names a role set the route does not accept. It said
  // FINANCE_ROLES here until now, which read as "finance can call this" and was false - a reader trusting it would
  // wire a finance-only screen to a route that answers 403. This is the set that actually runs. Whether finance
  // should also read committed budget is a product decision, not a decorator: when it is made, the answer goes in
  // this one line.
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  // A door as well as a role list: the money side is what `billing.view` names, so a person granted that code
  // reaches it without having to hold one of the two roles. Branch staff are still refused, because the code they
  // would need is brand-scoped and none of their four is this one - the campaigns page already treats a failed
  // read here as "not shown" rather than as no budget, which is the honest shape for somebody who may not see it.
  @RequirePermission(PERMISSIONS.BILLING_VIEW)
  budget(@Req() req: any) {
    return this.brands.budgetByCurrency(req.brand);
  }
}

@ApiTags('me')
@ApiBearerAuth()
@Controller('v1/me')
export class MeController {
  constructor(private readonly brands: BrandsService) {}

  /** Workspace switcher data: every brand the caller can open, with its role and currencies. */
  @ZodApi({ summary: 'Every brand the caller can open', response: { schema: myBrandSchema, isArray: true } })
  @Get('brands')
  brandsForUser(@Req() req: any) {
    return this.brands.listMyBrands(req.user.id);
  }
}

/** The shape a saved brand payment method answers with: masked, default first, never the stored value. */
const brandPaymentMethodSchema = z.object({
  id: z.string().uuid(),
  method: z.enum(['TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET']),
  // Which wallet, in the stored code. Null on TRANSFER and INSTAPAY, which have no provider to name.
  walletProvider: z.enum(WALLET_PROVIDERS).nullable(),
  label: z.string().nullable(),
  display: z.string(),
  isDefault: z.boolean(),
  createdAt: z.string(),
});

/**
 * The brand's own saved payment methods: the four moves, and nothing that spends.
 *
 * Same routes as the influencer's payout methods, in the payment's own words. A saved method is what the
 * receipt form fills itself from; it is not a card and there is no vault behind it.
 */
@ApiTags('brand')
@ApiBearerAuth()
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/payment-methods')
export class BrandPaymentMethodsController {
  constructor(private readonly methods: BrandPaymentMethodsService) {}

  @ZodApi({ summary: 'The brand\'s saved payment methods, default first, each masked', response: { schema: brandPaymentMethodSchema, isArray: true } })
  @Get()
  // The same finance roles its own DELETE names. Without a door any brand-level member could read the saved
  // methods, and the screen that draws them is the billing one.
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER', 'FINANCE_MANAGER')
  async list(@Req() req: any) {
    return (await this.methods.list(req.brand.brandId)).items;
  }

  @ZodApi({ summary: 'Save a payment method; the first one saved becomes the default by itself', body: addBrandPaymentMethodSchema, response: brandPaymentMethodSchema })
  @Post()
  @BrandRoles(...FINANCE_ROLES)
  add(@Req() req: any, @Body(new ZodPipe(addBrandPaymentMethodSchema)) body: any) {
    return this.methods.add(req.brand.brandId, body);
  }

  @ZodApi({ summary: 'Remove a saved method; removing the default leaves none rather than promoting another', response: z.object({ id: z.string(), removed: z.boolean() }) })
  @Delete(':id')
  @BrandRoles(...FINANCE_ROLES)
  remove(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.methods.remove(req.brand.brandId, id);
  }

  @ZodApi({ summary: 'Make one saved method the default, in one transaction so there is never a moment with two', response: brandPaymentMethodSchema })
  @Post(':id/default')
  @BrandRoles(...FINANCE_ROLES)
  setDefault(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.methods.setDefault(req.brand.brandId, id);
  }
}
