import { Module } from '@nestjs/common';
import { ArModule } from '../ar/ar.module';
import { ApModule } from '../ap/ap.module';
import { CashModule } from '../cash/cash.module';
import { BudgetsModule } from '../budgets/budgets.module';
import { PayrollModule } from '../payroll/payroll.module';
import { DoctorsModule } from '../doctors/doctors.module';
import { KpisModule } from '../kpis/kpis.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { ClaimToCashService } from './claim-to-cash.service';
import { PacksService } from './packs.service';

@Module({
  imports: [ArModule, ApModule, CashModule, BudgetsModule, PayrollModule, DoctorsModule, KpisModule],
  controllers: [ReportsController],
  providers: [ReportsService, ClaimToCashService, PacksService],
  exports: [PacksService],
})
export class ReportsModule {}
