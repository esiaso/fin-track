import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { checkPrice, d, Permission, PriceCheck, resolvePrice, TARIFF_EXCEPTION_STATUSES } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { RulesService } from '../treasury/rules.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { CatalogueService } from './catalogue.service';

const iso = (x: Date) => x.toISOString().slice(0, 10);
/** The results that go to the exception list; MATCH and NOT_CHECKABLE do not. */
export const EXCEPTION_RESULTS: PriceCheck[] = ['ABOVE_TARIFF', 'BELOW_TARIFF', 'NO_TARIFF', 'UNKNOWN_SERVICE'];
/** The results that count as tariff-related billing errors (KPI 6.3). */
export const BILLING_ERROR_RESULTS: PriceCheck[] = ['ABOVE_TARIFF', 'BELOW_TARIFF'];

export interface CheckedInvoice { id: string; companyId: string; facilityId: string; invoiceNumber: string; invoiceDate: Date; currency: string; payerId: string | null; schemeCode: string | null; sourceEntityId: string }
export interface CheckedLine { id: string; serviceCode: string | null; quantity: Prisma.Decimal | null; unitPrice: Prisma.Decimal | null; amount: Prisma.Decimal }

/**
 * The post-update check (Increment 25): every CliniTrack invoice line that carries a service code, quantity and unit
 * price is compared with the approved price for its payer, scheme and invoice date when the invoice arrives. Lines that
 * differ go to the exception list the same day; they are flagged only, never credited automatically (question 5).
 */
