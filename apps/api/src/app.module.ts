import { DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { randomUUID } from 'crypto';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { AuditModule } from './audit/audit.module';
import { OutboxModule } from './outbox/outbox.module';
import { LedgerModule } from './ledger/ledger.module';
import { IntegrationModule } from './integration/integration.module';
import { ReportsModule } from './reports/reports.module';
import { HealthModule } from './health/health.module';
import { DoctorsModule } from './doctors/doctors.module';
import { BudgetsModule } from './budgets/budgets.module';
import { CashModule } from './cash/cash.module';
import { KpisModule } from './kpis/kpis.module';
import { FopModule } from './fop/fop.module';
import { CreditModule } from './credit/credit.module';
import { TreasuryCoreModule } from './treasury/treasury-core.module';
import { TreasuryModule } from './treasury/treasury.module';
import { PrivacyModule } from './privacy/privacy.module';
import { AccessModule } from './access/access.module';
import { AssetsModule } from './assets/assets.module';
import { GovernanceModule } from './governance/governance.module';
import { TariffModule } from './tariff/tariff.module';
import { FeedsModule } from './feeds/feeds.module';
import { BankingModule } from './banking/banking.module';
import { IntelligenceModule } from './intelligence/intelligence.module';
import { DomainExceptionFilter } from './common/domain-exception.filter';

@Module({})
export class AppModule {
  static register(opts: { queue: boolean } = { queue: true }): DynamicModule {
    return {
      module: AppModule,
      imports: [
        LoggerModule.forRoot({
          pinoHttp: {
            level: process.env.LOG_LEVEL ?? 'info',
            genReqId: (req) => (req.headers['x-correlation-id'] as string) ?? randomUUID(),
            // Never log bodies (PII / payroll) or auth headers.
            redact: ['req.headers.authorization', 'req.headers["x-fintrack-signature"]', 'req.body'],
            autoLogging: process.env.NODE_ENV !== 'test',
          },
        }),
        PrismaModule,
        AuthModule,
        AuditModule,
        OutboxModule,
        TreasuryCoreModule,
        LedgerModule,
        IntegrationModule.register(opts),
        ReportsModule,
        DoctorsModule,
        BudgetsModule,
        CashModule,
        KpisModule,
        FopModule,
        CreditModule,
        GovernanceModule,
        TariffModule,
        FeedsModule,
        BankingModule,
        TreasuryModule,
        PrivacyModule,
        AccessModule,
        AssetsModule,
        IntelligenceModule,
        HealthModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: DomainExceptionFilter }],
    };
  }
}
