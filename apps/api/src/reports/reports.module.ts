import { TreasuryModule } from '../treasury/treasury.module';
import { GovernanceModule } from '../governance/governance.module';
import { TariffModule } from '../tariff/tariff.module';
import { Module } from '@nestjs/common';
import { ArModule } from '../ar/ar.module';
import { ApModule } from '../ap/ap.module';
import { CashModule } from '../cash/cash.module';
import { BudgetsModule } from '../budgets/budgets.module';
import { PayrollModule } from '../payroll/payroll.module';
import { DoctorsModule } from '../doctors/doctors.module';
import { KpisModule } from '../kpis/kpis.module';
import { LedgerModule } from '../ledger/ledger.module';
import { AssetsModule } from '../assets/assets.module';
import { FopModule } from '../fop/fop.module';
import { CreditModule } from '../credit/credit.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { ClaimToCashService } from './claim-to-cash.service';
import { PacksService } from './packs.service';
import { CloseService } from './close.service';
import { CloseController } from './close.controller';
import { StatementsService } from './statements.service';

@Module({
  imports: [LedgerModule, ArModule, ApModule, CashModule, BudgetsModule, PayrollModule, DoctorsModule, KpisModule, AssetsModule, FopModule, CreditModule, TreasuryModule, GovernanceModule, TariffModule],
  controllers: [ReportsController, CloseController],
  providers: [ReportsService, ClaimToCashService, PacksService, CloseService, StatementsService],
  exports: [PacksService],
})
export class ReportsModule {}
