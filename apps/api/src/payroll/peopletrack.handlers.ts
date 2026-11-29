import { Injectable } from '@nestjs/common';
import { InboxEvent } from '@prisma/client';
import { PayeeUpdatedPayload, PayrollBatchApprovedPayload } from '@fintrack/shared';
import { z } from 'zod';
import { Tx } from '../prisma/prisma.service';
import { EventHandler, HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { PayrollBatchesService } from './batches.service';

function parse<T extends z.ZodTypeAny>(schema: T, ev: InboxEvent): z.infer<T> {
  const r = schema.safeParse(ev.payload);
  // Never echo payload values (payee accounts) into the error; paths and messages only.
  if (!r.success) throw new NonRetryableError(`Invalid payload: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`.slice(0, 1500));
  return r.data;
}

async function facility(tx: Tx, ev: InboxEvent, companyCode: string) {
  const f = await tx.facility.findUnique({ where: { externalId: ev.facilityExtId }, include: { company: true } });
  if (!f) throw new NonRetryableError(`Unknown facility ${ev.facilityExtId}`);
  if (f.company.code !== companyCode) throw new NonRetryableError(`Facility ${f.code} does not belong to company ${companyCode}`);
  return f;
}

/** peopletrack.payroll.approved -> validated payroll batch awaiting finance approval (posting happens on approval). */
@Injectable()
export class PayrollBatchApprovedHandler implements EventHandler {
  readonly eventType = 'peopletrack.payroll.approved';
  constructor(private readonly batches: PayrollBatchesService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const p = parse(PayrollBatchApprovedPayload, ev);
    return this.batches.ingestBatch(tx, ev, await facility(tx, ev, p.company_code), p);
  }
}

/** peopletrack.payee.updated -> encrypted payment destination for an employee. */
@Injectable()
export class PayeeUpdatedHandler implements EventHandler {
  readonly eventType = 'peopletrack.payee.updated';
  constructor(private readonly batches: PayrollBatchesService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const p = parse(PayeeUpdatedPayload, ev);
    return this.batches.ingestPayee(tx, ev, await facility(tx, ev, p.company_code), p);
  }
}

export const PEOPLETRACK_HANDLERS = [PayrollBatchApprovedHandler, PayeeUpdatedHandler];
