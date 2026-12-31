import { Module } from '@nestjs/common';
import { ApModule } from '../ap/ap.module';
import { ArModule } from '../ar/ar.module';
import { CashModule } from '../cash/cash.module';
import { LedgerModule } from '../ledger/ledger.module';
import { DashboardService } from './dashboard.service';
import { EngineClient } from './engine.client';
import { FindingsService } from './findings.service';
import { IntelligenceController } from './intelligence.controller';
import { RunsService } from './runs.service';
import { SourcesService } from './sources.service';

/** Finance intelligence (Increment 28): reads the books, never changes them. */
@Module({
  imports: [LedgerModule, ApModule, ArModule, CashModule],
  controllers: [IntelligenceController],
  providers: [EngineClient, SourcesService, RunsService, FindingsService, DashboardService],
  exports: [RunsService],
})
export class IntelligenceModule {}