@Injectable()
export class PriceCheckService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly rules: RulesService, private readonly catalogue: CatalogueService) {}

  /** Runs inside the invoice ingestion transaction. Returns how many lines were checked and how many were flagged. */
  async check(tx: Tx, inv: CheckedInvoice, lines: CheckedLine[]) {
    // A later version replaces the earlier one: its open exceptions are settled by the new version.
    await tx.trfPriceException.updateMany({
      where: { companyId: inv.companyId, status: 'OPEN', invoiceId: { not: inv.id }, invoiceNumber: inv.invoiceNumber },
      data: { status: 'CORRECTED', resolution: 'Replaced by a later version of the invoice', resolvedAt: new Date() },
    });
    const date = iso(inv.invoiceDate);
    const codes = [...new Set(lines.map((l) => l.serviceCode).filter((x): x is string => !!x))];
    if (!codes.length) return { checked: 0, flagged: 0 };
    const services = new Map((await tx.trfService.findMany({ where: { companyId: inv.companyId, code: { in: codes } }, select: { id: true, code: true } })).map((s) => [s.code, s.id]));
    const prices = await this.catalogue.priceViews(tx, inv.companyId, [...services.values()]);
    const tolerance = (await this.rules.value(tx, inv.companyId, 'TARIFF_PRICE_TOLERANCE', null, date)).toString();
    let checked = 0;
    let flagged = 0;
    for (const l of lines) {
      if (!l.serviceCode) continue;
      const billed = { unitPrice: l.unitPrice?.toString() ?? null, quantity: l.quantity?.toString() ?? null, amount: l.amount.toString() };
      const serviceId = services.get(l.serviceCode);
      let result: PriceCheck;
      let tariff: string | null = null;
      let difference: string | null = null;
      if (billed.unitPrice == null || billed.quantity == null) result = 'NOT_CHECKABLE';
      else if (!serviceId) result = 'UNKNOWN_SERVICE';
      else {
        const own = (prices.get(serviceId) ?? []).filter((p) => p.currency === inv.currency.toUpperCase());
        tariff = resolvePrice(own, { payerId: inv.payerId, schemeCode: inv.schemeCode, date })?.unitPrice ?? null;
        ({ result, difference } = checkPrice(billed, tariff, tolerance));
      }
      if (result === 'NOT_CHECKABLE') continue;
      checked++;
      if (!EXCEPTION_RESULTS.includes(result)) continue;
      flagged++;
      await tx.trfPriceException.create({
        data: {
          companyId: inv.companyId, facilityId: inv.facilityId, invoiceId: inv.id, invoiceLineId: l.id, invoiceNumber: inv.invoiceNumber, invoiceDate: inv.invoiceDate,
          serviceCode: l.serviceCode, payerId: inv.payerId, schemeCode: inv.schemeCode, quantity: billed.quantity!, billedPrice: billed.unitPrice!, tariffPrice: tariff, difference, result,
        },
      });
    }
    return { checked, flagged };
  }

  async list(user: AuthUser, companyId: string, q: { status?: string; result?: string; from?: string; to?: string; facilityId?: string } = {}) {
    assertScope(user, Permission.TARIFF_READ, companyId, q.facilityId);
    const where: Prisma.TrfPriceExceptionWhereInput = { companyId };
    if (q.status) where.status = q.status;
    if (q.result) where.result = q.result;
    if (q.facilityId) where.facilityId = q.facilityId;
    if (q.from || q.to) where.invoiceDate = { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lte: new Date(q.to) } : {}) };
    const rows = await this.prisma.trfPriceException.findMany({ where, orderBy: [{ invoiceDate: 'desc' }, { invoiceNumber: 'asc' }], take: 1000 });
    const [payers, services, facilities] = await Promise.all([
      this.catalogue.payerCodes(companyId),
      this.prisma.trfService.findMany({ where: { companyId, code: { in: [...new Set(rows.map((r) => r.serviceCode))] } }, select: { code: true, name: true } }),
      this.prisma.facility.findMany({ where: { companyId }, select: { id: true, code: true } }),
    ]);
    const svc = new Map(services.map((s) => [s.code, s.name]));
    const fac = new Map(facilities.map((f) => [f.id, f.code]));
    const names = await this.catalogue.names(rows.map((r) => r.resolvedBy));
    const open = rows.filter((r) => r.status === 'OPEN');
    return {
      canManage: hasScopedPermission(user, Permission.TARIFF_MANAGE, companyId),
      summary: {
        open: open.length,
        above: open.filter((r) => r.result === 'ABOVE_TARIFF').length,
        below: open.filter((r) => r.result === 'BELOW_TARIFF').length,
        noTariff: open.filter((r) => r.result === 'NO_TARIFF' || r.result === 'UNKNOWN_SERVICE').length,
        netDifference: open.reduce((a, r) => (r.difference ? a.plus(d(r.difference.toString()).times(r.quantity.toString())) : a), d(0)).toFixed(2),
      },
      exceptions: rows.map((r) => ({
        id: r.id, invoiceId: r.invoiceId, invoiceNumber: r.invoiceNumber, invoiceDate: iso(r.invoiceDate), facility: fac.get(r.facilityId) ?? null,
        serviceCode: r.serviceCode, serviceName: svc.get(r.serviceCode) ?? null, payer: r.payerId ? payers.get(r.payerId) ?? null : null, schemeCode: r.schemeCode,
        quantity: r.quantity.toString(), billedPrice: r.billedPrice.toFixed(2), tariffPrice: r.tariffPrice?.toFixed(2) ?? null, difference: r.difference?.toFixed(2) ?? null,
        lineDifference: r.difference ? d(r.difference.toString()).times(r.quantity.toString()).toFixed(2) : null,
        result: r.result, status: r.status, createdAt: r.createdAt, resolvedBy: r.resolvedBy ? names.get(r.resolvedBy) ?? r.resolvedBy : null, resolvedAt: r.resolvedAt, resolution: r.resolution,
      })),
    };
  }

  /** CORRECTED: billing fixed it (credit note or new version in CliniTrack). ACCEPTED: the difference stands, with a reason. */
  async resolve(user: AuthUser, id: string, x: { status: string; resolution: string }) {
    const r = await this.prisma.trfPriceException.findUnique({ where: { id } });
    if (!r) throw NotFound('Price exception', id);
    assertScope(user, Permission.TARIFF_MANAGE, r.companyId, r.facilityId);
    if (r.status !== 'OPEN') throw new DomainError('INVALID_STATUS', 'This exception is already settled', 409);
    if (!(TARIFF_EXCEPTION_STATUSES as readonly string[]).includes(x.status) || x.status === 'OPEN') throw new DomainError('VALIDATION', 'Settle as CORRECTED or ACCEPTED', 422);
    if (!x.resolution?.trim()) throw new DomainError('VALIDATION', 'Say how it was settled', 422);
    return this.prisma.tx(async (tx) => {
      await tx.trfPriceException.update({ where: { id }, data: { status: x.status, resolution: x.resolution.trim(), resolvedBy: user.id, resolvedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_EXCEPTION_SETTLED', entityType: 'trf_price_exception', entityId: id, companyId: r.companyId, data: { invoiceNumber: r.invoiceNumber, serviceCode: r.serviceCode, status: x.status, resolution: x.resolution } });
      return { id, status: x.status };
    });
  }
}
