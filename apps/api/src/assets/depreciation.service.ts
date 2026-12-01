import { Injectable } from '@nestjs/common';
import { DepreciationLine } from '@prisma/client';
import { d, Decimal, depreciationSchedule, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { JournalsService, LineInput } from '../ledger/journals.service';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { dec, iso, s4 } from '../ap/ap-common';
import { nextDocNo } from '../payroll/payroll-common';
import { AssetsService } from './assets.service';
import { lockAssets, prevDay } from './assets-common';

export const DEPRECIATION_SOURCE = 'depreciation_run';

export interface DueLine {
  assetId: string;
  assetNo: string;
  description: string;
  facilityId: string;
  categoryId: string;
  expenseAccountId: string;
  accumAccountId: string;
  fromDate: string;
  toDate: string;
  months: number;
  accumulatedBefore: string;
  amount: string;
}

/**
 * Monthly depreciation runs (A-FA-02). For a period, every asset in use that was capitalised by the period end is
 * depreciated from the day after it was last depreciated (or from its in-service date) to the period end, catching up
 * any missed months. An asset with a disposal waiting is only depreciated to the end of the month before the disposal.
 * One person prepares, another approves; approval re-checks the figures and posts DR depreciation / CR accumulated
 * depreciation by facility and category at the period end.
 */
@Injectable()
export class DepreciationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
    private readonly assets: AssetsService,
  ) {}

  /** What is due to the date: one line per asset. */
  async due(db: Tx | PrismaService, companyId: string, asOf: string): Promise<DueLine[]> {
    const assets = await db.fixedAsset.findMany({
      where: { companyId, status: 'ACTIVE', postingDate: { lte: new Date(asOf) }, inServiceDate: { lte: new Date(asOf) }, OR: [{ depreciatedTo: null }, { depreciatedTo: { lt: new Date(asOf) } }] },
      orderBy: { assetNo: 'asc' },
    });
    if (!assets.length) return [];
    const cats = new Map((await db.assetCategory.findMany({ where: { companyId } })).map((c) => [c.id, c]));
    const pending = new Map((await db.assetDisposal.findMany({ where: { companyId, status: 'DRAFT', assetId: { in: assets.map((a) => a.id) } } })).map((x) => [x.assetId, iso(x.disposalDate)]));
    const out: DueLine[] = [];
    for (const a of assets) {
      const disposal = pending.get(a.id);
      const through = disposal ? [asOf, prevDay(`${disposal.slice(0, 8)}01`)].sort()[0] : asOf;
      const months = depreciationSchedule(this.assets.depreciable(a), through);
      if (!months.length) continue;
      const c = cats.get(a.categoryId)!;
      out.push({
        assetId: a.id, assetNo: a.assetNo, description: a.description, facilityId: a.facilityId, categoryId: a.categoryId, expenseAccountId: c.expenseAccountId, accumAccountId: c.accumAccountId,
        fromDate: months[0].from, toDate: months[months.length - 1].to, months: months.length, accumulatedBefore: s4(dec(a.accumulatedDepreciation)),
        amount: s4(months.reduce((s, m) => s.plus(d(m.amount)), d(0))),
      });
    }
    return out;
  }

  async preview(user: AuthUser, companyId: string, periodId: string) {
    assertScope(user, Permission.ASSET_READ, companyId);
    const p = await this.period(companyId, periodId);
    const asOf = iso(p.endDate);
    const lines = await this.due(this.prisma, companyId, asOf);
    const [cats, facs] = await Promise.all([this.assets.categoryMap(companyId), this.assets.facilityMap(companyId)]);
    return {
      period: { id: p.id, code: p.code, status: p.status }, asOf,
      lines: lines.map((l) => ({ ...l, category: cats.get(l.categoryId)?.name ?? '', facility: facs.get(l.facilityId)?.code ?? '' })),
      totalBase: s4(lines.reduce((s, l) => s.plus(d(l.amount)), d(0))),
    };
  }

  async prepare(user: AuthUser, input: { companyId: string; periodId: string; note?: string }) {
    assertScope(user, Permission.ASSET_MANAGE, input.companyId);
    try {
      return await this.prisma.tx(async (tx) => {
        await lockAssets(tx, input.companyId);
        const p = await tx.fiscalPeriod.findUnique({ where: { id: input.periodId } });
        if (!p || p.companyId !== input.companyId) throw NotFound('Period', input.periodId);
        if (p.status !== 'OPEN') throw new DomainError('PERIOD_NOT_OPEN', `Period ${p.code} is ${p.status}`, 409);
        const live = await tx.depreciationRun.findFirst({ where: { periodId: p.id, status: { in: ['DRAFT', 'POSTED'] } } });
        if (live) throw new DomainError('DUPLICATE', `Depreciation ${live.runNo} for ${p.code} is already ${live.status}`, 409, { id: live.id });
        const asOf = iso(p.endDate);
        const lines = await this.due(tx, input.companyId, asOf);
        if (!lines.length) throw new DomainError('NOTHING_TO_DEPRECIATE', `No asset has depreciation due to ${asOf}`, 422);
        const runNo = await nextDocNo(tx, input.companyId, 'DEPRECIATION', 'DEP');
        const total = lines.reduce((s, l) => s.plus(d(l.amount)), d(0));
        const run = await tx.depreciationRun.create({
          data: {
            companyId: input.companyId, periodId: p.id, runNo, asOfDate: p.endDate, totalBase: s4(total), note: input.note ?? null, createdBy: user.id,
            lines: { create: lines.map(({ description: _d, months: _m, ...l }) => ({ ...l, fromDate: new Date(l.fromDate), toDate: new Date(l.toDate) })) },
          },
          include: { lines: true },
        });
        await this.audit.record(tx, { actorId: user.id, action: 'DEPRECIATION_PREPARED', entityType: 'depreciation_run', entityId: run.id, companyId: input.companyId, data: { runNo, period: p.code, total: s4(total), assets: lines.length } });
        return run;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('DUPLICATE', 'A depreciation run for this period is already waiting or posted', 409);
      throw e;
    }
  }

  async approve(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.depreciationRun.findUnique({ where: { id } });
      if (!r0) throw NotFound('Depreciation run', id);
      assertScope(user, Permission.ASSET_APPROVE, r0.companyId);
      await lockAssets(tx, r0.companyId);
      const r = await tx.depreciationRun.findUniqueOrThrow({ where: { id }, include: { lines: true } });
      if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Depreciation run is ${r.status}`, 409);
      if (r.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who prepared the depreciation cannot approve it', 403);
      const asOf = iso(r.asOfDate);
      const now = await this.due(tx, r.companyId, asOf);
      if (!sameLines(r.lines, now)) throw new DomainError('STALE_DEPRECIATION', `Assets changed after ${r.runNo} was prepared (capitalised, transferred, disposed or depreciated). Reject it and prepare it again.`, 409);
      const ccy = (await tx.company.findUniqueOrThrow({ where: { id: r.companyId }, select: { baseCurrency: true } })).baseCurrency;
      const cats = await this.assets.categoryMap(r.companyId);
      const groups = new Map<string, { facilityId: string; categoryId: string; expense: string; accum: string; amount: Decimal; n: number }>();
      for (const l of r.lines) {
        const k = `${l.facilityId}|${l.categoryId}`;
        const g = groups.get(k) ?? { facilityId: l.facilityId, categoryId: l.categoryId, expense: l.expenseAccountId, accum: l.accumAccountId, amount: d(0), n: 0 };
        g.amount = g.amount.plus(dec(l.amount));
        g.n += 1;
        groups.set(k, g);
      }
      const lines: LineInput[] = [];
      for (const g of groups.values()) {
        const cat = cats.get(g.categoryId)?.name ?? '';
        const dims = { depreciation_run: r.runNo, asset_category: cats.get(g.categoryId)?.code ?? g.categoryId };
        lines.push({ accountId: g.expense, currency: ccy, debit: s4(g.amount), credit: '0', facilityId: g.facilityId, description: `Depreciation ${cat} (${g.n} asset${g.n === 1 ? '' : 's'}) to ${asOf}`, dimensions: dims });
        lines.push({ accountId: g.accum, currency: ccy, debit: '0', credit: s4(g.amount), facilityId: g.facilityId, description: `Accumulated depreciation ${cat} to ${asOf}`, dimensions: dims });
      }
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: r.companyId, journalDate: asOf, description: `Depreciation ${r.runNo} to ${asOf}`, idempotencyKey: `DEPRECIATION:${r.id}`, source: 'FINTRACK', sourceEntityType: DEPRECIATION_SOURCE, sourceEntityId: r.id, lines,
      });
      for (const l of r.lines) {
        const a = await tx.fixedAsset.findUniqueOrThrow({ where: { id: l.assetId } });
        const acc = dec(a.accumulatedDepreciation).plus(dec(l.amount));
        const full = acc.gte(dec(a.cost).minus(dec(a.residualValue)));
        await tx.fixedAsset.update({ where: { id: a.id }, data: { accumulatedDepreciation: s4(acc), depreciatedTo: l.toDate, status: full ? 'FULLY_DEPRECIATED' : 'ACTIVE' } });
      }
      const out = await tx.depreciationRun.update({ where: { id }, data: { status: 'POSTED', decidedBy: user.id, decidedAt: new Date(), journalId: journal.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'DEPRECIATION_POSTED', entityType: 'depreciation_run', entityId: id, companyId: r.companyId, data: { runNo: r.runNo, total: r.totalBase.toString(), journalId: journal.id } });
      return out;
    });
  }

  async reject(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.depreciationRun.findUnique({ where: { id } });
      if (!r0) throw NotFound('Depreciation run', id);
      const byMaker = r0.createdBy === user.id;
      assertScope(user, byMaker ? Permission.ASSET_MANAGE : Permission.ASSET_APPROVE, r0.companyId);
      await tx.$queryRaw`SELECT id FROM depreciation_runs WHERE id = ${id}::uuid FOR UPDATE`;
      const r = await tx.depreciationRun.findUniqueOrThrow({ where: { id } });
      if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Depreciation run is ${r.status}`, 409);
      const out = await tx.depreciationRun.update({ where: { id }, data: { status: byMaker ? 'CANCELLED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: byMaker ? 'DEPRECIATION_CANCELLED' : 'DEPRECIATION_REJECTED', entityType: 'depreciation_run', entityId: id, companyId: r.companyId, data: { reason } });
      return out;
    });
  }

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.ASSET_READ, companyId);
    const runs = await this.prisma.depreciationRun.findMany({ where: { companyId }, orderBy: [{ asOfDate: 'desc' }, { createdAt: 'desc' }], take: 200, include: { _count: { select: { lines: true } } } });
    const periods = new Map((await this.prisma.fiscalPeriod.findMany({ where: { id: { in: [...new Set(runs.map((r) => r.periodId))] } }, select: { id: true, code: true } })).map((p) => [p.id, p.code]));
    return runs.map((r) => ({ ...r, asOfDate: iso(r.asOfDate), periodCode: periods.get(r.periodId) ?? null, assets: r._count.lines }));
  }

  async get(user: AuthUser, id: string) {
    const r = await this.prisma.depreciationRun.findUnique({ where: { id }, include: { lines: { orderBy: { assetNo: 'asc' } } } });
    if (!r) throw NotFound('Depreciation run', id);
    assertScope(user, Permission.ASSET_READ, r.companyId);
    const [cats, facs, period, journal, assets] = await Promise.all([
      this.assets.categoryMap(r.companyId),
      this.assets.facilityMap(r.companyId),
      this.prisma.fiscalPeriod.findUnique({ where: { id: r.periodId }, select: { code: true } }),
      r.journalId ? this.prisma.journal.findUnique({ where: { id: r.journalId }, select: { id: true, journalNo: true, journalDate: true } }) : null,
      this.prisma.fixedAsset.findMany({ where: { id: { in: r.lines.map((l) => l.assetId) } }, select: { id: true, description: true } }),
    ]);
    const desc = new Map(assets.map((a) => [a.id, a.description]));
    return {
      ...r, asOfDate: iso(r.asOfDate), periodCode: period?.code ?? null, journal,
      lines: r.lines.map((l) => ({ ...l, fromDate: iso(l.fromDate), toDate: iso(l.toDate), description: desc.get(l.assetId) ?? '', category: cats.get(l.categoryId)?.name ?? '', facility: facs.get(l.facilityId)?.code ?? '' })),
    };
  }

  private async period(companyId: string, periodId: string) {
    const p = await this.prisma.fiscalPeriod.findUnique({ where: { id: periodId } });
    if (!p || p.companyId !== companyId) throw NotFound('Period', periodId);
    return p;
  }
}

function sameLines(saved: DepreciationLine[], now: DueLine[]): boolean {
  if (saved.length !== now.length) return false;
  const m = new Map(now.map((l) => [l.assetId, l]));
  return saved.every((s) => {
    const n = m.get(s.assetId);
    return !!n && dec(s.amount).eq(d(n.amount)) && s.facilityId === n.facilityId && iso(s.fromDate) === n.fromDate && iso(s.toDate) === n.toDate && dec(s.accumulatedBefore).eq(d(n.accumulatedBefore));
  });
}
