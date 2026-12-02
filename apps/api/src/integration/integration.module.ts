import { DynamicModule, Module, Provider } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { IntegrationController } from './integration.controller';
import { INBOX_DISPATCHER, InboxService } from './inbox.service';
import { EVENT_HANDLERS } from './handlers/handler';
import { BullInboxDispatcher } from './queue';
import { ApModule } from '../ap/ap.module';
import { SUPPLYTRACK_HANDLERS } from '../ap/supplytrack.handlers';
import { ArModule } from '../ar/ar.module';
import { CLINITRACK_HANDLERS } from '../ar/clinitrack.handlers';
import { PayrollModule } from '../payroll/payroll.module';
import { PEOPLETRACK_HANDLERS } from '../payroll/peopletrack.handlers';
import { BudgetsModule } from '../budgets/budgets.module';
import { BUDGET_HANDLERS } from '../budgets/supplytrack-budget.handlers';
import { TreasuryModule } from '../treasury/treasury.module';
import { TREASURY_HANDLERS } from '../treasury/cashier.handlers';
import { TariffModule } from '../tariff/tariff.module';
import { TARIFF_HANDLERS } from '../tariff/tariff.handlers';
import { FeedsModule } from '../feeds/feeds.module';
import { FEEDS_HANDLERS } from '../feeds/feeds.handlers';

const handlerClasses = [...CLINITRACK_HANDLERS, ...SUPPLYTRACK_HANDLERS, ...PEOPLETRACK_HANDLERS, ...BUDGET_HANDLERS, ...TREASURY_HANDLERS, ...TARIFF_HANDLERS, ...FEEDS_HANDLERS];

@Module({})
export class IntegrationModule {
  /** @param opts.queue false in tests: events are processed by calling InboxService.process directly. */
  static register(opts: { queue: boolean } = { queue: true }): DynamicModule {
    const providers: Provider[] = [
      { provide: EVENT_HANDLERS, useFactory: (...hs: unknown[]) => hs, inject: handlerClasses },
      InboxService,
    ];
    if (opts.queue) providers.push({ provide: INBOX_DISPATCHER, useClass: BullInboxDispatcher });
    return {
      module: IntegrationModule,
      imports: [LedgerModule, ApModule, ArModule, PayrollModule, BudgetsModule, TreasuryModule, TariffModule, FeedsModule],
      controllers: [IntegrationController],
      providers,
      exports: [InboxService],
    };
  }
}
