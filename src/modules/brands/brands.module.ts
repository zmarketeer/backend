import { Global, Module } from '@nestjs/common';
import { AuthController, BrandSessionController } from '../auth/auth.controller.js';
import { AuthService } from '../auth/auth.service.js';
import { InviteAcceptController, TeamController } from '../team/team.controller.js';
import { TeamService } from '../team/team.service.js';
import { BrandPaymentMethodsService } from './brand-payment-methods.service.js';
import { BrandWorkspaceGuard } from './brand-workspace.guard.js';
import { BrandPaymentMethodsController, BrandsController, MeController } from './brands.controller.js';
import { BrandsService } from './brands.service.js';

@Global()
@Module({
  controllers: [
    AuthController,
    BrandSessionController,
    BrandsController,
    BrandPaymentMethodsController,
    MeController,
    TeamController,
    InviteAcceptController,
  ],
  providers: [AuthService, BrandsService, BrandPaymentMethodsService, TeamService, BrandWorkspaceGuard],
  exports: [AuthService, BrandsService, BrandPaymentMethodsService, TeamService, BrandWorkspaceGuard],
})
export class BrandsModule {}
