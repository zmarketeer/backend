import { Module } from '@nestjs/common';
import { CmsAdminController } from './cms-admin.controller.js';
import { CmsPublicController } from './cms-public.controller.js';
import { CmsService } from './cms.service.js';

@Module({
  controllers: [CmsAdminController, CmsPublicController],
  providers: [CmsService],
  exports: [CmsService],
})
export class CmsModule {}
