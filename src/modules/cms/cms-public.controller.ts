import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { Public } from '../auth/jwt-auth.guard.js';
import {
  pageKeySchema,
  publicLocaleQuerySchema,
  publicPageResponseSchema,
  publicSiteResponseSchema,
  type CmsLocale,
  type PageKey,
} from './cms.schemas.js';
import { CmsService } from './cms.service.js';

const PUBLIC_CMS_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=300';

@ApiTags('public')
@Controller('v1/public/content')
export class CmsPublicController {
  constructor(private readonly cms: CmsService) {}

  @ZodApi({
    summary: 'Published website chrome (site settings, navigation, contact channels) for a locale',
    query: publicLocaleQuerySchema,
    response: publicSiteResponseSchema,
  })
  @Public()
  @Header('Cache-Control', PUBLIC_CMS_CACHE_CONTROL)
  @Get('site')
  getSite(@Query(new ZodPipe(publicLocaleQuerySchema)) query: { locale: CmsLocale }) {
    return this.cms.getPublicSite(query.locale);
  }

  @ZodApi({
    summary: 'Published website CMS page document for a page key and locale',
    query: publicLocaleQuerySchema,
    response: publicPageResponseSchema,
  })
  @Public()
  @Header('Cache-Control', PUBLIC_CMS_CACHE_CONTROL)
  @Get('pages/:pageKey')
  getPage(
    @Param('pageKey', new ZodPipe(pageKeySchema)) pageKey: PageKey,
    @Query(new ZodPipe(publicLocaleQuerySchema)) query: { locale: CmsLocale },
  ) {
    return this.cms.getPublishedPage(pageKey, query.locale);
  }
}
