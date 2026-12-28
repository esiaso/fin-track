import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Worker } from 'bullmq';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { INBOX_DISPATCHER, InboxDispatcher, InboxService } from './integration/inbox.service';
import { BullOutboundPublisher, INBOX_QUEUE, redisConnection } from './integration/queue';
import { OutboxService } from './outbox/outbox.service';
import { inboxProcessed } from './health/metrics';
import { CollectionsService } from './ar/collections.service';
import { PrismaService } from './prisma/prisma.service';
import { assertPiiKey } from './common/pii';
import { DoctorEntitlementsService } from './doctors/entitlements.service';
import { SYSTEM_ACTOR_ID } from './common/system-actor';
import { PacksService } from './reports/packs.service';
import { PrivacyService } from './privacy/privacy.service';
import { FopService } from './fop/fop.service';
import { CreditService } from './credit/credit.service';
import { LettersService } from './credit/letters.service';
import { PlansService } from './credit/plans.service';
import { SnapshotsService } from './treasury/snapshots.service';
import { ComplianceService } from './governance/compliance.service';
import { TariffReviewsService } from './tariff/reviews.service';
import { TariffSyncService } from './tariff/price-sync.service';
import { BankingService } from './banking/banking.service';
import { RunsService } from './intelligence/runs.service';

@Module({ providers: [BullOutboundPublisher] })
class WorkerExtras {}

/**
 * Background worker: consumes the inbox queue, sweeps stuck/retry-due inbox rows, relays the outbox and
 * re-evaluates promises to pay (hourly), so broken promises surface even if nobody opens the collections page,
 * syncs doctor fee entitlements from matched collections (hourly), produces scheduled management packs (every minute)
 * evaluates payer credit status and payment plans (hourly), produces dunning letters (daily), freezes the weekly cash forecast snapshot,
 * extends the compliance calendar and emails licence renewal reminders (every 6 hours), applies the data retention policy (daily) and freezes finance operations KPI results for ended periods (at start-up, then every 6 hours), follows bank transfers to their results (every 5 minutes), and runs finance intelligence analyses (daily, and when someone asks).
 * Run N replicas safely: claims use FOR UPDATE SKIP LOCKED and per-entity advisory locks.
 */
