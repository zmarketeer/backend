import { DynamicModule, Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { loadConfig } from './config.js';
import { DB, type Db } from './db/db.js';
import { AuthController, BrandSessionController } from './modules/auth/auth.controller.js';
import { AuthService } from './modules/auth/auth.service.js';
import { JwtAuthGuard } from './modules/auth/jwt-auth.guard.js';
import { BrandWorkspaceGuard } from './modules/brands/brand-workspace.guard.js';
import { BrandPaymentMethodsController, BrandsController, MeController } from './modules/brands/brands.controller.js';
import { BrandsService } from './modules/brands/brands.service.js';
import { BrandPaymentMethodsService } from './modules/brands/brand-payment-methods.service.js';
import { BranchOpsController, CampaignsController } from './modules/campaigns/campaigns.controller.js';
import { CampaignsService } from './modules/campaigns/campaigns.service.js';
import { PaymentsService } from './modules/campaigns/payments.service.js';
import { SettlementsService } from './modules/campaigns/settlements.service.js';
import { AdminCampaignReviewController, AdminPaymentsController, BrandPaymentsController } from './modules/campaigns/payments.controller.js';
import { InfluencerInvitationsController } from './modules/campaigns/influencer-invitations.controller.js';
import { InfluencerWalletController } from './modules/wallet/wallet.controller.js';
import { BrandWalletController } from './modules/wallet/brand-wallet.controller.js';
import { AdminBrandWalletController } from './modules/wallet/admin-brand-wallet.controller.js';
import { AdminWithdrawalsController } from './modules/wallet/admin-withdrawals.controller.js';
import { WalletService } from './modules/wallet/wallet.service.js';
import { BrandLedgerService } from './modules/wallet/brand-ledger.service.js';
import { WhatsAppSessionService } from './modules/whatsapp/whatsapp-session.service.js';
import { AdminWhatsAppController } from './modules/whatsapp/whatsapp.controller.js';
import { NotificationsController } from './modules/notifications/notifications.controller.js';
import { NotificationsService } from './modules/notifications/notifications.service.js';
import { TrackingController } from './modules/campaigns/tracking.controller.js';
import { CountriesController } from './modules/countries/countries.controller.js';
import { DevicesController } from './modules/devices/devices.controller.js';
import { DevicesService } from './modules/devices/devices.service.js';
import { PushService } from './modules/push/push.service.js';
import { CountriesService } from './modules/countries/countries.service.js';
import { BrandCoveragesController, InfluencerCoveragesController } from './modules/coverages/coverages.controller.js';
import { CoveragesService } from './modules/coverages/coverages.service.js';
import { HealthController } from './modules/health/health.controller.js';
import { BrandInfluencersController, InfluencerMeController } from './modules/influencers/influencers.controller.js';
import { BrandInfluencerGroupsController } from './modules/influencers/influencer-groups.controller.js';
import { AdminVerificationController, InfluencerVerificationController } from './modules/influencers/verification.controller.js';
import { VerificationService } from './modules/influencers/verification.service.js';
import { InfluencersService } from './modules/influencers/influencers.service.js';
import { AdminAuditController, BrandAuditController } from './modules/platform/audit.controller.js';
import { AuditService } from './modules/platform/audit.service.js';
import { ScrapingAccountsController } from './modules/scraping-accounts/scraping-accounts.controller.js';
import { ScrapingAccountsService } from './modules/scraping-accounts/scraping-accounts.service.js';
import { ScrapingPoolsController } from './modules/scraping-accounts/scraping-pools.controller.js';
import { AdminController } from './modules/platform/admin.controller.js';
import { AdminService } from './modules/platform/admin.service.js';
import { BuildIdentityMiddleware } from './common/build.middleware.js';
import { SettingsService } from './modules/platform/settings.service.js';
import { SocialModule } from './modules/social/social.module.js';
import { IntegrationsService } from './modules/platform/integrations.service.js';
import { AdminGuaranteeController } from './modules/platform/guarantee.controller.js';
import { GuaranteeService } from './modules/platform/guarantee.service.js';
import { InfluencerGroupsService } from './modules/influencers/influencer-groups.service.js';
import { TaxonomyController } from './modules/platform/taxonomy.controller.js';
import { ReportsController } from './modules/reports/reports.controller.js';
import { ReportsService } from './modules/reports/reports.service.js';
import { StorageController } from './modules/storage/storage.controller.js';
import { StorageService } from './modules/storage/storage.service.js';
import { AdminChatController, BrandChatController, InfluencerChatController, RealtimeController } from './modules/chat/chat.controller.js';
import { ChatService } from './modules/chat/chat.service.js';
import { ChatRealtimeService } from './modules/chat/chat.realtime.js';
import { InviteAcceptController, TeamController } from './modules/team/team.controller.js';
import { TeamService } from './modules/team/team.service.js';
import { RolesGuard } from './common/roles.guard.js';
import { AdminRouteAssertion } from './common/admin-route-assertion.js';
import { CapturingTransport, MAIL_TRANSPORT, MailService, SmtpTransport } from './mail/mail.service.js';

@Global()
@Module({})
export class DbModule {
  static forRoot(db: Db): DynamicModule {
    return { module: DbModule, providers: [{ provide: DB, useValue: db }], exports: [DB] };
  }
}

@Module({})
export class AppModule {
  // Every response says which code is answering, including the ones a screen reads to decide whether
  // the fix it was promised is actually deployed.
  configure(consumer: { apply: (...middleware: any[]) => { forRoutes: (path: string) => void } }) {
    consumer.apply(BuildIdentityMiddleware).forRoutes('*');
  }

  static forRoot(db: Db): DynamicModule {
    return {
      module: AppModule,
      imports: [
        // The collectors: the module was written and never registered, so nothing was read in
        // production. Registering it is what makes the sweep reachable; the job that calls it is the
        // worker's, and it runs only when a grant exists.
        SocialModule,DbModule.forRoot(db), JwtModule.register({ global: true, secret: loadConfig().JWT_SECRET })],
      controllers: [
        HealthController,
        AuthController,
        InviteAcceptController,
        CountriesController,
        TaxonomyController,
        TrackingController,
        AdminController,
        AdminWhatsAppController,
        BrandsController,
        BrandPaymentMethodsController,
        MeController,
        TeamController,
        BrandInfluencersController,
        BrandInfluencerGroupsController,
        InfluencerMeController,
        InfluencerVerificationController,
        AdminVerificationController,
        CampaignsController,
        BrandPaymentsController,
        AdminPaymentsController,
        AdminCampaignReviewController,
        BranchOpsController,
        InfluencerInvitationsController,
        InfluencerWalletController,
        BrandWalletController,
        AdminBrandWalletController,
        AdminWithdrawalsController,
        AdminGuaranteeController,
        NotificationsController,
        DevicesController,
        BrandCoveragesController,
        InfluencerCoveragesController,
        ReportsController,
        StorageController,
        AdminChatController,
        BrandChatController,
        InfluencerChatController,
        RealtimeController,
        AdminAuditController,
        ScrapingAccountsController,
        ScrapingPoolsController,
        BrandAuditController, BrandSessionController ],
      providers: [
        AuthService,
        BrandsService,
        BrandPaymentMethodsService,
        CountriesService,
        BuildIdentityMiddleware,
        SettingsService,
        GuaranteeService,
        IntegrationsService,
        AdminService,
        AuditService,
        ScrapingAccountsService,
        TeamService,
        InfluencersService,
        InfluencerGroupsService,
        VerificationService,
        CampaignsService,
        PaymentsService,
        SettlementsService,
        BrandLedgerService,
        WalletService,
        CoveragesService,
        NotificationsService,
        WhatsAppSessionService,
        PushService,
        DevicesService,
        ReportsService,
        StorageService,
        // Chat: one model for the platform, the brands and the influencers, with the realtime half
        // over the Centrifugo instance the deployment already runs.
        ChatService,
        ChatRealtimeService,
        MailService,
        // No SMTP host is a build without mail, not a crash: messages are captured instead of sent,
        // the same way push behaves without its key.
        {
          provide: MAIL_TRANSPORT,
          useFactory: () => {
            const cfg = loadConfig();
            return cfg.SMTP_HOST ? new SmtpTransport(cfg) : new CapturingTransport();
          },
        },
        BrandWorkspaceGuard,
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        // Boot-time check: every controller under v1/admin names PLATFORM_ADMIN, or the process refuses to start.
        AdminRouteAssertion,
      ],
    };
  }
}
