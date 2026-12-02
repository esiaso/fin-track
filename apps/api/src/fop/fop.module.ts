import { Module } from '@nestjs/common';
import { KpisModule } from '../kpis/kpis.module';
import { TreasuryModule } from '../treasury/treasury.module';
import { GovernanceModule } from '../governance/governance.module';
import { FopController } from './fop.controller';
import { FopService } from './fop.service';
import { FopMetricsService } from './fop-metrics.service';

@Module({ imports: [KpisModule, TreasuryModule, GovernanceModule], controllers: [FopController], providers: [FopService, FopMetricsService], exports: [FopService] })
export class FopModule {}
