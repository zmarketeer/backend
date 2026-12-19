import { Global, Module } from '@nestjs/common';
import { SettlementsService } from '../campaigns/settlements.service.js';
import { AdminBrandClosureController, BrandClosureController } from './admin-brand-closure.controller.js';
import { AdminBrandWalletController } from './admin-brand-wallet.controller.js';
import { AdminWithdrawalsController } from './admin-withdrawals.controller.js';
import { BrandClosureService } from './brand-closure.service.js';
import { BrandLedgerService } from './brand-ledger.service.js';
import { BrandWalletController } from './brand-wallet.controller.js';
import { InfluencerWalletController } from './wallet.controller.js';
import { WalletService } from './wallet.service.js';

@Global()
@Module({
  controllers: [
    InfluencerWalletController,
    BrandWalletController,
    AdminBrandWalletController,
    BrandClosureController,
    AdminBrandClosureController,
    AdminWithdrawalsController,
  ],
  providers: [SettlementsService, BrandLedgerService, BrandClosureService, WalletService],
  exports: [SettlementsService, BrandLedgerService, BrandClosureService, WalletService],
})
export class WalletModule {}
