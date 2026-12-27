import { Global, Module } from '@nestjs/common';
import { SettlementsService } from '../campaigns/settlements.service.js';
import { AdminBrandClosureController, BrandClosureController } from './admin-brand-closure.controller.js';
import { AdminBrandWalletController } from './admin-brand-wallet.controller.js';
import { AdminWalletTopupsController } from './admin-wallet-topups.controller.js';
import { BrandWalletTopupsController } from './brand-wallet-topups.controller.js';
import { AdminWithdrawalsController } from './admin-withdrawals.controller.js';
import { BrandClosureService } from './brand-closure.service.js';
import { BrandLedgerService } from './brand-ledger.service.js';
import { BrandWalletController } from './brand-wallet.controller.js';
import { InfluencerWalletController } from './wallet.controller.js';
import { WalletService } from './wallet.service.js';
import { WalletTopupsService } from './wallet-topups.service.js';

@Global()
@Module({
  controllers: [
    InfluencerWalletController,
    BrandWalletController,
    AdminBrandWalletController,
    BrandClosureController,
    AdminBrandClosureController,
    AdminWithdrawalsController,
    // Appended, never inserted: the OpenAPI document lists operations in controller-registration order, so a new
    // controller added in the middle rewrites the whole document's order and buries a small change in churn.
    BrandWalletTopupsController,
    AdminWalletTopupsController,
  ],
  providers: [SettlementsService, BrandLedgerService, BrandClosureService, WalletService, WalletTopupsService],
  exports: [SettlementsService, BrandLedgerService, BrandClosureService, WalletService, WalletTopupsService],
})
export class WalletModule {}
