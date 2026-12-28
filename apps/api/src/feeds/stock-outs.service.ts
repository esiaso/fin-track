import { Injectable } from '@nestjs/common';
import { InboxEvent } from '@prisma/client';
import { completenessPct, Permission, StockOutMonthlyPayload } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { HandlerResult } from '../integration/handlers/handler';

/** SupplyTrack's monthly stock-out counts for essential items, per facility (Increment 26, KPI 8.3). */
@Injectable()
export class StockOutsService {
  constructor(private readonly prisma: PrismaService) {}

  async ingest(tx: Tx, ev: InboxEvent, f: { id: string; companyId: string }, p: StockOutMonthlyPayload): Promise<HandlerResult> {
    const version = ev.sourceVersion ?? 1;
    const key = { companyId_facilityId_period: { companyId: f.companyId, facilityId: f.id, period: p.period } };
    const existing = await tx.stockOutSummary.findUnique({ where: key });
    if (existing && existing.sourceVersion >= version) return { traces: [{ targetType: 'STOCK_OUT_SUMMARY', targetId: existing.id }] };
    const data = { requested: p.requested_items, incidents: p.stock_out_incidents, items: p.items, sourceVersion: version };
    const s = await tx.stockOutSummary.upsert({ where: key, update: data, create: { ...data, companyId: f.companyId, facilityId: f.id, period: p.period } });
    return { traces: [{ targetType: 'STOCK_OUT_SUMMARY', targetId: s.id }] };
  }

  /** The months received for a year, per facility, with the stock-out rate. */
  async list(user: AuthUser, companyId: string, year?: string, facilityId?: string) {
    assertScope(user, Permission.BUDGET_READ, companyId, facilityId);
    const y = year && /^\d{4}$/.test(year) ? year : new Date().toISOString().slice(0, 4);
    const [rows, facilities] = await Promise.all([
      this.prisma.stockOutSummary.findMany({ where: { companyId, period: { startsWith: `${y}-` }, ...(facilityId ? { facilityId } : {}) }, orderBy: [{ period: 'asc' }] }),
      this.prisma.facility.findMany({ where: { companyId }, select: { id: true, code: true } }),
    ]);
    const code = new Map(facilities.map((x) => [x.id, x.code]));
    return {
      year: y,
      months: rows.map((r) => ({
        period: r.period, facility: code.get(r.facilityId) ?? null, requested: r.requested, incidents: r.incidents,
        // the same arithmetic as completeness: incidents over requests, as a percentage
        rate: completenessPct(r.incidents, r.requested), items: r.items, version: r.sourceVersion,
      })),
    };
  }
}
