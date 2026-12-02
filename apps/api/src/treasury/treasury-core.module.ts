import { Global, Module } from '@nestjs/common';
import { RulesService } from './rules.service';
import { ReleaseService } from './release.service';

/** The rules table and the signatory matrix, used by payables, payroll and credit control as well as treasury. */
@Global()
@Module({ providers: [RulesService, ReleaseService], exports: [RulesService, ReleaseService] })
export class TreasuryCoreModule {}
