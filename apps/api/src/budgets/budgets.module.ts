import { Module } from '@nestjs/common';
import { BudgetsController } from './budgets.controller';
import { VoteHeadsService } from './vote-heads.service';
import { BudgetsService } from './budgets.service';
import { CommitmentsService } from './commitments.service';
import { AllocationsService } from './allocations.service';
import { BudgetReportsService } from './budget-reports.service';
import { BUDGET_HANDLERS } from './supplytrack-budget.handlers';

@Module({
  controllers: [BudgetsController],
  providers: [VoteHeadsService, BudgetsService, CommitmentsService, AllocationsService, BudgetReportsService, ...BUDGET_HANDLERS],
  exports: [CommitmentsService, BudgetsService, BudgetReportsService, ...BUDGET_HANDLERS],
})
export class BudgetsModule {}
