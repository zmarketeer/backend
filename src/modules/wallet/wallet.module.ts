import { Global, Module } from '@nestjs/common';
import { SettlementsService } from '../campaigns/settlements.service.js';
import { AdminBrandWalletController } from './admin-brand-wallet.controller.js';
import { AdminWithdrawalsController } from './admin-withdrawals.controller.js';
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
    AdminWithdrawalsController,
  ],
  providers: [SettlementsService, BrandLedgerService, WalletService],
  exports: [SettlementsService, BrandLedgerService, WalletService],
})
export class WalletModule {}
