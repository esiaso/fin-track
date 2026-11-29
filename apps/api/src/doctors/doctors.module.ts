import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { DoctorsController } from './doctors.controller';
import { DoctorsService } from './doctors.service';
import { DoctorEntitlementsService } from './entitlements.service';
import { DoctorAdvancesService } from './advances.service';
import { DoctorSettlementsService } from './settlements.service';
import { DoctorReportsService } from './reports.service';

@Module({
  imports: [LedgerModule],
  controllers: [DoctorsController],
  providers: [DoctorsService, DoctorEntitlementsService, DoctorAdvancesService, DoctorSettlementsService, DoctorReportsService],
  exports: [DoctorEntitlementsService, DoctorReportsService],
})
export class DoctorsModule {}
