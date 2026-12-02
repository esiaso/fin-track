import { Module } from '@nestjs/common';
import { ApModule } from '../ap/ap.module';
import { PayrollModule } from '../payroll/payroll.module';
import { CashModule } from '../cash/cash.module';
import { BankingController } from './banking.controller';
import { BankingService } from './banking.service';
import { EquityStubAdapter } from './adapters/equity-stub.adapter';
import { DarajaAdapter } from './adapters/daraja.adapter';

/** Increment 27: banking adapters. The real Equity Bank link replaces EquityStubAdapter here. */
@Module({
  imports: [ApModule, PayrollModule, CashModule],
  controllers: [BankingController],
  providers: [BankingService, EquityStubAdapter, DarajaAdapter],
  exports: [BankingService],
})
export class BankingModule {}
