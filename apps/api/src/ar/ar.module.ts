import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { ArController } from './ar.controller';
import { ReceivablesService } from './receivables.service';
import { ClaimsService } from './claims.service';
import { ReceiptsService } from './receipts.service';
import { CollectionsService } from './collections.service';
import { CLINITRACK_HANDLERS } from './clinitrack.handlers';

@Module({
  imports: [LedgerModule],
  controllers: [ArController],
  providers: [ReceivablesService, ClaimsService, ReceiptsService, CollectionsService, ...CLINITRACK_HANDLERS],
  exports: [ReceivablesService, ClaimsService, ReceiptsService, CollectionsService, ...CLINITRACK_HANDLERS],
})
export class ArModule {}
