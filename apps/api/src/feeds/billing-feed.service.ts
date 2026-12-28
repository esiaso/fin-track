import { Injectable } from '@nestjs/common';
import { InboxEvent, Prisma } from '@prisma/client';
import { BillingDailySummaryPayload, completenessPct, d, Permission, UNBILLED_ROOT_CAUSES, UnbilledRootCause, unbilledAgeDays } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { RulesService } from '../treasury/rules.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { HandlerResult, NonRetryableError } from '../integration/handlers/handler';

const iso = (x: Date) => x.toISOString().slice(0, 10);
const dd = (x: Prisma.Decimal | string | number) => d(x.toString());
/** Today in East Africa Time. */
export const todayEat = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);

type Facility = { id: string; companyId: string };

/**
 * Unbilled services and revenue leakage (Increment 26). CliniTrack sends, per facility and day, what each department
 * rendered and billed and the services still unbilled. The day totals give KPI 1.1; the unbilled list is kept as items
 * that stay open until a later day no longer lists them. An item older than the note age in the rules table needs a
 * root cause recorded by billing.
 */
@Injectable()
export class BillingFeedService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly rules: RulesService) {}

  async ingest(tx: Tx, ev: InboxEvent, f: Facility, p: BillingDailySummaryPayload): Promise<HandlerResult> {
    const version = ev.sourceVersion ?? 1;
    const date = new Date(p.business_date);
    const codes = new Set<string>();
    for (const x of p.departments) {
      if (codes.has(x.department_code)) throw new NonRetryableError(`Department ${x.department_code} is listed twice`);
      codes.add(x.department_code);
    }
    const refs = new Set<string>();
    for (const u of p.unbilled) {
      if (refs.has(u.item_ref)) throw new NonRetryableError(`Unbilled item ${u.item_ref} is listed twice`);
      refs.add(u.item_ref);
    }
    const stored = await tx.billingDaySummary.findFirst({ where: { companyId: f.companyId, facilityId: f.id, businessDate: date }, select: { sourceVersion: true } });
    if (stored && stored.sourceVersion >= version) return { traces: [] };

    const deps = new Map((await tx.department.findMany({ where: { facilityId: f.id }, select: { id: true, code: true } })).map((x) => [x.code, x.id]));
    await tx.billingDaySummary.deleteMany({ where: { companyId: f.companyId, facilityId: f.id, businessDate: date } });
    await tx.billingDaySummary.createMany({
      data: p.departments.map((x) => ({
        companyId: f.companyId, facilityId: f.id, businessDate: date, departmentCode: x.department_code, departmentId: deps.get(x.department_code) ?? null, currency: p.currency.toUpperCase(),
        renderedCount: x.rendered_count, billedCount: x.billed_count, renderedValue: x.rendered_value, billedValue: x.billed_value, sourceVersion: version,
      })),
    });

    // The unbilled list is a snapshot. Only the latest day moves items: a late copy of an earlier day changes its totals only.
    const later = await tx.billingDaySummary.findFirst({ where: { companyId: f.companyId, facilityId: f.id, businessDate: { gt: date } }, select: { id: true } });
    let opened = 0;
    let cleared = 0;
    if (!later) {
      const existing = new Map((await tx.unbilledItem.findMany({ where: { companyId: f.companyId, facilityId: f.id, itemRef: { in: [...refs] } } })).map((x) => [x.itemRef, x]));
      for (const u of p.unbilled) {
        const data = { departmentCode: u.department_code, encounterRef: u.encounter_ref ?? null, serviceCode: u.service_code ?? null, description: u.description, renderedAt: new Date(u.rendered_at), currency: p.currency.toUpperCase(), value: u.value, lastSeenOn: date };
        const had = existing.get(u.item_ref);
        if (!had) {
          await tx.unbilledItem.create({ data: { ...data, companyId: f.companyId, facilityId: f.id, itemRef: u.item_ref, firstSeenOn: date } });
          opened++;
        } else {
          await tx.unbilledItem.update({ where: { id: had.id }, data: { ...data, status: 'OPEN', clearedOn: null } });
        }
      }
      cleared = (await tx.unbilledItem.updateMany({
        where: { companyId: f.companyId, facilityId: f.id, status: 'OPEN', lastSeenOn: { lt: date }, itemRef: { notIn: [...refs] } },
        data: { status: 'CLEARED', clearedOn: date },
      })).count;
    }
    await this.audit.record(tx, { action: 'BILLING_DAY_RECEIVED', entityType: 'billing_day', entityId: `${f.id}:${p.business_date}`, companyId: f.companyId, data: { businessDate: p.business_date, version, departments: p.departments.length, unbilled: p.unbilled.length, opened, cleared, snapshotApplied: !later } });
    return { traces: [] };
  }

  /** The unbilled services and revenue leakage report for a date range (rendered vs billed) and the unbilled items. */
  async report(user: AuthUser, companyId: string, q: { from?: string; to?: string; facilityId?: string; status?: string } = {}) {
    assertScope(user, Permission.AR_READ, companyId, q.facilityId);
    const today = todayEat();
    const to = q.to ?? today;
    const from = q.from ?? `${to.slice(0, 8)}01`;
    if (from > to) throw new DomainError('VALIDATION', 'The start date is after the end date', 422);
    const fac = q.facilityId ? { facilityId: q.facilityId } : {};
    const [days, facilities, noteAfter] = await Promise.all([
      this.prisma.billingDaySummary.findMany({ where: { companyId, businessDate: { gte: new Date(from), lte: new Date(to) }, ...fac }, orderBy: [{ businessDate: 'asc' }, { departmentCode: 'asc' }] }),
      this.prisma.facility.findMany({ where: { companyId }, select: { id: true, code: true } }),
      this.rules.value(this.prisma, companyId, 'BILLING_UNBILLED_NOTE_DAYS', null, today),
    ]);
    const facCode = new Map(facilities.map((x) => [x.id, x.code]));
    const deptNames = new Map((await this.prisma.department.findMany({ where: { facility: { companyId } }, select: { code: true, name: true } })).map((x) => [x.code, x.name]));

    type Agg = { rendered: number; billed: number; renderedValue: ReturnType<typeof d>; billedValue: ReturnType<typeof d> };
    const zero = (): Agg => ({ rendered: 0, billed: 0, renderedValue: d(0), billedValue: d(0) });
    const add = (a: Agg, x: (typeof days)[number]) => {
      a.rendered += x.renderedCount; a.billed += x.billedCount; a.renderedValue = a.renderedValue.plus(dd(x.renderedValue)); a.billedValue = a.billedValue.plus(dd(x.billedValue));
    };
    const total = zero();
    const byDept = new Map<string, Agg>();
    const byDay = new Map<string, Agg>();
    for (const x of days) {
      add(total, x);
      const k = x.departmentCode;
      if (!byDept.has(k)) byDept.set(k, zero());
      add(byDept.get(k)!, x);
      const day = iso(x.businessDate);
      if (!byDay.has(day)) byDay.set(day, zero());
      add(byDay.get(day)!, x);
    }
    const shape = (a: Agg) => ({
      rendered: a.rendered, billed: a.billed, completeness: completenessPct(a.billed, a.rendered),
      renderedValue: a.renderedValue.toFixed(2), billedValue: a.billedValue.toFixed(2), gap: a.renderedValue.minus(a.billedValue).toFixed(2),
    });

    const status = q.status === 'CLEARED' || q.status === 'ALL' ? q.status : 'OPEN';
    const items = await this.prisma.unbilledItem.findMany({
      where: { companyId, ...fac, ...(status === 'OPEN' ? { status: 'OPEN' } : status === 'CLEARED' ? { status: 'CLEARED', clearedOn: { gte: new Date(from), lte: new Date(to) } } : { OR: [{ status: 'OPEN' }, { clearedOn: { gte: new Date(from), lte: new Date(to) } }] }) },
      orderBy: [{ renderedAt: 'asc' }], take: 2000,
    });
    const names = new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(items.map((i) => i.notedBy).filter((x): x is string => !!x))] } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    const limit = Number(noteAfter.toString());
    const rows = items.map((i) => {
      const age = unbilledAgeDays(i.renderedAt, i.clearedOn ? iso(i.clearedOn) : today);
      return {
        id: i.id, itemRef: i.itemRef, facility: facCode.get(i.facilityId) ?? null, departmentCode: i.departmentCode, department: deptNames.get(i.departmentCode) ?? null,
        encounterRef: i.encounterRef, serviceCode: i.serviceCode, description: i.description, renderedAt: i.renderedAt, value: dd(i.value).toFixed(2), currency: i.currency,
        status: i.status, firstSeenOn: iso(i.firstSeenOn), lastSeenOn: iso(i.lastSeenOn), clearedOn: i.clearedOn ? iso(i.clearedOn) : null, ageDays: age,
        needsNote: i.status === 'OPEN' && age >= limit && !i.rootCause,
        rootCause: i.rootCause, note: i.note, notedBy: i.notedBy ? names.get(i.notedBy) ?? i.notedBy : null, notedAt: i.notedAt,
      };
    });
    const open = rows.filter((r) => r.status === 'OPEN');
    return {
      from, to, noteAfterDays: limit,
      canNote: hasScopedPermission(user, Permission.AR_MANAGE, companyId),
      summary: {
        ...shape(total),
        days: byDay.size,
        openItems: open.length,
        openValue: open.reduce((a, r) => a.plus(r.value), d(0)).toFixed(2),
        needingNote: open.filter((r) => r.needsNote).length,
        clearedInRange: rows.filter((r) => r.status === 'CLEARED').length,
      },
      departments: [...byDept.entries()].map(([code, a]) => ({ code, name: deptNames.get(code) ?? null, ...shape(a), openItems: open.filter((r) => r.departmentCode === code).length, openValue: open.filter((r) => r.departmentCode === code).reduce((s, r) => s.plus(r.value), d(0)).toFixed(2) }))
        .sort((a, b) => Number(a.completeness ?? 100) - Number(b.completeness ?? 100)),
      daily: [...byDay.entries()].map(([date, a]) => ({ date, ...shape(a) })),
      items: rows,
    };
  }

  /** Records why a service was not billed. Allowed on any item; the latest note replaces the earlier one (the audit keeps both). */
  async note(user: AuthUser, id: string, x: { rootCause: string; note: string }) {
    const i = await this.prisma.unbilledItem.findUnique({ where: { id } });
    if (!i) throw NotFound('Unbilled item', id);
    assertScope(user, Permission.AR_MANAGE, i.companyId, i.facilityId);
    if (!(UNBILLED_ROOT_CAUSES as readonly string[]).includes(x.rootCause)) throw new DomainError('VALIDATION', `Root cause is one of ${UNBILLED_ROOT_CAUSES.join(', ')}`, 422);
    const note = x.note?.trim() ?? '';
    if (note.length < 5) throw new DomainError('VALIDATION', 'Say what happened and what billing is doing about it', 422);
    return this.prisma.tx(async (tx) => {
      await tx.unbilledItem.update({ where: { id }, data: { rootCause: x.rootCause as UnbilledRootCause, note, notedBy: user.id, notedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'UNBILLED_ROOT_CAUSE_NOTED', entityType: 'bl_unbilled_item', entityId: id, companyId: i.companyId, data: { itemRef: i.itemRef, rootCause: x.rootCause, note, before: i.rootCause ? { rootCause: i.rootCause, note: i.note } : null } });
      return { id, rootCause: x.rootCause };
    });
  }
}
