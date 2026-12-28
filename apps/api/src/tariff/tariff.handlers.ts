import { Injectable } from '@nestjs/common';
import { InboxEvent } from '@prisma/client';
import { SERVICE_UPSERTED_EVENT, ServiceUpsertedPayload } from '@fintrack/shared';
import { Tx } from '../prisma/prisma.service';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { DomainError } from '../common/errors';
import { EventHandler, HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { CatalogueService } from './catalogue.service';
import { PricesUpdatedHandler } from './price-sync.service';

/** clinitrack.service.upserted -> the chargemaster entry, without prices (those come in clinitrack.prices.updated). */
@Injectable()
export class ServiceUpsertedHandler implements EventHandler {
  readonly eventType = SERVICE_UPSERTED_EVENT;
  constructor(private readonly catalogue: CatalogueService) {}
  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const r = ServiceUpsertedPayload.safeParse(ev.payload);
    if (!r.success) throw new NonRetryableError(`Invalid payload: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    const f = await tx.facility.findUnique({ where: { externalId: ev.facilityExtId }, include: { company: true } });
    if (!f) throw new NonRetryableError(`Unknown facility ${ev.facilityExtId}`);
    if (f.company.code !== r.data.company_code) throw new NonRetryableError(`Facility ${f.code} does not belong to company ${r.data.company_code}`);
    const p = r.data;
    try {
      const s = await this.catalogue.upsertService(tx, f.companyId, {
        code: p.service_code, name: p.name, category: p.category, departmentCode: p.department_code ?? null, active: p.active,
        components: p.components?.map((c) => ({ serviceCode: c.service_code, quantity: c.quantity })),
      }, 'CLINITRACK', SYSTEM_ACTOR_ID);
      return { traces: [{ targetType: 'TRF_SERVICE', targetId: s.id }] };
    } catch (e) {
      if (e instanceof DomainError) throw new NonRetryableError(e.message);
      throw e;
    }
  }
}

export const TARIFF_HANDLERS = [ServiceUpsertedHandler, PricesUpdatedHandler];
