import { Global, Module } from '@nestjs/common';
import { loadConfig } from '../../config.js';
import { CapturingTransport, MAIL_TRANSPORT, MailService, SmtpTransport } from '../../mail/mail.service.js';
import { CountriesController } from '../countries/countries.controller.js';
import { CountriesService } from '../countries/countries.service.js';
import { DevicesController } from '../devices/devices.controller.js';
import { DevicesService } from '../devices/devices.service.js';
import { HealthController } from '../health/health.controller.js';
import { NotificationsController } from '../notifications/notifications.controller.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { NotificationPreferencesService } from '../notifications/notification-preferences.service.js';
import { PushService } from '../push/push.service.js';
import { StorageController } from '../storage/storage.controller.js';
import { StorageService } from '../storage/storage.service.js';
import { WhatsAppConversationsService } from '../whatsapp/whatsapp-conversations.service.js';
import { WhatsAppMessagesService } from '../whatsapp/whatsapp-messages.service.js';
import { WhatsAppOutboxService } from '../whatsapp/whatsapp-outbox.service.js';
import { WhatsAppOtpDispatchService } from '../whatsapp/whatsapp-otp-dispatch.service.js';
import { WhatsAppSessionService } from '../whatsapp/whatsapp-session.service.js';
import { AdminWhatsAppController } from '../whatsapp/whatsapp.controller.js';
import { AdminAuditController, BrandAuditController } from './audit.controller.js';
import { AuditService } from './audit.service.js';
import { AdminCategoriesController } from './categories.controller.js';
import { CategoriesService } from './categories.service.js';
import { AdminGuaranteeController } from './guarantee.controller.js';
import { GuaranteeService } from './guarantee.service.js';
import { IntegrationsService } from './integrations.service.js';
import { SettingsService } from './settings.service.js';
import { TaxonomyController } from './taxonomy.controller.js';

@Global()
@Module({
  controllers: [
    HealthController,
    CountriesController,
    TaxonomyController,
    NotificationsController,
    DevicesController,
    StorageController,
    AdminWhatsAppController,
    AdminGuaranteeController,
    AdminAuditController,
    BrandAuditController,
    AdminCategoriesController,
  ],
  providers: [
    CountriesService,
    CategoriesService,
    SettingsService,
    GuaranteeService,
    IntegrationsService,
    AuditService,
    NotificationsService,
    NotificationPreferencesService,
    WhatsAppSessionService,
    WhatsAppMessagesService,
    WhatsAppConversationsService,
    WhatsAppOutboxService,
    WhatsAppOtpDispatchService,
    PushService,
    DevicesService,
    StorageService,
    MailService,
    {
      provide: MAIL_TRANSPORT,
      useFactory: () => {
        const cfg = loadConfig();
        return cfg.SMTP_HOST ? new SmtpTransport(cfg) : new CapturingTransport();
      },
    },
  ],
  exports: [
    CountriesService,
    CategoriesService,
    SettingsService,
    GuaranteeService,
    IntegrationsService,
    AuditService,
    NotificationsService,
    NotificationPreferencesService,
    WhatsAppSessionService,
    WhatsAppMessagesService,
    WhatsAppConversationsService,
    // The login code's WhatsApp channel hands the code to the worker on the queue and waits for the answer, so the
    // service has to be reachable from the module that owns AuthService (#325).
    WhatsAppOutboxService,
    WhatsAppOtpDispatchService,
    PushService,
    DevicesService,
    StorageService,
    MailService,
    MAIL_TRANSPORT,
  ],
})
export class PlatformCoreModule {}
