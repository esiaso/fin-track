import { Injectable } from '@nestjs/common';
import { BgAllocationMethod, Prisma } from '@prisma/client';
import { allocateReceipts, AllocRule, AllocSlice, d, Decimal, Permission, positionFigures, prorate, validateRules } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { approvedBudgetFor, dec, lockBudgets, nextDocNo, s4, voteHeadFigures } from './budgets-common';

export interface RuleInput {
  companyId: string;
  voteHeadId: string;
  name: string;
  method: 'PERCENTAGE' | 'FIXED' | 'PRIORITY';
  priority?: number;
  pct?: string;
  capAmount?: string;
  payerId?: string;
  serviceLine?: string;
  facilityId?: string;
  effectiveFrom: string;
  effectiveTo?: string;
}

interface SourceRow {
  id: string;
  amount: string;
  facility_id: string;
  payer_id: string | null;
  service_line: string;
  received_date: Date;
}

const sliceKey = (f: string, p: string | null, s: string) => `${f}|${p ?? '-'}|${s}`;
const todayStr = () => new Date().toISOString().slice(0, 10);

/**
 * Vote-head allocation of verified receipts. Only cash already matched to invoice lines (AR allocations) is a
 * source, so part-paid invoices contribute exactly what was collected. A run is prepared, optionally completed
 * with MANUAL lines for the unallocated remainder, and approved by a different person. Allocations are memo
 * earmarks: no journal is posted and no money moves between bank accounts. A matched receipt that is later
 * reversed is clawed back in the next run in the proportions it was originally allocated.
 */
