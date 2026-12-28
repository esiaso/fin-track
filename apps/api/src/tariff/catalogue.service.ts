import { Injectable } from '@nestjs/common';
import { Prisma, TariffSource } from '@prisma/client';
import { Permission, priceKey, resolvePrice, SERVICE_CATEGORIES, ServiceCategory } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { DomainError, Forbidden, NotFound } from '../common/errors';
import { readCells } from '../common/cells';

const iso = (x: Date) => x.toISOString().slice(0, 10);
export const today = () => new Date().toISOString().slice(0, 10);
const CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

export interface ServiceInput { code: string; name: string; category: string; departmentCode?: string | null; active?: boolean; components?: { serviceCode: string; quantity: string }[] }
/** The version in force on a date, from one payer and scheme's versions; null when there is none or the price has ended. */
function currentOf(rows: PriceView[], date: string): PriceView | null {
  const r = rows.filter((p) => p.effectiveFrom <= date).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  return r && !r.ended ? r : null;
}

export interface PriceView { id: string; payerId: string | null; schemeCode: string | null; currency: string; effectiveFrom: string; unitPrice: string; ended: boolean; source: string; changeRequestId: string | null }

/**
 * The chargemaster, approved prices, item costs and staff cost rates (Increment 25). Services come from CliniTrack
 * or a go-live import; prices from CliniTrack's price list (price-sync.service.ts) and approved change requests
 * (TariffChangesService).
 */
