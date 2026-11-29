import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { PayrollController } from './payroll.controller';
import { PayrollBatchesService } from './batches.service';
import { PayRunsService } from './pay-runs.service';
import { PayrollRemittancesService } from './remittances.service';
import { PEOPLETRACK_HANDLERS } from './peopletrack.handlers';

@Module({
  imports: [LedgerModule],
  controllers: [PayrollController],
  providers: [PayrollBatchesService, PayRunsService, PayrollRemittancesService, ...PEOPLETRACK_HANDLERS],
  exports: [PayrollBatchesService, PayRunsService, PayrollRemittancesService, ...PEOPLETRACK_HANDLERS],
})
export class PayrollModule {}
