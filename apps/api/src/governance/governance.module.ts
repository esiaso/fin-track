import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { ArModule } from '../ar/ar.module';
import { ApModule } from '../ap/ap.module';
import { PayrollModule } from '../payroll/payroll.module';
import { DoctorsModule } from '../doctors/doctors.module';
import { CreditModule } from '../credit/credit.module';
import { GovernanceController } from './governance.controller';
import { StorageService } from './storage.service';
import { DocumentsService } from './documents.service';
import { ReconService } from './recon.service';
import { ComplianceService } from './compliance.service';

/** Increment 24: the reconciliation register, supporting documents and the compliance calendar. */
@Module({
  imports: [LedgerModule, ArModule, ApModule, PayrollModule, DoctorsModule, CreditModule],
  controllers: [GovernanceController],
  providers: [StorageService, DocumentsService, ReconService, ComplianceService],
  exports: [StorageService, DocumentsService, ReconService, ComplianceService],
})
export class GovernanceModule {}
