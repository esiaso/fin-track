import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { AssetsController } from './assets.controller';
import { AssetsService } from './assets.service';
import { DepreciationService } from './depreciation.service';

@Module({
  imports: [LedgerModule],
  controllers: [AssetsController],
  providers: [AssetsService, DepreciationService],
  exports: [AssetsService, DepreciationService],
})
export class AssetsModule {}
