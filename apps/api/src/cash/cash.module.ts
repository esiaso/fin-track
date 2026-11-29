import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { CashController } from './cash.controller';
import { BankAccountsService } from './bank-accounts.service';
import { StatementsService } from './statements.service';
import { MatchingService } from './matching.service';
import { BankEntriesService } from './bank-entries.service';
import { ReconciliationsService } from './reconciliations.service';
import { CashReportsService } from './cash-reports.service';
import { RefundsService } from './refunds.service';

@Module({
  imports: [LedgerModule],
  controllers: [CashController],
  providers: [BankAccountsService, StatementsService, MatchingService, BankEntriesService, ReconciliationsService, CashReportsService, RefundsService],
})
export class CashModule {}