async function main() {
  assertPiiKey();
  const app = await NestFactory.createApplicationContext(
    { module: class WorkerRoot {}, imports: [AppModule.register({ queue: true }), WorkerExtras] } as never,
    { bufferLogs: true },
  );
  const log = app.get(Logger);
  app.useLogger(log);
  app.enableShutdownHooks();
  const inbox = app.get(InboxService);
  const outbox = app.get(OutboxService);
  const publisher = app.get(BullOutboundPublisher);
  const dispatcher = app.get<InboxDispatcher>(INBOX_DISPATCHER, { strict: false });

  const worker = new Worker(
    INBOX_QUEUE,
    async (job) => {
      const status = await inbox.process(job.data.inboxId);
      inboxProcessed.inc({ event_type: job.name, outcome: status });
      return status;
    },
    { connection: redisConnection(), concurrency: Number(process.env.INBOX_CONCURRENCY ?? 8) },
  );

  const sweep = setInterval(async () => {
    try {
      for (const id of await inbox.dueForRetry()) await dispatcher.dispatch(id);
      while ((await outbox.relayBatch(publisher)) > 0) {
        /* drain */
      }
    } catch (err) {
      log.error(err);
    }
  }, Number(process.env.SWEEP_INTERVAL_MS ?? 5000));

  const collections = app.get(CollectionsService);
  const prisma = app.get(PrismaService);
  const promiseSweep = setInterval(async () => {
    try {
      const today = new Date().toISOString().slice(0, 10);
      for (const c of await prisma.company.findMany({ where: { active: true }, select: { id: true } })) await collections.evaluatePromisesInternal(c.id, today);
    } catch (err) {
      log.error(err);
    }
  }, Number(process.env.PROMISE_SWEEP_INTERVAL_MS ?? 3_600_000));

  // Doctor fee entitlements follow matched collections; a failed company (e.g. closed period) does not block others.
  const doctorFees = app.get(DoctorEntitlementsService);
  const doctorSweep = setInterval(async () => {
    for (const c of await prisma.company.findMany({ where: { active: true }, select: { id: true } }).catch(() => [])) {
      try {
        await doctorFees.syncInternal(SYSTEM_ACTOR_ID, c.id);
      } catch (err) {
        log.error(err);
      }
    }
  }, Number(process.env.DOCTOR_FEE_SYNC_INTERVAL_MS ?? 3_600_000));

  // Scheduled management packs: each due slot is claimed once (SKIP LOCKED + a unique slot per format).
  const packs = app.get(PacksService);
  let packsBusy = false;
  const packSweep = setInterval(async () => {
    if (packsBusy) return;
    packsBusy = true;
    try {
      for (const r of await packs.runDueSchedules()) if (r.error) log.warn(`report schedule ${r.scheduleId}: ${r.error}`);
    } catch (err) {
      log.error(err);
    } finally {
      packsBusy = false;
    }
  }, Number(process.env.REPORT_SWEEP_INTERVAL_MS ?? 60_000));

  // Retention (Kenya DPA): redact personal fields in old raw events, purge old pack files and access-log rows,
  // count financial records past their period. Legal holds are honoured; runs are serialised by an advisory lock.
  const privacy = app.get(PrivacyService);
  const retentionSweep = setInterval(() => {
    privacy.runScheduled().catch((err) => log.error(err));
  }, Number(process.env.DP_RETENTION_INTERVAL_MS ?? 86_400_000));

  // Finance operations KPIs: freeze results for periods past their grace days. Frozen rows are unique per
  // KPI/scope/period and inserted with skipDuplicates, so replicas running this at the same time are harmless.
  const fop = app.get(FopService);
  fop.freezeAll().catch((err) => log.error(err));
  const fopSweep = setInterval(() => {
    fop.freezeAll().catch((err) => log.error(err));
  }, Number(process.env.FOP_FREEZE_INTERVAL_MS ?? 21_600_000));

  // Credit control: account status and payment plans hourly (status changes go to CliniTrack through the outbox);
  // statements and dunning letters produced daily, waiting for a person to send or print them.
  const credit = app.get(CreditService);
  const plans = app.get(PlansService);
  const creditSweep = setInterval(() => {
    plans.evaluateAll().then(() => credit.evaluateAll()).catch((err) => log.error(err));
  }, Number(process.env.CREDIT_SWEEP_INTERVAL_MS ?? 3_600_000));
  const letters = app.get(LettersService);
  const dunningSweep = setInterval(() => {
    letters.runAll().catch((err) => log.error(err));
  }, Number(process.env.DUNNING_INTERVAL_MS ?? 86_400_000));

  // Treasury: freeze this week's 13-week cash forecast for every company (once per week; later runs do nothing).
  const snapshots = app.get(SnapshotsService);
  const snapshotSweep = setInterval(() => {
    snapshots.freezeAll().catch((err) => log.error(err));
  }, Number(process.env.FORECAST_SNAPSHOT_INTERVAL_MS ?? 21_600_000));

  // Compliance calendar: create due items a year ahead and send licence renewal reminders (once per licence and stage).
  const compliance = app.get(ComplianceService);
  compliance.sweep().catch((err) => log.error(err));
  const complianceSweep = setInterval(() => {
    compliance.sweep().catch((err) => log.error(err));
  }, Number(process.env.COMPLIANCE_SWEEP_INTERVAL_MS ?? 21_600_000));

  // Tariff reviews: lay out each department's review dates to the end of next year.
  const tariffReviews = app.get(TariffReviewsService);
  tariffReviews.sweep().catch((err) => log.error(err));
  const tariffSweep = setInterval(() => {
    tariffReviews.sweep().catch((err) => log.error(err));
  }, Number(process.env.TARIFF_SWEEP_INTERVAL_MS ?? 86_400_000));

  // Price changes the Tariff Committee approved go to CliniTrack, which owns the price list, until it answers.
  const tariffSync = app.get(TariffSyncService);
  let pricesBusy = false;
  const priceSweep = setInterval(async () => {
    if (pricesBusy) return;
    pricesBusy = true;
    await tariffSync.sweep().catch((err) => log.error(err));
    pricesBusy = false;
  }, Number(process.env.PRICE_SEND_INTERVAL_MS ?? 30_000));

  // Banking: ask the bank about transfers still out and apply finished ones to their runs (also retries any whose
  // posting failed, e.g. in a closed period). M-PESA results arrive by callback; this only applies them if needed.
  const banking = app.get(BankingService);
  let bankBusy = false;
  const bankSweep = setInterval(async () => {
    if (bankBusy) return;
    bankBusy = true;
    await banking.sweep().catch((err) => log.error(err));
    bankBusy = false;
  }, Number(process.env.BANK_SWEEP_INTERVAL_MS ?? 300_000));

  // Finance intelligence: queue each company's daily analysis, and run whatever is queued.
  const intelligence = app.get(RunsService);
  let analysisBusy = false;
  const intelligenceSweep = setInterval(async () => {
    if (analysisBusy) return;
    analysisBusy = true;
    await intelligence.schedule().then(() => intelligence.processQueue()).catch((err) => log.error(err));
    analysisBusy = false;
  }, Number(process.env.INTELLIGENCE_SWEEP_INTERVAL_MS ?? 15_000));

  const stop = async () => {
    clearInterval(intelligenceSweep);
    clearInterval(bankSweep);
    clearInterval(priceSweep);
    clearInterval(tariffSweep);
    clearInterval(complianceSweep);
    clearInterval(snapshotSweep);
    clearInterval(creditSweep);
    clearInterval(dunningSweep);
    clearInterval(fopSweep);
    clearInterval(retentionSweep);
    clearInterval(packSweep);
    clearInterval(sweep);
    clearInterval(promiseSweep);
    clearInterval(doctorSweep);
    await worker.close();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
main();
