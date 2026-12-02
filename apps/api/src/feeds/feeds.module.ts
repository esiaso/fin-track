import { Module } from '@nestjs/common';
import { FeedsController } from './feeds.controller';
import { BillingFeedService } from './billing-feed.service';
import { TimeBarService } from './time-bar.service';
import { StockOutsService } from './stock-outs.service';
import { FEEDS_HANDLERS } from './feeds.handlers';

/** Increment 26: the daily billing summary, unbilled services, claims time bar and SupplyTrack stock-outs. */
@Module({
  controllers: [FeedsController],
  providers: [BillingFeedService, TimeBarService, StockOutsService, ...FEEDS_HANDLERS],
  exports: [BillingFeedService, TimeBarService, StockOutsService, ...FEEDS_HANDLERS],
})
export class FeedsModule {}
