import { Injectable } from '@nestjs/common';
import { InboxEvent } from '@prisma/client';
import {
  ClaimAdjudicatedPayload,
  ClaimStatusChangedPayload,
  ClaimSubmittedPayload,
  CliniTrackInvoiceCreditedPayload,
  CliniTrackInvoiceFinalizedPayload,
  PatientPaymentPayload,
} from '@fintrack/shared';
import { z } from 'zod';
import { Tx } from '../prisma/prisma.service';
import { EventHandler, HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { ReceivablesService } from './receivables.service';
import { ClaimsService } from './claims.service';
import { ReceiptsService } from './receipts.service';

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

/** clinitrack.invoice.finalized -> receivable items by party + revenue journal (replaces the Increment 1 GL-only consumer). */
@Injectable()
export class CliniTrackInvoiceFinalizedHandler implements EventHandler {
  readonly eventType = 'clinitrack.invoice.finalized';
  constructor(private readonly ar: ReceivablesService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const p = parse(CliniTrackInvoiceFinalizedPayload, ev);
    return this.ar.ingestInvoice(tx, ev, await facility(tx, ev, p.company_code), p);
  }
}

@Injectable()
export class CliniTrackInvoiceCreditedHandler implements EventHandler {
  readonly eventType = 'clinitrack.invoice.credited';
  constructor(private readonly ar: ReceivablesService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const p = parse(CliniTrackInvoiceCreditedPayload, ev);
    return this.ar.ingestCreditNote(tx, ev, await facility(tx, ev, p.company_code), p);
  }
}

@Injectable()
export class ClaimSubmittedHandler implements EventHandler {
  readonly eventType = 'clinitrack.claim.submitted';
  constructor(private readonly claims: ClaimsService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const p = parse(ClaimSubmittedPayload, ev);
    return this.claims.ingestSubmitted(tx, ev, await facility(tx, ev, p.company_code), p);
  }
}

@Injectable()
export class ClaimStatusChangedHandler implements EventHandler {
  readonly eventType = 'clinitrack.claim.status_changed';
  constructor(private readonly claims: ClaimsService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const p = parse(ClaimStatusChangedPayload, ev);
    return this.claims.ingestStatusChanged(tx, ev, await facility(tx, ev, p.company_code), p);
  }
}

@Injectable()
export class ClaimAdjudicatedHandler implements EventHandler {
  readonly eventType = 'clinitrack.claim.adjudicated';
  constructor(private readonly claims: ClaimsService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const p = parse(ClaimAdjudicatedPayload, ev);
    return this.claims.ingestAdjudicated(tx, ev, await facility(tx, ev, p.company_code), p);
  }
}

@Injectable()
export class PatientPaymentHandler implements EventHandler {
  readonly eventType = 'clinitrack.payment.received';
  constructor(private readonly receipts: ReceiptsService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const p = parse(PatientPaymentPayload, ev);
    return this.receipts.ingestPatientPayment(tx, ev, await facility(tx, ev, p.company_code), p);
  }
}

export const CLINITRACK_HANDLERS = [
  CliniTrackInvoiceFinalizedHandler,
  CliniTrackInvoiceCreditedHandler,
  ClaimSubmittedHandler,
  ClaimStatusChangedHandler,
  ClaimAdjudicatedHandler,
  PatientPaymentHandler,
];
