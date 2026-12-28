import { DynamicModule, Global, Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { AdminRouteAssertion } from './common/admin-route-assertion.js';
import { BuildIdentityMiddleware } from './common/build.middleware.js';
import { RequestContextMiddleware } from './common/request-context.middleware.js';
import { RequestLogMiddleware } from './common/request-log.middleware.js';
import { RefusalInterceptor } from './common/refusal.interceptor.js';
import { RolesGuard } from './common/roles.guard.js';
import { loadConfig } from './config.js';
import { DB, type Db } from './db/db.js';
import { JwtAuthGuard } from './modules/auth/jwt-auth.guard.js';
import { BrandsModule } from './modules/brands/brands.module.js';
import { CampaignsModule } from './modules/campaigns/campaigns.module.js';
import { ChatModule } from './modules/chat/chat.module.js';
import { CmsModule } from './modules/cms/cms.module.js';
import { InfluencersModule } from './modules/influencers/influencers.module.js';
import { PlatformAdminModule } from './modules/platform/platform-admin.module.js';
import { PlatformCoreModule } from './modules/platform/platform-core.module.js';
import { SocialModule } from './modules/social/social.module.js';
import { WalletModule } from './modules/wallet/wallet.module.js';

@Global()
@Module({})
export class DbModule {
  static forRoot(db: Db): DynamicModule {
    return { module: DbModule, providers: [{ provide: DB, useValue: db }], exports: [DB] };
  }
}

@Module({})
export class AppModule {
  configure(consumer: { apply: (...middleware: any[]) => { forRoutes: (path: string) => void } }) {
    // The request context first: everything after it may write an audit row, and the row records the
    // address the request came from.
    consumer.apply(RequestContextMiddleware, BuildIdentityMiddleware, RequestLogMiddleware).forRoutes('*');
  }

  static forRoot(db: Db): DynamicModule {
    return {
      module: AppModule,
      imports: [
        DbModule.forRoot(db),
        JwtModule.register({ global: true, secret: loadConfig().JWT_SECRET }),
        PlatformCoreModule,
        SocialModule,
        BrandsModule,
        InfluencersModule,
        ChatModule,
        WalletModule,
        CampaignsModule,
        PlatformAdminModule,
        CmsModule,
      ],
      providers: [
        BuildIdentityMiddleware,
        RequestLogMiddleware,
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        // What a 4xx was refused for, so the request log can say it without recording a body.
        { provide: APP_INTERCEPTOR, useClass: RefusalInterceptor },
        // Boot-time check: every controller under v1/admin names PLATFORM_ADMIN, or the process refuses to start.
        AdminRouteAssertion,
      ],
    };
  }
}
