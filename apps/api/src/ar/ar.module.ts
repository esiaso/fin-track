import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { TariffModule } from '../tariff/tariff.module';
import { ArController } from './ar.controller';
import { ReceivablesService } from './receivables.service';
import { ClaimsService } from './claims.service';
import { ReceiptsService } from './receipts.service';
import { CollectionsService } from './collections.service';
import { CLINITRACK_HANDLERS } from './clinitrack.handlers';
import { PayerImportsController } from './payer-imports.controller';
import { PayerImportsService } from './payer-imports.service';

@Module({
  imports: [LedgerModule, TariffModule],
  controllers: [ArController, PayerImportsController],
  providers: [ReceivablesService, ClaimsService, ReceiptsService, CollectionsService, PayerImportsService, ...CLINITRACK_HANDLERS],
  exports: [ReceivablesService, ClaimsService, ReceiptsService, CollectionsService, ...CLINITRACK_HANDLERS],
})
export class ArModule {}
