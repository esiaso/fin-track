import { Injectable } from '@nestjs/common';
import { InboxEvent } from '@prisma/client';
import { CASHIER_SESSION_EVENT, CashierSessionClosedPayload } from '@fintrack/shared';
import { Tx } from '../prisma/prisma.service';
import { EventHandler, HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { CashierService } from './cashier.service';

/** clinitrack.cashier_session.closed -> a cashier session to balance against receipts and the till statement. */
@Injectable()
export class CashierSessionClosedHandler implements EventHandler {
  readonly eventType = CASHIER_SESSION_EVENT;
  constructor(private readonly cashier: CashierService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const r = CashierSessionClosedPayload.safeParse(ev.payload);
    if (!r.success) throw new NonRetryableError(`Invalid payload: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    const f = await tx.facility.findUnique({ where: { externalId: ev.facilityExtId }, include: { company: true } });
    if (!f) throw new NonRetryableError(`Unknown facility ${ev.facilityExtId}`);
    if (f.company.code !== r.data.company_code) throw new NonRetryableError(`Facility ${f.code} does not belong to company ${r.data.company_code}`);
    return this.cashier.ingest(tx, ev, f, r.data);
  }
}

export const TREASURY_HANDLERS = [CashierSessionClosedHandler];
