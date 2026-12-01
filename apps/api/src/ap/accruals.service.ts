import { Injectable } from '@nestjs/common';
import { AccrualLine } from '@prisma/client';
import { d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { JournalsService, LineInput } from '../ledger/journals.service';
import { approvedRateOn } from '../ledger/fx-rates.service';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { dec, iso, resolveAccounts, s4 } from './ap-common';

export const ACCRUAL_SOURCE = 'accrual_run';
export const AP_ACCRUALS = 'AP_ACCRUALS';

export interface AccrualPreviewLine {
  poId: string;
  poLineId: string;
  poNumber: string;
  lineRef: string;
  supplierId: string;
  supplierName: string;
  facilityId: string;
  accountId: string;
  accountCode: string;
  expenseKey: string;
  description: string;
  currency: string;
  qtyReceived: string;
  qtyInvoiced: string;
  qtyAccrued: string;
  unitPrice: string;
  amount: string;
  fxRate: string;
  baseAmount: string;
}

const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * Received-not-invoiced accrual (A-CLOSE-04). At a period end, every PO line where more has been received (net of
 * returns) than invoiced by posted supplier invoices, both counted by document date up to the period end, is accrued
 * at the PO price, net of VAT: DR the line's expense account / CR Goods and services received not invoiced (AP_ACCRUALS).
 * One person prepares, another approves; approval re-checks the figures, posts at the period end and reverses on the
 * next day, so the supplier invoice books the cost when it arrives. Accrual journals are left out of budget actuals,
 * because the budget already counts received-not-invoiced goods as encumbrances.
 */
@Injectable()
export class AccrualsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
  ) {}

  /** What would be accrued at a date. Throws when a line has no account mapping or a foreign line has no approved rate. */
  async compute(tx: Tx | PrismaService, companyId: string, asOf: string): Promise<AccrualPreviewLine[]> {
    const r = await this.measure(tx, companyId, asOf);
    if (r.problems.length) throw r.problems[0].error;
    return r.lines;
  }

  /**
   * Same as compute(), but a line that cannot be valued (no expense mapping, or no approved closing rate) is returned
   * without an account or rate and listed under problems, so the screen and the close checklist can say what to fix.
   */
  async measure(tx: Tx | PrismaService, companyId: string, asOf: string): Promise<{ lines: AccrualPreviewLine[]; problems: { message: string; error: DomainError }[] }> {
    const rows = await tx.$queryRaw<
      { po_id: string; po_line_id: string; po_number: string; line_ref: string; supplier_id: string; supplier_name: string; facility_id: string; expense_key: string | null; description: string; currency: string; unit_price: string; received: string; invoiced: string }[]
    >`
      WITH rec AS (
        SELECT gl.po_line_id, SUM(gl.qty_accepted) AS q
          FROM goods_receipt_lines gl JOIN goods_receipts g ON g.id = gl.receipt_id
         WHERE g.company_id = ${companyId}::uuid AND g.received_date <= ${asOf}::date
         GROUP BY gl.po_line_id),
      ret AS (
        SELECT rl.po_line_id, SUM(rl.qty_returned) AS q
          FROM goods_return_lines rl JOIN goods_returns r ON r.id = rl.return_id
         WHERE r.company_id = ${companyId}::uuid AND r.return_date <= ${asOf}::date
         GROUP BY rl.po_line_id),
      inv AS (
        SELECT il.po_line_id, SUM(CASE WHEN i.kind = 'CREDIT_NOTE' THEN -il.qty ELSE il.qty END) AS q
          FROM ap_invoice_lines il JOIN ap_invoices i ON i.id = il.invoice_id
         WHERE i.company_id = ${companyId}::uuid AND il.po_line_id IS NOT NULL
           AND i.status IN ('POSTED', 'PARTIALLY_SETTLED', 'SETTLED') AND i.invoice_date <= ${asOf}::date
         GROUP BY il.po_line_id)
      SELECT po.id AS po_id, pl.id AS po_line_id, po.po_number, pl.line_ref, po.supplier_id, s.name AS supplier_name, po.facility_id,
             pl.expense_key, pl.description, po.currency, pl.unit_price::text AS unit_price,
             (COALESCE(rec.q, 0) - COALESCE(ret.q, 0))::text AS received, COALESCE(inv.q, 0)::text AS invoiced
        FROM purchase_order_lines pl
        JOIN purchase_orders po ON po.id = pl.po_id
        JOIN suppliers s ON s.id = po.supplier_id
        LEFT JOIN rec ON rec.po_line_id = pl.id
        LEFT JOIN ret ON ret.po_line_id = pl.id
        LEFT JOIN inv ON inv.po_line_id = pl.id
       WHERE po.company_id = ${companyId}::uuid
         AND COALESCE(rec.q, 0) - COALESCE(ret.q, 0) - COALESCE(inv.q, 0) > 0
       ORDER BY po.po_number, pl.line_ref`;
    if (!rows.length) return { lines: [], problems: [] };
    const problems: { message: string; error: DomainError }[] = [];
    const keyOf = (k: string | null) => k ?? 'AP_EXPENSE:DEFAULT';
    const keys = [...new Set(rows.map((r) => keyOf(r.expense_key)))];
    const acct = new Map((await tx.accountMapping.findMany({ where: { companyId, mappingKey: { in: keys } } })).map((m) => [m.mappingKey, m.accountId]));
    const unmapped = keys.filter((k) => !acct.has(k));
    if (unmapped.length) problems.push({ message: `No account mapping for ${unmapped.join(', ')}`, error: new DomainError('MISSING_MAPPING', `Missing account mapping(s): ${unmapped.join(', ')}`) });
    const accounts = new Map((await tx.account.findMany({ where: { id: { in: [...acct.values()] } }, select: { id: true, code: true } })).map((a) => [a.id, a.code]));
    const rates = new Map<string, Decimal | null>();
    for (const ccy of new Set(rows.map((r) => r.currency))) {
      try {
        rates.set(ccy, (await approvedRateOn(tx, companyId, ccy, asOf)).rate);
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        rates.set(ccy, null);
        problems.push({ message: `No approved ${ccy} closing rate on or shortly before ${asOf}`, error: e });
      }
    }
    const lines = rows.map((r) => {
      const qtyAccrued = d(r.received).minus(d(r.invoiced));
      const amount = qtyAccrued.times(d(r.unit_price));
      const rate = rates.get(r.currency);
      const accountId = acct.get(keyOf(r.expense_key)) ?? '';
      return {
        poId: r.po_id,
        poLineId: r.po_line_id,
        poNumber: r.po_number,
        lineRef: r.line_ref,
        supplierId: r.supplier_id,
        supplierName: r.supplier_name,
        facilityId: r.facility_id,
        accountId,
        accountCode: accounts.get(accountId) ?? '',
        expenseKey: keyOf(r.expense_key),
        description: r.description,
        currency: r.currency,
        qtyReceived: s4(d(r.received)),
        qtyInvoiced: s4(d(r.invoiced)),
        qtyAccrued: s4(qtyAccrued),
        unitPrice: s4(d(r.unit_price)),
        amount: s4(amount),
        fxRate: rate ? rate.toFixed(10) : '',
        baseAmount: rate ? s4(amount.times(rate)) : '',
      };
    });
    return { lines, problems };
  }

  async preview(user: AuthUser, companyId: string, periodId: string) {
    assertScope(user, Permission.LEDGER_READ, companyId);
    const p = await this.period(companyId, periodId);
    const asOf = iso(p.endDate);
    const { lines, problems } = await this.measure(this.prisma, companyId, asOf);
    const total = problems.length ? null : s4(lines.reduce((a, l) => a.plus(d(l.baseAmount)), d(0)));
    return { period: { id: p.id, code: p.code, status: p.status }, asOf, reversalDate: nextDay(asOf), lines, problems: problems.map((x) => x.message), totalBase: total };
  }

  /** Prepare an accrual run for a period (its end date). Needs journal:create; one live run per period. */
  async prepare(user: AuthUser, input: { companyId: string; periodId: string; note?: string }) {
    assertScope(user, Permission.JOURNAL_CREATE, input.companyId);
    try {
      return await this.prisma.tx(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'accrual:' + input.companyId}))`;
        const p = await tx.fiscalPeriod.findUnique({ where: { id: input.periodId } });
        if (!p || p.companyId !== input.companyId) throw NotFound('Period', input.periodId);
        if (p.status !== 'OPEN') throw new DomainError('PERIOD_NOT_OPEN', `Period ${p.code} is ${p.status}`, 409);
        const live = await tx.accrualRun.findFirst({ where: { periodId: p.id, status: { in: ['DRAFT', 'POSTED'] } } });
        if (live) throw new DomainError('DUPLICATE', `Accrual ${live.runNo} for ${p.code} is already ${live.status}`, 409, { id: live.id });
        const asOf = iso(p.endDate);
        const lines = await this.compute(tx, input.companyId, asOf);
        if (!lines.length) throw new DomainError('NOTHING_TO_ACCRUE', `Nothing was received and not invoiced at ${asOf}`, 422);
        await resolveAccounts(tx, input.companyId, [AP_ACCRUALS]);
        const runNo = await this.nextNumber(tx, input.companyId);
        const total = lines.reduce((a, l) => a.plus(d(l.baseAmount)), d(0));
        const run = await tx.accrualRun.create({
          data: {
            companyId: input.companyId, periodId: p.id, runNo, asOfDate: p.endDate, reversalDate: new Date(nextDay(asOf)), totalBase: s4(total), note: input.note ?? null, createdBy: user.id,
            lines: { create: lines.map(({ supplierName: _s, accountCode: _a, ...l }) => l) },
          },
          include: { lines: true },
        });
        await this.audit.record(tx, { actorId: user.id, action: 'ACCRUAL_PREPARED', entityType: 'accrual_run', entityId: run.id, companyId: input.companyId, data: { runNo, period: p.code, asOf, total: s4(total), lines: lines.length } });
        return run;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('DUPLICATE', 'An accrual for this period is already waiting or posted', 409);
      throw e;
    }
  }

  /** A second person approves: figures are recomputed and must match, then the accrual posts and reverses next day. */
  async approve(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.accrualRun.findUnique({ where: { id } });
      if (!r0) throw NotFound('Accrual', id);
      assertScope(user, Permission.JOURNAL_APPROVE, r0.companyId);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'accrual:' + r0.companyId}))`;
      const r = await tx.accrualRun.findUniqueOrThrow({ where: { id }, include: { lines: true } });
      if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Accrual is ${r.status}`, 409);
      if (r.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who prepared the accrual cannot approve it', 403);
      const asOf = iso(r.asOfDate);
      const now = await this.compute(tx, r.companyId, asOf);
      if (!sameLines(r.lines, now)) {
        throw new DomainError('STALE_ACCRUAL', `Receipts, returns, invoices or rates up to ${asOf} changed after ${r.runNo} was prepared. Reject it and prepare it again.`, 409);
      }
      const acct = await resolveAccounts(tx, r.companyId, [AP_ACCRUALS]);
      const liability = acct.get(AP_ACCRUALS)!;
      const lines: LineInput[] = [];
      const credits = new Map<string, { facilityId: string; currency: string; fxRate: string; amount: Decimal }>();
      for (const l of r.lines) {
        const dims = { accrual_run: r.runNo, po_number: l.poNumber, po_line: l.lineRef, supplier_id: l.supplierId };
        lines.push({ accountId: l.accountId, currency: l.currency, fxRate: l.fxRate.toString(), debit: s4(dec(l.amount)), credit: '0', facilityId: l.facilityId, description: `Received not invoiced ${l.poNumber}/${l.lineRef}`, dimensions: dims });
        const k = `${l.facilityId}|${l.currency}`;
        const c = credits.get(k) ?? { facilityId: l.facilityId, currency: l.currency, fxRate: l.fxRate.toString(), amount: d(0) };
        c.amount = c.amount.plus(dec(l.amount));
        credits.set(k, c);
      }
      for (const c of credits.values()) {
        lines.push({ accountId: liability, currency: c.currency, fxRate: c.fxRate, debit: '0', credit: s4(c.amount), facilityId: c.facilityId, description: `Goods and services received not invoiced at ${asOf}`, dimensions: { accrual_run: r.runNo } });
      }
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: r.companyId,
        journalDate: asOf,
        description: `Received-not-invoiced accrual ${r.runNo} at ${asOf}`,
        idempotencyKey: `ACCRUAL:${r.id}`,
        source: 'FINTRACK',
        sourceEntityType: ACCRUAL_SOURCE,
        sourceEntityId: r.id,
        lines,
      });
      const rev = await this.journals.reverseInTx(tx, journal, user.id, `automatic reversal of ${r.runNo}`, iso(r.reversalDate));
      const out = await tx.accrualRun.update({ where: { id }, data: { status: 'POSTED', decidedBy: user.id, decidedAt: new Date(), journalId: journal.id, reversalJournalId: rev.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'ACCRUAL_POSTED', entityType: 'accrual_run', entityId: id, companyId: r.companyId, data: { runNo: r.runNo, total: r.totalBase.toString(), journalId: journal.id, reversalJournalId: rev.id } });
      return out;
    });
  }

  /** The preparer cancels their own run; anyone else with journal:approve rejects it. */
  async reject(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.accrualRun.findUnique({ where: { id } });
      if (!r0) throw NotFound('Accrual', id);
      const byMaker = r0.createdBy === user.id;
      assertScope(user, byMaker ? Permission.JOURNAL_CREATE : Permission.JOURNAL_APPROVE, r0.companyId);
      await tx.$queryRaw`SELECT id FROM accrual_runs WHERE id = ${id}::uuid FOR UPDATE`;
      const r = await tx.accrualRun.findUniqueOrThrow({ where: { id } });
      if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Accrual is ${r.status}`, 409);
      const out = await tx.accrualRun.update({ where: { id }, data: { status: byMaker ? 'CANCELLED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: byMaker ? 'ACCRUAL_CANCELLED' : 'ACCRUAL_REJECTED', entityType: 'accrual_run', entityId: id, companyId: r.companyId, data: { reason } });
      return out;
    });
  }

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.LEDGER_READ, companyId);
    const runs = await this.prisma.accrualRun.findMany({ where: { companyId }, orderBy: [{ asOfDate: 'desc' }, { createdAt: 'desc' }], take: 200, include: { _count: { select: { lines: true } } } });
    const periods = new Map((await this.prisma.fiscalPeriod.findMany({ where: { id: { in: [...new Set(runs.map((r) => r.periodId))] } }, select: { id: true, code: true } })).map((p) => [p.id, p.code]));
    return runs.map((r) => ({ ...r, periodCode: periods.get(r.periodId) ?? null }));
  }

  async get(user: AuthUser, id: string) {
    const r = await this.prisma.accrualRun.findUnique({ where: { id }, include: { lines: { orderBy: [{ poNumber: 'asc' }, { lineRef: 'asc' }] } } });
    if (!r) throw NotFound('Accrual', id);
    assertScope(user, Permission.LEDGER_READ, r.companyId);
    const [suppliers, accounts, journals, period] = await Promise.all([
      this.prisma.supplier.findMany({ where: { id: { in: [...new Set(r.lines.map((l) => l.supplierId))] } }, select: { id: true, code: true, name: true } }),
      this.prisma.account.findMany({ where: { id: { in: [...new Set(r.lines.map((l) => l.accountId))] } }, select: { id: true, code: true, name: true } }),
      this.prisma.journal.findMany({ where: { id: { in: [r.journalId, r.reversalJournalId].filter((x): x is string => !!x) } }, select: { id: true, journalNo: true, journalDate: true } }),
      this.prisma.fiscalPeriod.findUnique({ where: { id: r.periodId }, select: { code: true } }),
    ]);
    const sm = new Map(suppliers.map((s) => [s.id, s]));
    const am = new Map(accounts.map((a) => [a.id, a]));
    return {
      ...r,
      periodCode: period?.code ?? null,
      lines: r.lines.map((l) => ({ ...l, supplier: sm.get(l.supplierId) ?? null, account: am.get(l.accountId) ?? null })),
      journal: journals.find((j) => j.id === r.journalId) ?? null,
      reversalJournal: journals.find((j) => j.id === r.reversalJournalId) ?? null,
    };
  }

  private async period(companyId: string, periodId: string) {
    const p = await this.prisma.fiscalPeriod.findUnique({ where: { id: periodId } });
    if (!p || p.companyId !== companyId) throw NotFound('Period', periodId);
    return p;
  }

  private async nextNumber(tx: Tx, companyId: string): Promise<string> {
    await tx.documentSequence.upsert({ where: { companyId_docType: { companyId, docType: 'ACCRUAL' } }, update: {}, create: { companyId, docType: 'ACCRUAL', prefix: 'ACR' } });
    const rows = await tx.$queryRaw<{ n: number; prefix: string }[]>`
      UPDATE document_sequences SET next_value = next_value + 1
       WHERE company_id = ${companyId}::uuid AND doc_type = 'ACCRUAL'
       RETURNING next_value - 1 AS n, prefix`;
    return `${rows[0].prefix}-${String(rows[0].n).padStart(6, '0')}`;
  }
}

function sameLines(saved: AccrualLine[], now: AccrualPreviewLine[]): boolean {
  if (saved.length !== now.length) return false;
  const m = new Map(now.map((l) => [l.poLineId, l]));
  return saved.every((s) => {
    const n = m.get(s.poLineId);
    return !!n && dec(s.qtyAccrued).eq(d(n.qtyAccrued)) && dec(s.amount).eq(d(n.amount)) && dec(s.fxRate).eq(d(n.fxRate)) && s.accountId === n.accountId;
  });
}
