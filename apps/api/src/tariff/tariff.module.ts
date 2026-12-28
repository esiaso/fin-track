import { Module } from '@nestjs/common';
import { TariffController } from './tariff.controller';
import { CatalogueService } from './catalogue.service';
import { TariffChangesService } from './changes.service';
import { TariffReviewsService } from './reviews.service';
import { PriceCheckService } from './price-check.service';
import { TariffSyncService } from './price-sync.service';
import { TARIFF_HANDLERS } from './tariff.handlers';

/** Increment 25: tariff governance. ArModule imports it for the billed price check on CliniTrack invoices. */
@Module({
  controllers: [TariffController],
  providers: [CatalogueService, TariffChangesService, TariffReviewsService, PriceCheckService, TariffSyncService, ...TARIFF_HANDLERS],
  exports: [CatalogueService, TariffChangesService, TariffReviewsService, PriceCheckService, TariffSyncService, ...TARIFF_HANDLERS],
})
export class TariffModule {}
