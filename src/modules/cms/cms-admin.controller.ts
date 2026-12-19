import { Body, Controller, Get, HttpCode, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import {
  adminContactResponseSchema,
  cmsPageDetailSchema,
  cmsPageSummarySchema,
  contactChannelSchema,
  contactChannelsUpdateSchema,
  localeSchema,
  navigationSchema,
  pageDraftBodySchema,
  pageKeySchema,
  siteSettingsSchema,
  type CmsLocale,
  type CmsNavigationInput,
  type CmsSiteSettingsInput,
  type PageKey,
} from './cms.schemas.js';
import { CmsService } from './cms.service.js';

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/cms')
export class CmsAdminController {
  constructor(private readonly cms: CmsService) {}

  @ZodApi({
    summary: 'List all website CMS pages across both locales',
    response: { schema: cmsPageSummarySchema, isArray: true },
  })
  @Get('pages')
  listPages() {
    return this.cms.listPages();
  }

  @ZodApi({
    summary: 'Read a single website CMS page draft and published document',
    response: cmsPageDetailSchema,
  })
  @Get('pages/:pageKey/:locale')
  getPage(
    @Param('pageKey', new ZodPipe(pageKeySchema)) pageKey: PageKey,
    @Param('locale', new ZodPipe(localeSchema)) locale: CmsLocale,
  ) {
    return this.cms.getPage(pageKey, locale);
  }

  @ZodApi({
    summary: 'Save a validated website CMS page draft',
    body: pageDraftBodySchema,
    response: cmsPageSummarySchema,
  })
  @Put('pages/:pageKey/:locale/draft')
  saveDraft(
    @Req() req: { user: { id: string } },
    @Param('pageKey', new ZodPipe(pageKeySchema)) pageKey: PageKey,
    @Param('locale', new ZodPipe(localeSchema)) locale: CmsLocale,
    @Body() body: unknown,
  ) {
    return this.cms.saveDraft(pageKey, locale, body, req.user.id);
  }

  @ZodApi({
    summary: 'Publish the current CMS page draft',
    response: cmsPageSummarySchema,
  })
  @Post('pages/:pageKey/:locale/publish')
  @HttpCode(200)
  publishPage(
    @Req() req: { user: { id: string } },
    @Param('pageKey', new ZodPipe(pageKeySchema)) pageKey: PageKey,
    @Param('locale', new ZodPipe(localeSchema)) locale: CmsLocale,
  ) {
    return this.cms.publish(pageKey, locale, req.user.id);
  }

  @ZodApi({
    summary: 'Discard unpublished draft changes and restore published copy',
    response: cmsPageSummarySchema,
  })
  @Post('pages/:pageKey/:locale/discard-draft')
  @HttpCode(200)
  discardDraft(
    @Req() req: { user: { id: string } },
    @Param('pageKey', new ZodPipe(pageKeySchema)) pageKey: PageKey,
    @Param('locale', new ZodPipe(localeSchema)) locale: CmsLocale,
  ) {
    return this.cms.discardDraft(pageKey, locale, req.user.id);
  }

  @ZodApi({
    summary: 'Read all website navigation menus',
    response: navigationSchema,
  })
  @Get('navigation')
  getNavigation() {
    return this.cms.getNavigation();
  }

  @ZodApi({
    summary: 'Replace website header and footer navigation menus',
    body: navigationSchema,
    response: navigationSchema,
  })
  @Put('navigation')
  replaceNavigation(
    @Req() req: { user: { id: string } },
    @Body(new ZodPipe(navigationSchema)) body: CmsNavigationInput,
  ) {
    return this.cms.replaceNavigation(body, req.user.id);
  }

  @ZodApi({
    summary: 'Read website contact channels and site contact details',
    response: adminContactResponseSchema,
  })
  @Get('contact')
  getContact() {
    return this.cms.getAdminContact();
  }

  @ZodApi({
    summary: 'Replace website contact channels',
    body: contactChannelsUpdateSchema,
    response: z.object({ channels: z.array(contactChannelSchema) }),
  })
  @Put('contact')
  async replaceContact(
    @Req() req: { user: { id: string } },
    @Body(new ZodPipe(contactChannelsUpdateSchema)) body: z.infer<typeof contactChannelsUpdateSchema>,
  ) {
    return { channels: await this.cms.replaceContactChannels(body.channels, req.user.id) };
  }

  @ZodApi({
    summary: 'Read website global site settings',
    response: siteSettingsSchema,
  })
  @Get('site')
  getSite() {
    return this.cms.getSiteSettings();
  }

  @ZodApi({
    summary: 'Update website global site settings',
    body: siteSettingsSchema,
    response: siteSettingsSchema,
  })
  @Put('site')
  updateSite(
    @Req() req: { user: { id: string } },
    @Body(new ZodPipe(siteSettingsSchema)) body: CmsSiteSettingsInput,
  ) {
    return this.cms.updateSiteSettings(body, req.user.id);
  }
}
