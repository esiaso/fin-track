import { Module } from '@nestjs/common';
import { LedgerController } from './ledger.controller';
import { JournalsService } from './journals.service';
import { PeriodsService } from './periods.service';
import { AccountsService } from './accounts.service';
import { FxRatesService } from './fx-rates.service';
import { FxRevaluationService } from './fx-revaluation.service';
import { FxController } from './fx.controller';

@Module({
  controllers: [LedgerController, FxController],
  providers: [JournalsService, PeriodsService, AccountsService, FxRatesService, FxRevaluationService],
  exports: [JournalsService, PeriodsService, AccountsService, FxRatesService, FxRevaluationService],
})
export class LedgerModule {}
