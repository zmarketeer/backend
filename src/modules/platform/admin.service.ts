import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AdminCampaignsService, coverageReviewSchema } from './admin-campaigns.service.js';
import {
  AdminInfluencersService,
  APPROVAL_STATUSES,
  influencerPatchSchema,
  influencerRejectSchema,
} from './admin-influencers.service.js';
import { AdminOpsService } from './admin-ops.service.js';
import { AdminOrganizationsService, ORGANIZATION_EXPORT_COLUMNS } from './admin-organizations.service.js';
import { AdminSettlementsService } from './admin-settlements.service.js';

export {
  CATEGORIES,
  CONTENT_PROFILES,
  DISCOVERY_SORTS,
  GENDERS,
  LICENSE_STATUSES,
  PLATFORMS,
  matrixSchema,
  taxonomySchema,
} from './settings-shapes.js';
export {
  APPROVAL_STATUSES,
  coverageReviewSchema,
  influencerPatchSchema,
  influencerRejectSchema,
  ORGANIZATION_EXPORT_COLUMNS,
};

export const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const organizationQuerySchema = pageQuerySchema.extend({
  q: z.string().trim().max(120).optional(),
  countryCode: z.string().trim().length(2).optional(),
  industry: z.string().trim().max(64).optional(),
  // The console offers نشط/موقوف. The column has always been there (`is_active`, with suspend and restore behind
  // it); what was missing was a way to ask the list for it, so the select filtered nothing.
  isActive: z.enum(['true', 'false']).optional(),
});

export const organizationExportQuerySchema = organizationQuerySchema.omit({ page: true, pageSize: true });

@Injectable()
export class AdminService {
  constructor(
    private readonly orgs: AdminOrganizationsService,
    private readonly influencersSvc: AdminInfluencersService,
    private readonly campaignsSvc: AdminCampaignsService,
    private readonly settlementsSvc: AdminSettlementsService,
    private readonly ops: AdminOpsService,
  ) {}

  settlements(campaignId: string) {
    return this.settlementsSvc.settlements(campaignId);
  }

  markSettlementPaid(settlementId: string, adminUserId: string, input: { paymentReference: string | null }) {
    return this.settlementsSvc.markSettlementPaid(settlementId, adminUserId, input);
  }

  voidSettlement(settlementId: string, adminUserId: string, input: { reason: string }) {
    return this.settlementsSvc.voidSettlement(settlementId, adminUserId, input);
  }

  reverseSettlement(settlementId: string, adminUserId: string, input: { reason: string }) {
    return this.settlementsSvc.reverseSettlement(settlementId, adminUserId, input);
  }

  userDevices(userId: string) {
    return this.ops.userDevices(userId);
  }

  stats() {
    return this.ops.stats();
  }

  reportsSummary() {
    return this.ops.reportsSummary();
  }

  staff(query: { page: number; pageSize: number }) {
    return this.ops.staff(query);
  }

  pushDeliveries(query: { page: number; pageSize: number; status?: 'SENT' | 'FAILED' | 'SKIPPED' }) {
    return this.ops.pushDeliveries(query);
  }

  suspendStaff(id: string, actorUserId: string) {
    return this.ops.suspendStaff(id, actorUserId);
  }

  restoreStaff(id: string, actorUserId: string) {
    return this.ops.restoreStaff(id, actorUserId);
  }

  updateCountry(code: string, body: Record<string, unknown>) {
    return this.ops.updateCountry(code, body);
  }

  organizations(query: { page: number; pageSize: number; q?: string; countryCode?: string; industry?: string }) {
    return this.orgs.organizations(query);
  }

  organizationsCsv(query: { q?: string; countryCode?: string; industry?: string }) {
    return this.orgs.organizationsCsv(query);
  }

  brands(query: { page: number; pageSize: number; organizationId?: string; industry?: string }) {
    return this.orgs.brands(query);
  }

  brand(id: string) {
    return this.orgs.brand(id);
  }

  organization(id: string) {
    return this.orgs.organization(id);
  }

  branch(id: string) {
    return this.orgs.branch(id);
  }

  branchWorkingHours(id: string) {
    return this.orgs.branchWorkingHours(id);
  }

  branchVisitWindows(id: string) {
    return this.orgs.branchVisitWindows(id);
  }

  branches(query: { page: number; pageSize: number; organizationId?: string }) {
    return this.orgs.branches(query);
  }

  updateOrganization(
    id: string,
    patch: Parameters<AdminOrganizationsService['updateOrganization']>[1],
    actorUserId?: string,
  ) {
    return this.orgs.updateOrganization(id, patch, actorUserId);
  }

  createOrganizationBrand(organizationId: string, input: { name: string; countryCode: string }, actorUserId: string) {
    return this.orgs.createOrganizationBrand(organizationId, input, actorUserId);
  }

  suspendOrganization(id: string, actorUserId?: string) {
    return this.orgs.suspendOrganization(id, actorUserId);
  }

  restoreOrganization(id: string, actorUserId?: string) {
    return this.orgs.restoreOrganization(id, actorUserId);
  }

  influencers(
    query: { q?: string; licenseStatus?: string; isVerified?: string; approvalStatus?: string; contentProfile?: string; platform?: string } & z.infer<typeof pageQuerySchema>,
  ) {
    return this.influencersSvc.influencers(query);
  }

  influencerById(id: string) {
    return this.influencersSvc.influencerById(id);
  }

  updateInfluencer(id: string, patch: z.infer<typeof influencerPatchSchema>, actorUserId?: string) {
    return this.influencersSvc.updateInfluencer(id, patch, actorUserId);
  }

  approveInfluencer(id: string, actorUserId?: string) {
    return this.influencersSvc.approveInfluencer(id, actorUserId);
  }

  rejectInfluencer(id: string, input: { reason?: string }, actorUserId?: string) {
    return this.influencersSvc.rejectInfluencer(id, input, actorUserId);
  }

  campaigns(query: { status?: string; organizationId?: string } & z.infer<typeof pageQuerySchema>) {
    return this.campaignsSvc.campaigns(query);
  }

  campaign(id: string) {
    return this.campaignsSvc.campaign(id);
  }

  campaignInvitations(id: string) {
    return this.campaignsSvc.campaignInvitations(id);
  }

  coverages(query: { status?: string; platform?: string; influencerId?: string } & z.infer<typeof pageQuerySchema>) {
    return this.campaignsSvc.coverages(query);
  }

  reviewCoverage(id: string, body: z.infer<typeof coverageReviewSchema>, reviewerId: string) {
    return this.campaignsSvc.reviewCoverage(id, body, reviewerId);
  }

  recordCoverageMetrics(
    id: string,
    body: { views?: number | null; likes?: number | null; comments?: number | null; note?: string | null },
  ) {
    return this.campaignsSvc.recordCoverageMetrics(id, body);
  }
}
