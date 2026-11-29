import { Injectable } from '@nestjs/common';
import { InboxEvent } from '@prisma/client';
import { RequisitionApprovedPayload } from '@fintrack/shared';
import { Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { EventHandler, HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { CommitmentsService } from './commitments.service';

/** supplytrack.requisition.approved: approved purchase requisition -> budget pre-commitment per line. */
@Injectable()
export class RequisitionApprovedHandler implements EventHandler {
  readonly eventType = 'supplytrack.requisition.approved';
  constructor(
    private readonly commitments: CommitmentsService,
    private readonly audit: AuditService,
  ) {}

  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const r = RequisitionApprovedPayload.safeParse(ev.payload);
    if (!r.success) throw new NonRetryableError(`Invalid payload: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    const p = r.data;
    const f = await tx.facility.findUnique({ where: { externalId: ev.facilityExtId }, include: { company: true } });
    if (!f) throw new NonRetryableError(`Unknown facility ${ev.facilityExtId}`);
    if (f.company.code !== p.company_code) throw new NonRetryableError(`Facility ${f.code} does not belong to company ${p.company_code}`);
    const ids = await this.commitments.upsertRequisition(tx, f.companyId, f.id, ev.sourceEntityId, p);
    await this.audit.record(tx, { action: 'REQUISITION_COMMITTED', entityType: 'requisition', entityId: ev.sourceEntityId, companyId: f.companyId, data: { number: p.requisition_number, status: p.status, lines: p.lines.length, version: ev.sourceVersion } });
    return { traces: ids.map((id) => ({ targetType: 'BUDGET_COMMITMENT', targetId: id })) };
  }
}

export const BUDGET_HANDLERS = [RequisitionApprovedHandler];
