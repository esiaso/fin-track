import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { CashModule } from '../cash/cash.module';
import { ApModule } from '../ap/ap.module';
import { TreasuryController } from './treasury.controller';
import { SnapshotsService } from './snapshots.service';
import { LiquidityService } from './liquidity.service';
import { DisbursementService } from './disbursement.service';
import { PettyCashService } from './petty-cash.service';
import { CashierService } from './cashier.service';
import { TREASURY_HANDLERS } from './cashier.handlers';

/** Treasury and cash (Increment 23). RulesService and ReleaseService come from the global TreasuryCoreModule. */
@Module({
  imports: [LedgerModule, CashModule, ApModule],
  controllers: [TreasuryController],
  providers: [SnapshotsService, LiquidityService, DisbursementService, PettyCashService, CashierService, ...TREASURY_HANDLERS],
  exports: [SnapshotsService, DisbursementService, LiquidityService, CashierService, ...TREASURY_HANDLERS],
})
export class TreasuryModule {}
