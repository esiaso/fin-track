import { Injectable } from '@nestjs/common';
import { InboxEvent } from '@prisma/client';
import { BILLING_SUMMARY_EVENT, BillingDailySummaryPayload, STOCK_OUT_EVENT, StockOutMonthlyPayload } from '@fintrack/shared';
import { z } from 'zod';
import { Tx } from '../prisma/prisma.service';
import { EventHandler, HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { BillingFeedService } from './billing-feed.service';
import { StockOutsService } from './stock-outs.service';

function parse<T extends z.ZodTypeAny>(schema: T, ev: InboxEvent): z.infer<T> {
  const r = schema.safeParse(ev.payload);
  if (!r.success) throw new NonRetryableError(`Invalid payload: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return r.data;
}

async function facility(tx: Tx, ev: InboxEvent, companyCode: string) {
  const f = await tx.facility.findUnique({ where: { externalId: ev.facilityExtId }, include: { company: true } });
  if (!f) throw new NonRetryableError(`Unknown facility ${ev.facilityExtId}`);
  if (f.company.code !== companyCode) throw new NonRetryableError(`Facility ${f.code} does not belong to company ${companyCode}`);
  return f;
}

/** clinitrack.billing.daily_summary -> rendered and billed per department, and the unbilled services. */
@Injectable()
export class BillingDailySummaryHandler implements EventHandler {
  readonly eventType = BILLING_SUMMARY_EVENT;
  constructor(private readonly billing: BillingFeedService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const p = parse(BillingDailySummaryPayload, ev);
    return this.billing.ingest(tx, ev, await facility(tx, ev, p.company_code), p);
  }
}

/** supplytrack.stock_out.monthly -> the month's stock-out count for essential items. */
@Injectable()
export class StockOutMonthlyHandler implements EventHandler {
  readonly eventType = STOCK_OUT_EVENT;
  constructor(private readonly stockOuts: StockOutsService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const p = parse(StockOutMonthlyPayload, ev);
    return this.stockOuts.ingest(tx, ev, await facility(tx, ev, p.company_code), p);
  }
}

export const FEEDS_HANDLERS = [BillingDailySummaryHandler, StockOutMonthlyHandler];