@Injectable()
export class CatalogueService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  // ───────────── services ─────────────

  async services(user: AuthUser, companyId: string, q: { search?: string; category?: string; active?: string } = {}) {
    assertScope(user, Permission.TARIFF_READ, companyId);
    const where: Prisma.TrfServiceWhereInput = { companyId };
    if (q.category) where.category = q.category;
    if (q.active === 'true' || q.active === 'false') where.active = q.active === 'true';
    if (q.search) where.OR = [{ code: { contains: q.search, mode: 'insensitive' } }, { name: { contains: q.search, mode: 'insensitive' } }];
    const rows = await this.prisma.trfService.findMany({ where, orderBy: { code: 'asc' }, take: 2000 });
    const prices = await this.priceViews(this.prisma, companyId, rows.map((r) => r.id));
    const payers = await this.payerCodes(companyId);
    const now = today();
    const base = (await this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } })).baseCurrency;
    return {
      canManage: hasScopedPermission(user, Permission.TARIFF_MANAGE, companyId),
      currency: base,
      services: rows.map((s) => {
        const own = prices.get(s.id) ?? [];
        const cash = resolvePrice(own.filter((p) => p.currency === base), { payerId: null, schemeCode: null, date: now });
        const upcoming = own.filter((p) => p.effectiveFrom > now).sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))[0] ?? null;
        const inForce = [...new Set(own.map((p) => priceKey(p.payerId, p.schemeCode)))].filter((k) => currentOf(own.filter((p) => priceKey(p.payerId, p.schemeCode) === k), now));
        return {
          id: s.id, code: s.code, name: s.name, category: s.category, departmentCode: s.departmentCode, active: s.active, source: s.source,
          cashPrice: cash?.unitPrice ?? null, priceCount: inForce.length, priced: inForce.length > 0,
          next: upcoming ? { effectiveFrom: upcoming.effectiveFrom, unitPrice: upcoming.ended ? null : upcoming.unitPrice, payer: upcoming.payerId ? payers.get(upcoming.payerId) ?? null : null } : null,
        };
      }),
    };
  }

  async service(user: AuthUser, id: string) {
    const s = await this.prisma.trfService.findUnique({ where: { id }, include: { components: { orderBy: { serviceCode: 'asc' } } } });
    if (!s) throw NotFound('Service', id);
    assertScope(user, Permission.TARIFF_READ, s.companyId);
    const prices = (await this.priceViews(this.prisma, s.companyId, [s.id])).get(s.id) ?? [];
    const payers = await this.payerCodes(s.companyId);
    const requests = new Map((await this.prisma.trfChangeRequest.findMany({ where: { id: { in: [...new Set(prices.map((p) => p.changeRequestId).filter((x): x is string => !!x))] } }, select: { id: true, requestNo: true } })).map((r) => [r.id, r.requestNo]));
    const now = today();
    const keys = [...new Set(prices.map((p) => priceKey(p.payerId, p.schemeCode)))];
    return {
      id: s.id, code: s.code, name: s.name, category: s.category, departmentCode: s.departmentCode, active: s.active, source: s.source,
      components: s.components.map((c) => ({ serviceCode: c.serviceCode, quantity: c.quantity.toString() })),
      prices: keys.map((k) => {
        const rows = prices.filter((p) => priceKey(p.payerId, p.schemeCode) === k).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
        const inForce = rows.find((r) => r.effectiveFrom <= now) ?? null;
        const current = inForce?.ended ? null : inForce;
        return {
          payer: rows[0].payerId ? payers.get(rows[0].payerId) ?? null : null, schemeCode: rows[0].schemeCode,
          current: current ? { unitPrice: current.unitPrice, currency: current.currency, effectiveFrom: current.effectiveFrom } : null,
          history: rows.map((r) => ({ unitPrice: r.ended ? null : r.unitPrice, currency: r.currency, effectiveFrom: r.effectiveFrom, source: r.source, requestNo: r.changeRequestId ? requests.get(r.changeRequestId) ?? null : null, inForce: r === inForce, future: r.effectiveFrom > now })),
        };
      }),
    };
  }

  /** Adds or updates a chargemaster service. Used by the CliniTrack event, the import and the screen. */
  async upsertService(tx: Tx, companyId: string, x: ServiceInput, source: TariffSource, actorId: string) {
    if (!CODE.test(x.code)) throw new DomainError('VALIDATION', `${x.code}: service codes are letters, digits, dot, dash or underscore`, 422);
    if (!SERVICE_CATEGORIES.includes(x.category as ServiceCategory)) throw new DomainError('VALIDATION', `${x.code}: unknown category ${x.category}`, 422);
    if (!x.name?.trim()) throw new DomainError('VALIDATION', `${x.code}: a name is needed`, 422);
    const before = await tx.trfService.findUnique({ where: { companyId_code: { companyId, code: x.code } } });
    const data = { name: x.name.trim(), category: x.category, departmentCode: x.departmentCode ?? null, active: x.active ?? true };
    const s = before
      ? await tx.trfService.update({ where: { id: before.id }, data: { ...data, source: before.source === 'CLINITRACK' ? before.source : source } })
      : await tx.trfService.create({ data: { companyId, code: x.code, ...data, source } });
    if (x.components) {
      if (x.category !== 'PACKAGE' && x.components.length) throw new DomainError('VALIDATION', `${x.code}: only a package lists components`, 422);
      await tx.trfPackageComponent.deleteMany({ where: { packageId: s.id } });
      for (const c of x.components) await tx.trfPackageComponent.create({ data: { packageId: s.id, serviceCode: c.serviceCode, quantity: c.quantity } });
    }
    const changed = !before || before.name !== data.name || before.category !== data.category || before.departmentCode !== data.departmentCode || before.active !== data.active;
    if (changed) await this.audit.record(tx, { actorId, action: before ? 'TARIFF_SERVICE_UPDATED' : 'TARIFF_SERVICE_ADDED', entityType: 'trf_service', entityId: s.id, companyId, data: { code: s.code, source, ...data } });
    return s;
  }

  async saveService(user: AuthUser, companyId: string, x: ServiceInput) {
    assertScope(user, Permission.TARIFF_MANAGE, companyId);
    return this.prisma.tx((tx) => this.upsertService(tx, companyId, x, 'MANUAL', user.id));
  }

  /** Go-live import of the chargemaster: every row is checked first, then all are saved together. */
  async importServices(user: AuthUser, companyId: string, rows: ServiceInput[]) {
    assertScope(user, Permission.TARIFF_MANAGE, companyId);
    const errors: string[] = [];
    const seen = new Set<string>();
    rows.forEach((r, i) => {
      if (!CODE.test(r.code ?? '')) errors.push(`Row ${i + 2}: code "${r.code ?? ''}" is not valid`);
      else if (seen.has(r.code)) errors.push(`Row ${i + 2}: ${r.code} appears twice`);
      seen.add(r.code);
      if (!r.name?.trim()) errors.push(`Row ${i + 2}: name is missing`);
      if (!SERVICE_CATEGORIES.includes(r.category as ServiceCategory)) errors.push(`Row ${i + 2}: category "${r.category ?? ''}" is not one of ${SERVICE_CATEGORIES.join(', ')}`);
    });
    if (errors.length) throw new DomainError('IMPORT_INVALID', `${errors.length} row(s) need fixing; nothing was imported`, 422, { errors: errors.slice(0, 50) });
    return this.prisma.tx(async (tx) => {
      let added = 0;
      for (const r of rows) {
        const existed = await tx.trfService.findUnique({ where: { companyId_code: { companyId, code: r.code } }, select: { id: true } });
        await this.upsertService(tx, companyId, r, 'IMPORT', user.id);
        if (!existed) added++;
      }
      return { rows: rows.length, added, updated: rows.length - added };
    });
  }

  /**
   * Reads a chargemaster or item cost file (CSV or .xlsx, first sheet, header row first) and imports it. Columns are
   * matched by header name, in any order; see IMPORT_COLUMNS.
   */
  async importFile(user: AuthUser, x: { companyId: string; kind: 'SERVICES' | 'ITEM_COSTS'; fileName: string; content: string }) {
    assertScope(user, Permission.TARIFF_MANAGE, x.companyId);
    const buf = Buffer.from(x.content, 'base64');
    if (buf.length > 5 * 1024 * 1024) throw new DomainError('INVALID_FILE', 'The file is larger than 5 MB', 422);
    const { cells } = await readCells(x.fileName, buf);
    const rows = cells.filter((r) => r.some((c) => c.trim()));
    if (rows.length < 2) throw new DomainError('INVALID_FILE', 'The file has a header row but no data', 422);
    const head = rows[0].map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
    const cols = IMPORT_COLUMNS[x.kind];
    const missing = cols.filter((c) => c.required && !head.includes(c.key)).map((c) => c.key);
    if (missing.length) throw new DomainError('INVALID_FILE', `Missing column(s): ${missing.join(', ')}`, 422);
    const get = (r: string[], k: string) => (head.indexOf(k) >= 0 ? (r[head.indexOf(k)] ?? '').trim() : '');
    const data = rows.slice(1);
    if (x.kind === 'ITEM_COSTS') {
      return this.addItemCosts(user, x.companyId, data.map((r) => ({ itemCode: get(r, 'item_code'), name: get(r, 'name'), unit: get(r, 'unit'), unitCost: get(r, 'unit_cost').replace(/,/g, ''), effectiveFrom: get(r, 'effective_from') || undefined })));
    }
    const errors: string[] = [];
    const parsed: ServiceInput[] = data.map((r, i) => {
      const comps = get(r, 'components');
      const active = get(r, 'active').toLowerCase();
      const components = comps
        ? comps.split(/[;\n]/).map((c) => c.trim()).filter(Boolean).map((c) => {
            const [code, qty = '1'] = c.split(':').map((t) => t.trim());
            if (!CODE.test(code) || !/^\d{1,12}(\.\d{1,4})?$/.test(qty)) errors.push(`Row ${i + 2}: component "${c}" should look like CODE:quantity`);
            return { serviceCode: code, quantity: qty };
          })
        : undefined;
      return { code: get(r, 'code'), name: get(r, 'name'), category: get(r, 'category').toUpperCase(), departmentCode: get(r, 'department_code') || null, active: active ? !['no', 'n', 'false', '0', 'inactive'].includes(active) : true, components };
    });
    if (errors.length) throw new DomainError('IMPORT_INVALID', `${errors.length} row(s) need fixing; nothing was imported`, 422, { errors: errors.slice(0, 50) });
    return this.importServices(user, x.companyId, parsed);
  }

  // ───────────── prices ─────────────

  /** Price versions by service, by start date; of versions with the same start date the newest comes first and applies. */
  async priceViews(db: Tx | PrismaService, companyId: string, serviceIds?: string[]) {
    const rows = await db.trfPrice.findMany({ where: { companyId, ...(serviceIds ? { serviceId: { in: serviceIds } } : {}) }, orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'desc' }] });
    const out = new Map<string, PriceView[]>();
    for (const r of rows) {
      const list = out.get(r.serviceId) ?? [];
      list.push({ id: r.id, payerId: r.payerId, schemeCode: r.schemeCode, currency: r.currency, effectiveFrom: iso(r.effectiveFrom), unitPrice: r.unitPrice.toFixed(2), ended: r.ended, source: r.source, changeRequestId: r.changeRequestId });
      out.set(r.serviceId, list);
    }
    return out;
  }

  /** The approved price for a service, payer, scheme and date, and which key it came from. */
  async lookup(user: AuthUser, q: { companyId: string; serviceCode: string; payerId?: string | null; schemeCode?: string | null; date?: string }) {
    assertScope(user, Permission.TARIFF_READ, q.companyId);
    const s = await this.prisma.trfService.findUnique({ where: { companyId_code: { companyId: q.companyId, code: q.serviceCode } } });
    if (!s) throw NotFound('Service', q.serviceCode);
    const date = q.date ?? today();
    const base = (await this.prisma.company.findUniqueOrThrow({ where: { id: q.companyId }, select: { baseCurrency: true } })).baseCurrency;
    const own = ((await this.priceViews(this.prisma, q.companyId, [s.id])).get(s.id) ?? []).filter((p) => p.currency === base);
    const r = resolvePrice(own, { payerId: q.payerId ?? null, schemeCode: q.schemeCode ?? null, date });
    return { serviceCode: s.code, name: s.name, date, currency: base, unitPrice: r?.unitPrice ?? null, basis: r?.basis ?? null, effectiveFrom: r?.effectiveFrom ?? null };
  }

  async payerCodes(companyId: string) {
    return new Map((await this.prisma.payer.findMany({ where: { companyId }, select: { id: true, code: true, name: true } })).map((p) => [p.id, { id: p.id, code: p.code, name: p.name }]));
  }

  // ───────────── item costs ─────────────

  async itemCosts(user: AuthUser, companyId: string) {
    assertScope(user, Permission.TARIFF_READ, companyId);
    const rows = await this.prisma.trfItemCost.findMany({ where: { companyId }, orderBy: [{ itemCode: 'asc' }, { effectiveFrom: 'desc' }, { createdAt: 'desc' }] });
    const now = today();
    const latest = new Map<string, (typeof rows)[number]>();
    for (const r of rows) if (iso(r.effectiveFrom) <= now && !latest.has(r.itemCode)) latest.set(r.itemCode, r);
    return {
      canManage: hasScopedPermission(user, Permission.TARIFF_MANAGE, companyId),
      items: [...latest.values()].map((r) => ({ itemCode: r.itemCode, name: r.name, unit: r.unit, unitCost: r.unitCost.toFixed(2), effectiveFrom: iso(r.effectiveFrom), source: r.source, versions: rows.filter((x) => x.itemCode === r.itemCode).length })),
    };
  }

  /** New item cost versions (import or by hand); earlier versions stay as they were. */
  async addItemCosts(user: AuthUser, companyId: string, rows: { itemCode: string; name: string; unit: string; unitCost: string; effectiveFrom?: string }[]) {
    assertScope(user, Permission.TARIFF_MANAGE, companyId);
    const errors: string[] = [];
    rows.forEach((r, i) => {
      if (!CODE.test(r.itemCode ?? '')) errors.push(`Row ${i + 2}: item code "${r.itemCode ?? ''}" is not valid`);
      if (!r.name?.trim() || !r.unit?.trim()) errors.push(`Row ${i + 2}: name and unit are needed`);
      if (!/^\d{1,16}(\.\d{1,4})?$/.test(r.unitCost ?? '')) errors.push(`Row ${i + 2}: unit cost "${r.unitCost ?? ''}" is not an amount`);
      if (r.effectiveFrom && !/^\d{4}-\d{2}-\d{2}$/.test(r.effectiveFrom)) errors.push(`Row ${i + 2}: date must be YYYY-MM-DD`);
    });
    if (errors.length) throw new DomainError('IMPORT_INVALID', `${errors.length} row(s) need fixing; nothing was saved`, 422, { errors: errors.slice(0, 50) });
    return this.prisma.tx(async (tx) => {
      for (const r of rows) await tx.trfItemCost.create({ data: { companyId, itemCode: r.itemCode, name: r.name.trim(), unit: r.unit.trim(), unitCost: r.unitCost, effectiveFrom: new Date(r.effectiveFrom ?? today()), source: 'IMPORT', createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_ITEM_COSTS_ADDED', entityType: 'trf_item_cost', entityId: companyId, companyId, data: { rows: rows.length } });
      return { saved: rows.length };
    });
  }

  async itemCost(db: Tx | PrismaService, companyId: string, itemCode: string, date: string) {
    return db.trfItemCost.findFirst({ where: { companyId, itemCode, effectiveFrom: { lte: new Date(date) } }, orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }] });
  }

  // ───────────── staff cost rates ─────────────

  async staffRates(user: AuthUser, companyId: string) {
    assertScope(user, Permission.TARIFF_READ, companyId);
    const rows = await this.prisma.trfStaffRate.findMany({ where: { companyId }, orderBy: [{ cadre: 'asc' }, { effectiveFrom: 'desc' }, { proposedAt: 'desc' }] });
    const names = await this.names(rows.flatMap((r) => [r.proposedBy, r.decidedBy]));
    const now = today();
    const inForce = new Set<string>();
    const current = new Map<string, string>();
    for (const r of rows) if (r.status === 'APPROVED' && iso(r.effectiveFrom) <= now && !current.has(r.cadre)) { current.set(r.cadre, r.id); inForce.add(r.id); }
    return {
      canManage: hasScopedPermission(user, Permission.TARIFF_MANAGE, companyId),
      canApprove: hasScopedPermission(user, Permission.TARIFF_APPROVE, companyId),
      rates: rows.map((r) => ({
        id: r.id, cadre: r.cadre, name: r.name, hourlyRate: r.hourlyRate.toFixed(2), effectiveFrom: iso(r.effectiveFrom), status: r.status, inForce: inForce.has(r.id),
        proposedBy: names.get(r.proposedBy) ?? r.proposedBy, proposedAt: r.proposedAt, decidedBy: r.decidedBy ? names.get(r.decidedBy) ?? r.decidedBy : null, decidedAt: r.decidedAt,
        canDecide: r.status === 'PROPOSED' && r.proposedBy !== user.id && hasScopedPermission(user, Permission.TARIFF_APPROVE, companyId),
      })),
    };
  }

  async proposeStaffRate(user: AuthUser, x: { companyId: string; cadre: string; name: string; hourlyRate: string; effectiveFrom: string }) {
    assertScope(user, Permission.TARIFF_MANAGE, x.companyId);
    if (!/^[A-Z0-9_]{2,40}$/.test(x.cadre)) throw new DomainError('VALIDATION', 'Cadre codes are capital letters, digits and underscores', 422);
    if (x.effectiveFrom < today()) throw new DomainError('VALIDATION', 'A rate starts today or later', 422);
    return this.prisma.tx(async (tx) => {
      const r = await tx.trfStaffRate.create({ data: { companyId: x.companyId, cadre: x.cadre, name: x.name.trim(), hourlyRate: x.hourlyRate, effectiveFrom: new Date(x.effectiveFrom), proposedBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_STAFF_RATE_PROPOSED', entityType: 'trf_staff_rate', entityId: r.id, companyId: x.companyId, data: { cadre: x.cadre, hourlyRate: x.hourlyRate, effectiveFrom: x.effectiveFrom } });
      return { id: r.id, status: r.status };
    });
  }

  async decideStaffRate(user: AuthUser, id: string, approve: boolean) {
    const r = await this.prisma.trfStaffRate.findUnique({ where: { id } });
    if (!r) throw NotFound('Staff rate', id);
    assertScope(user, Permission.TARIFF_APPROVE, r.companyId);
    if (r.status !== 'PROPOSED') throw new DomainError('INVALID_STATUS', 'This rate is already decided', 409);
    if (r.proposedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who proposed a rate cannot decide it', 403);
    if (approve && iso(r.effectiveFrom) < today()) throw new DomainError('VALIDATION', 'The start date has passed; propose the rate again from today or later', 422);
    return this.prisma.tx(async (tx) => {
      const out = await tx.trfStaffRate.update({ where: { id }, data: { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: approve ? 'TARIFF_STAFF_RATE_APPROVED' : 'TARIFF_STAFF_RATE_REJECTED', entityType: 'trf_staff_rate', entityId: id, companyId: r.companyId, data: { cadre: r.cadre, hourlyRate: r.hourlyRate.toString() } });
      return { id: out.id, status: out.status };
    });
  }

  async staffRate(db: Tx | PrismaService, companyId: string, cadre: string, date: string) {
    return db.trfStaffRate.findFirst({ where: { companyId, cadre, status: 'APPROVED', effectiveFrom: { lte: new Date(date) } }, orderBy: [{ effectiveFrom: 'desc' }, { decidedAt: 'desc' }] });
  }

  async names(ids: (string | null)[]) {
    const list = [...new Set(ids.filter((x): x is string => !!x))];
    return new Map((await this.prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
  }

  assertManage(user: AuthUser, companyId: string) {
    if (!hasScopedPermission(user, Permission.TARIFF_MANAGE, companyId)) throw Forbidden('This needs tariff:manage');
  }
}

/** Import file columns, by header. Package components are listed as CODE:quantity separated by semicolons. */
export const IMPORT_COLUMNS: Record<'SERVICES' | 'ITEM_COSTS', { key: string; required: boolean; example: string }[]> = {
  SERVICES: [
    { key: 'code', required: true, example: 'CONS-GP' },
    { key: 'name', required: true, example: 'General practitioner consultation' },
    { key: 'category', required: true, example: 'CONSULTATION' },
    { key: 'department_code', required: false, example: 'OPD' },
    { key: 'active', required: false, example: 'yes' },
    { key: 'components', required: false, example: 'THR-MIN:1;LAB-FBC:1' },
  ],
  ITEM_COSTS: [
    { key: 'item_code', required: true, example: 'GLOVE-STERILE' },
    { key: 'name', required: true, example: 'Sterile gloves' },
    { key: 'unit', required: true, example: 'pair' },
    { key: 'unit_cost', required: true, example: '45.00' },
    { key: 'effective_from', required: false, example: '2026-12-01' },
  ],
};