@Injectable()
export class AllocationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // ───────────── rules ─────────────

  async listRules(user: AuthUser, companyId: string) {
    assertScope(user, Permission.BUDGET_READ, companyId);
    return this.prisma.bgAllocationRule.findMany({ where: { companyId }, orderBy: [{ active: 'desc' }, { priority: 'asc' }, { name: 'asc' }], include: { voteHead: { select: { code: true, name: true } } } });
  }

  async createRule(user: AuthUser, input: RuleInput) {
    assertScope(user, Permission.BUDGET_MANAGE, input.companyId);
    return this.prisma.tx(async (tx) => {
      await lockBudgets(tx, input.companyId);
      const vh = await tx.voteHead.findUnique({ where: { id: input.voteHeadId } });
      if (!vh || vh.companyId !== input.companyId || !vh.active) throw new DomainError('VALIDATION', 'Unknown or inactive vote head', 422);
      if (input.payerId) {
        const p = await tx.payer.findUnique({ where: { id: input.payerId } });
        if (!p || p.companyId !== input.companyId) throw new DomainError('VALIDATION', 'Payer not found in this company', 422);
      }
      if (input.facilityId) {
        const f = await tx.facility.findUnique({ where: { id: input.facilityId } });
        if (!f || f.companyId !== input.companyId) throw new DomainError('VALIDATION', 'Facility not found in this company', 422);
      }
      if (input.effectiveTo && input.effectiveTo < input.effectiveFrom) throw new DomainError('VALIDATION', 'effectiveTo is before effectiveFrom', 422);
      const candidate: AllocRule = { id: 'new', voteHeadId: input.voteHeadId, method: input.method, priority: input.priority ?? 100, pct: input.pct ? d(input.pct) : null, cap: input.capAmount ? d(input.capAmount) : null, payerId: input.payerId, serviceLine: input.serviceLine, facilityId: input.facilityId };
      const existing = (await tx.bgAllocationRule.findMany({ where: { companyId: input.companyId, active: true } })).map(toEngineRule);
      const errors = validateRules([...existing, candidate]);
      if (errors.length) throw new DomainError('INVALID_RULE', errors.join('; '), 422, { errors });
      const r = await tx.bgAllocationRule.create({
        data: {
          companyId: input.companyId,
          voteHeadId: input.voteHeadId,
          name: input.name,
          method: input.method,
          priority: candidate.priority,
          pct: input.pct ?? null,
          capAmount: input.capAmount ?? null,
          payerId: input.payerId ?? null,
          serviceLine: input.serviceLine ?? null,
          facilityId: input.facilityId ?? null,
          effectiveFrom: new Date(input.effectiveFrom),
          effectiveTo: input.effectiveTo ? new Date(input.effectiveTo) : null,
          createdBy: user.id,
        },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'ALLOCATION_RULE_CREATED', entityType: 'bg_allocation_rule', entityId: r.id, companyId: input.companyId, data: { ...input } });
      return r;
    });
  }

  async deactivateRule(user: AuthUser, id: string, reason: string) {
    const r = await this.prisma.bgAllocationRule.findUnique({ where: { id } });
    if (!r) throw NotFound('Allocation rule', id);
    assertScope(user, Permission.BUDGET_MANAGE, r.companyId);
    return this.prisma.tx(async (tx) => {
      const out = await tx.bgAllocationRule.update({ where: { id }, data: { active: false } });
      await this.audit.record(tx, { actorId: user.id, action: 'ALLOCATION_RULE_DEACTIVATED', entityType: 'bg_allocation_rule', entityId: id, companyId: r.companyId, data: { reason } });
      return out;
    });
  }

  // ───────────── runs ─────────────

  async listRuns(user: AuthUser, companyId: string) {
    assertScope(user, Permission.BUDGET_READ, companyId);
    return this.prisma.bgAllocationRun.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' }, take: 100, include: { _count: { select: { sources: true } } } });
  }

  async getRun(user: AuthUser, id: string) {
    const run = await this.prisma.bgAllocationRun.findUnique({ where: { id }, include: { lines: true, sources: true } });
    if (!run) throw NotFound('Allocation run', id);
    assertScope(user, Permission.BUDGET_READ, run.companyId);
    const [heads, payers, facilities] = await Promise.all([
      this.prisma.voteHead.findMany({ where: { companyId: run.companyId }, select: { id: true, code: true, name: true } }),
      this.prisma.payer.findMany({ where: { companyId: run.companyId }, select: { id: true, code: true, name: true } }),
      this.prisma.facility.findMany({ where: { companyId: run.companyId }, select: { id: true, code: true } }),
    ]);
    const vh = new Map(heads.map((h) => [h.id, h]));
    const py = new Map(payers.map((p) => [p.id, p]));
    const fc = new Map(facilities.map((f) => [f.id, f]));
    const byHead = new Map<string, { voteHeadId: string; code: string; name: string; byMethod: Record<string, Decimal>; total: Decimal }>();
    for (const l of run.lines) {
      const h = vh.get(l.voteHeadId)!;
      const row = byHead.get(l.voteHeadId) ?? { voteHeadId: l.voteHeadId, code: h.code, name: h.name, byMethod: {}, total: d(0) };
      row.byMethod[l.method] = (row.byMethod[l.method] ?? d(0)).plus(dec(l.amount));
      row.total = row.total.plus(dec(l.amount));
      byHead.set(l.voteHeadId, row);
    }
    const slices = new Map<string, { facility: string; payer: string; serviceLine: string; receipts: Decimal; clawbacks: Decimal; count: number }>();
    for (const s of run.sources) {
      const k = sliceKey(s.facilityId, s.payerId, s.serviceLine);
      const row = slices.get(k) ?? { facility: fc.get(s.facilityId)?.code ?? '?', payer: s.payerId ? (py.get(s.payerId)?.name ?? '?') : 'Self-pay', serviceLine: s.serviceLine, receipts: d(0), clawbacks: d(0), count: 0 };
      if (s.kind === 'RECEIPT') row.receipts = row.receipts.plus(dec(s.amount));
      else row.clawbacks = row.clawbacks.plus(dec(s.amount));
      row.count++;
      slices.set(k, row);
    }
    const { sources: _s, lines, ...head } = run;
    return {
      ...head,
      byVoteHead: [...byHead.values()].sort((a, b) => a.code.localeCompare(b.code)).map((r) => ({ ...r, total: s4(r.total), byMethod: Object.fromEntries(Object.entries(r.byMethod).map(([k, v]) => [k, s4(v)])) })),
      slices: [...slices.values()].map((s) => ({ ...s, receipts: s4(s.receipts), clawbacks: s4(s.clawbacks) })),
      manualLines: lines.filter((l) => l.method === 'MANUAL').map((l) => ({ ...l, voteHead: vh.get(l.voteHeadId) })),
      lineCount: lines.length,
    };
  }

  async prepare(user: AuthUser, companyId: string) {
    assertScope(user, Permission.BUDGET_MANAGE, companyId);
    try {
      return await this.prisma.tx(async (tx) => {
        await lockBudgets(tx, companyId);
        if (await tx.bgAllocationRun.findFirst({ where: { companyId, status: 'DRAFT' } })) throw new DomainError('RUN_IN_PROGRESS', 'An allocation run is already being prepared; approve or cancel it first', 409);
        const company = await tx.company.findUniqueOrThrow({ where: { id: companyId } });
        const cutoff = new Date();
        const receipts = await tx.$queryRaw<SourceRow[]>`
          SELECT a.id, a.amount::text AS amount, inv.facility_id, it.payer_id, ln.service_line, r.received_date
            FROM ar_allocations a
            JOIN ar_items it ON it.id = a.item_id
            JOIN ar_invoices inv ON inv.id = it.invoice_id
            JOIN ar_invoice_lines ln ON ln.id = it.line_id
            JOIN ar_remittances r ON r.id = a.remittance_id
           WHERE it.company_id = ${companyId}::uuid AND a.reversed_at IS NULL AND a.created_at <= ${cutoff}
             AND a.amount > 0 AND it.currency = ${company.baseCurrency}
             AND NOT EXISTS (SELECT 1 FROM bg_allocation_sources s WHERE s.ar_allocation_id = a.id AND s.kind = 'RECEIPT')
           ORDER BY a.created_at, a.id`;
        const clawbacks = await tx.$queryRaw<(SourceRow & { run_id: string })[]>`
          SELECT a.id, s.amount::text AS amount, s.facility_id, s.payer_id, s.service_line, s.received_date, s.run_id
            FROM ar_allocations a
            JOIN bg_allocation_sources s ON s.ar_allocation_id = a.id AND s.kind = 'RECEIPT'
            JOIN bg_allocation_runs ru ON ru.id = s.run_id AND ru.status = 'APPROVED'
            JOIN ar_items it ON it.id = a.item_id
           WHERE it.company_id = ${companyId}::uuid AND a.reversed_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM bg_allocation_sources c WHERE c.ar_allocation_id = a.id AND c.kind = 'CLAWBACK')
           ORDER BY a.id`;
        if (!receipts.length && !clawbacks.length) throw new DomainError('NOTHING_TO_ALLOCATE', 'No new verified receipts or reversals since the last run', 409);

        // engine input
        const slices = new Map<string, AllocSlice>();
        for (const r of receipts) {
          const k = sliceKey(r.facility_id, r.payer_id, r.service_line);
          const s = slices.get(k) ?? { key: k, facilityId: r.facility_id, payerId: r.payer_id, serviceLine: r.service_line, amount: d(0) };
          s.amount = s.amount.plus(d(r.amount));
          slices.set(k, s);
        }
        const rules = await this.effectiveRules(tx, companyId, todayStr());
        const result = allocateReceipts([...slices.values()], rules);

        const runNo = await nextDocNo(tx, companyId, 'BUDGET_ALLOCATION_RUN', 'VAR');
        const run = await tx.bgAllocationRun.create({ data: { companyId, runNo, cutoff, createdBy: user.id } });
        await tx.bgAllocationSource.createMany({
          data: [
            ...receipts.map((r) => ({ runId: run.id, arAllocationId: r.id, kind: 'RECEIPT' as const, amount: r.amount, facilityId: r.facility_id, payerId: r.payer_id, serviceLine: r.service_line, receivedDate: r.received_date })),
            ...clawbacks.map((r) => ({ runId: run.id, arAllocationId: r.id, kind: 'CLAWBACK' as const, amount: s4(d(r.amount).neg()), facilityId: r.facility_id, payerId: r.payer_id, serviceLine: r.service_line, receivedDate: r.received_date })),
          ],
        });
        const ruleById = new Map(rules.map((r) => [r.id, r]));
        const lineData: Prisma.BgAllocationLineCreateManyInput[] = result.lines.map((l) => {
          const s = slices.get(l.sliceKey)!;
          return { runId: run.id, voteHeadId: l.voteHeadId, ruleId: l.ruleId, method: l.method as BgAllocationMethod, facilityId: s.facilityId, payerId: s.payerId, serviceLine: s.serviceLine, amount: s4(l.amount), note: ruleById.get(l.ruleId)?.method ?? null };
        });
        lineData.push(...(await this.clawbackLines(tx, run.id, clawbacks)));
        if (lineData.length) await tx.bgAllocationLine.createMany({ data: lineData });
        const totals = await this.retotal(tx, run.id);
        await this.audit.record(tx, { actorId: user.id, action: 'ALLOCATION_RUN_PREPARED', entityType: 'bg_allocation_run', entityId: run.id, companyId, data: { runNo, receipts: receipts.length, clawbacks: clawbacks.length, ...totals } });
        return tx.bgAllocationRun.findUniqueOrThrow({ where: { id: run.id } });
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('RUN_IN_PROGRESS', 'An allocation run is already being prepared; approve or cancel it first', 409);
      throw e;
    }
  }

  /** Claw back a reversed receipt in the proportions its slice was allocated in the original run. */
  private async clawbackLines(tx: Tx, runId: string, clawbacks: (SourceRow & { run_id: string })[]) {
    const out: { runId: string; voteHeadId: string; ruleId: string | null; method: BgAllocationMethod; facilityId: string; payerId: string | null; serviceLine: string; amount: string; note: string }[] = [];
    for (const c of clawbacks) {
      const [orig] = await tx.$queryRaw<{ total: string }[]>`
        SELECT COALESCE(SUM(amount), 0)::text AS total FROM bg_allocation_sources
         WHERE run_id = ${c.run_id}::uuid AND kind = 'RECEIPT' AND facility_id = ${c.facility_id}::uuid
           AND payer_id IS NOT DISTINCT FROM ${c.payer_id}::uuid AND service_line = ${c.service_line}`;
      const lines = await tx.$queryRaw<{ vote_head_id: string; amount: string }[]>`
        SELECT vote_head_id, SUM(amount)::text AS amount FROM bg_allocation_lines
         WHERE run_id = ${c.run_id}::uuid AND method IN ('PERCENTAGE', 'FIXED', 'PRIORITY') AND facility_id = ${c.facility_id}::uuid
           AND payer_id IS NOT DISTINCT FROM ${c.payer_id}::uuid AND service_line = ${c.service_line}
         GROUP BY vote_head_id HAVING SUM(amount) > 0 ORDER BY vote_head_id`;
      const sliceTotal = d(orig.total);
      if (sliceTotal.lte(0) || !lines.length) continue;
      const allocated = lines.reduce((a, l) => a.plus(d(l.amount)), d(0));
      const claw = d(c.amount).times(allocated).div(sliceTotal).toDecimalPlaces(4, Decimal.ROUND_HALF_EVEN).neg();
      const parts = prorate(claw, lines.map((l) => ({ key: l.vote_head_id, weight: d(l.amount) })));
      for (const [vhId, amt] of parts) {
        if (!amt.isZero()) out.push({ runId, voteHeadId: vhId, ruleId: null, method: 'CLAWBACK', facilityId: c.facility_id, payerId: c.payer_id, serviceLine: c.service_line, amount: s4(amt), note: `Reversed receipt ${c.id}` });
      }
    }
    return out;
  }

  async addManualLine(user: AuthUser, runId: string, voteHeadId: string, amount: string, note: string) {
    return this.prisma.tx(async (tx) => {
      const run = await this.lockDraft(tx, user, runId, Permission.BUDGET_MANAGE);
      const vh = await tx.voteHead.findUnique({ where: { id: voteHeadId } });
      if (!vh || vh.companyId !== run.companyId || !vh.active) throw new DomainError('VALIDATION', 'Unknown or inactive vote head', 422);
      const amt = d(amount);
      if (amt.lte(0) || amt.gt(dec(run.unallocated))) throw new DomainError('INVALID_AMOUNT', `Manual allocation must be between 0 and the unallocated ${s4(dec(run.unallocated))}`, 422);
      const line = await tx.bgAllocationLine.create({ data: { runId, voteHeadId, method: 'MANUAL', amount: s4(amt), note, createdBy: user.id } });
      const totals = await this.retotal(tx, runId);
      await this.audit.record(tx, { actorId: user.id, action: 'ALLOCATION_MANUAL_LINE_ADDED', entityType: 'bg_allocation_run', entityId: runId, companyId: run.companyId, data: { voteHead: vh.code, amount: s4(amt), note, ...totals } });
      return line;
    });
  }

  async removeManualLine(user: AuthUser, runId: string, lineId: string) {
    return this.prisma.tx(async (tx) => {
      const run = await this.lockDraft(tx, user, runId, Permission.BUDGET_MANAGE);
      const line = await tx.bgAllocationLine.findUnique({ where: { id: lineId } });
      if (!line || line.runId !== runId || line.method !== 'MANUAL') throw NotFound('Manual allocation line', lineId);
      await tx.bgAllocationLine.delete({ where: { id: lineId } });
      const totals = await this.retotal(tx, runId);
      await this.audit.record(tx, { actorId: user.id, action: 'ALLOCATION_MANUAL_LINE_REMOVED', entityType: 'bg_allocation_run', entityId: runId, companyId: run.companyId, data: { lineId, ...totals } });
      return { ok: true };
    });
  }

  async approve(user: AuthUser, runId: string) {
    return this.prisma.tx(async (tx) => {
      const run = await this.lockDraft(tx, user, runId, Permission.BUDGET_APPROVE);
      if (run.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who prepared the allocation run cannot approve it', 403);
      const changed = await tx.$queryRaw<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM bg_allocation_sources s JOIN ar_allocations a ON a.id = s.ar_allocation_id
         WHERE s.run_id = ${runId}::uuid AND s.kind = 'RECEIPT' AND a.reversed_at IS NOT NULL`;
      if (changed[0].n > 0) throw new DomainError('SOURCES_CHANGED', `${changed[0].n} receipt(s) in this run were reversed after it was prepared; cancel it and prepare a new run`, 409);
      const out = await tx.bgAllocationRun.update({ where: { id: runId }, data: { status: 'APPROVED', approvedBy: user.id, approvedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'ALLOCATION_RUN_APPROVED', entityType: 'bg_allocation_run', entityId: runId, companyId: run.companyId, data: { runNo: run.runNo, totalSource: run.totalSource.toString(), allocated: run.allocated.toString(), unallocated: run.unallocated.toString() } });
      return out;
    });
  }

  /** Cancel a draft run; its receipts return to the pool for the next run. */
  async cancel(user: AuthUser, runId: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const run = await this.lockDraft(tx, user, runId, Permission.BUDGET_MANAGE);
      await tx.bgAllocationLine.deleteMany({ where: { runId } });
      await tx.bgAllocationSource.deleteMany({ where: { runId } });
      const out = await tx.bgAllocationRun.update({ where: { id: runId }, data: { status: 'CANCELLED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'ALLOCATION_RUN_CANCELLED', entityType: 'bg_allocation_run', entityId: runId, companyId: run.companyId, data: { reason, totalSource: run.totalSource.toString() } });
      return out;
    });
  }

  // ───────────── helpers ─────────────

  private async effectiveRules(tx: Tx, companyId: string, on: string): Promise<AllocRule[]> {
    const date = new Date(on);
    const rows = await tx.bgAllocationRule.findMany({ where: { companyId, active: true, effectiveFrom: { lte: date }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: date } }] } });
    const rules = rows.map(toEngineRule);
    const pri = rules.filter((r) => r.method === 'PRIORITY');
    if (pri.length) {
      const budget = await approvedBudgetFor(tx, companyId, date);
      if (budget) {
        const figs = new Map((await voteHeadFigures(tx, budget, pri.map((r) => r.voteHeadId))).map((f) => [f.voteHeadId, f]));
        // Several PRIORITY rules on one vote head share its unfunded need in priority order (the engine caps each).
        for (const r of pri) {
          const f = figs.get(r.voteHeadId);
          r.need = f ? Decimal.max(positionFigures(f).current.minus(f.allocated), d(0)) : d(0);
        }
      }
    }
    return rules;
  }

  private async retotal(tx: Tx, runId: string) {
    const [src] = await tx.$queryRaw<{ total: string }[]>`SELECT COALESCE(SUM(amount), 0)::text AS total FROM bg_allocation_sources WHERE run_id = ${runId}::uuid`;
    const [al] = await tx.$queryRaw<{ total: string }[]>`SELECT COALESCE(SUM(amount), 0)::text AS total FROM bg_allocation_lines WHERE run_id = ${runId}::uuid`;
    const totalSource = d(src.total);
    const allocated = d(al.total);
    const totals = { totalSource: s4(totalSource), allocated: s4(allocated), unallocated: s4(totalSource.minus(allocated)) };
    await tx.bgAllocationRun.update({ where: { id: runId }, data: totals });
    return totals;
  }

  private async lockDraft(tx: Tx, user: AuthUser, runId: string, perm: Permission) {
    const r0 = await tx.bgAllocationRun.findUnique({ where: { id: runId } });
    if (!r0) throw NotFound('Allocation run', runId);
    assertScope(user, perm, r0.companyId);
    await lockBudgets(tx, r0.companyId);
    const run = await tx.bgAllocationRun.findUniqueOrThrow({ where: { id: runId } });
    if (run.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Run is ${run.status}`, 409);
    return run;
  }
}

function toEngineRule(r: { id: string; voteHeadId: string; method: BgAllocationMethod; priority: number; pct: unknown; capAmount: unknown; payerId: string | null; serviceLine: string | null; facilityId: string | null }): AllocRule {
  return {
    id: r.id,
    voteHeadId: r.voteHeadId,
    method: r.method as AllocRule['method'],
    priority: r.priority,
    pct: r.pct ? d(String(r.pct)) : null,
    cap: r.capAmount ? d(String(r.capAmount)) : null,
    payerId: r.payerId,
    serviceLine: r.serviceLine,
    facilityId: r.facilityId,
  };
}
