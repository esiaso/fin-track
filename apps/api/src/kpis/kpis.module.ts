import { Module } from '@nestjs/common';
import { KpisController } from './kpis.controller';
import { KpisService } from './kpis.service';
import { KpiMetricsService } from './kpi-metrics.service';

@Module({ controllers: [KpisController], providers: [KpisService, KpiMetricsService], exports: [KpisService, KpiMetricsService] })
export class KpisModule {}
