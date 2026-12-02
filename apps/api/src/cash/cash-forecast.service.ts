import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { buildForecast, d, Decimal, ForecastFlow, Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { iso, s4 } from './cash-common';

const addDays = (s: string, n: number) => new Date(Date.parse(s + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);

/** How far back payer behaviour (delay beyond terms, rejection rate, patient collection) is measured. */
export const FORECAST_LOOKBACK_DAYS = 180;
const dec = (x: Prisma.Decimal | string | number | null | undefined) => d(x == null ? 0 : x.toString());

interface PayerStats { delayDays: number; rejectionRate: Decimal; receipts: number }

/**
 * 13-week (by default) cash forecast in the base currency. Opening = book (GL) balance of every bank account.
 * Inflows come from open receivables timed by each payer's own payment history; outflows from posted supplier
 * invoices, unpaid net pay, statutory deductions, doctor fund balances and approved refunds. Regular payroll not
 * yet received from PeopleTrack is projected from the last regular batch and flagged as an estimate.
 */
@Injectable()
export class CashForecastService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async forecast(user: AuthUser, companyId: string, asOf?: string, weeks = 13) {
    assertScope(user, Permission.CASH_READ, companyId);
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > 26) throw new DomainError('VALIDATION', 'weeks must be 1–26', 400);
    return this.build(companyId, asOf ?? iso(new Date()), weeks);
  }

  /** The forecast without a permission check, for snapshots, liquidity and the payment planning list. */
  async build(companyId: string, date: string, weeks = 13) {
    const horizonEnd = addDays(date, weeks * 7 - 1);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    const ccy = company.baseCurrency;
    const since = addDays(date, -FORECAST_LOOKBACK_DAYS);

    const [[bank], payerStats, [patient], ar, ap, net, liab, doctors, refunds, manual, lastRegular] = await Promise.all([
      this.prisma.$queryRaw<{ total: Prisma.Decimal; accounts: number }[]>`
        SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS total, COUNT(DISTINCT b.id)::int AS accounts
          FROM cb_bank_accounts b
          LEFT JOIN journal_lines jl ON jl.account_id = b.account_id AND jl.currency = b.currency
          LEFT JOIN journals j ON j.id = jl.journal_id
         WHERE b.company_id = ${companyId}::uuid AND b.active AND b.currency = ${ccy}
           AND (jl.id IS NULL OR (j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${date}::date))`,
      this.payerStats(companyId, since, date),
      this.prisma.$queryRaw<{ billed: Prisma.Decimal; collected: Prisma.Decimal }[]>`
        SELECT COALESCE(SUM(i.amount), 0) AS billed, COALESCE(SUM(i.amount_settled), 0) AS collected
          FROM ar_items i JOIN ar_invoices inv ON inv.id = i.invoice_id
         WHERE i.company_id = ${companyId}::uuid AND i.party = 'PATIENT' AND i.status <> 'REVERSED' AND i.currency = ${ccy}
           AND inv.invoice_date BETWEEN ${since}::date AND ${date}::date`,
      this.prisma.$queryRaw<{ id: string; party: 'PAYER' | 'PATIENT'; payer_id: string | null; due_date: Date; open: Prisma.Decimal; disputed: boolean; with_payer: boolean; ref: string }[]>`
        SELECT i.id, i.party, i.payer_id, i.due_date, inv.invoice_number AS ref,
               (i.amount - i.amount_settled - i.amount_credited - i.amount_written_off - i.amount_transferred) AS open,
               i.control_state = 'DISPUTED' AS disputed,
               EXISTS (SELECT 1 FROM ar_claim_lines cl JOIN ar_claims c ON c.id = cl.claim_id
                        WHERE cl.item_id = i.id AND c.status <> 'CLOSED' AND c.adjudicated_at IS NULL) AS with_payer
          FROM ar_items i JOIN ar_invoices inv ON inv.id = i.invoice_id
         WHERE i.company_id = ${companyId}::uuid AND i.currency = ${ccy} AND i.status IN ('POSTED', 'PARTIALLY_SETTLED')
           AND (i.amount - i.amount_settled - i.amount_credited - i.amount_written_off - i.amount_transferred) > 0`,
      this.prisma.apInvoice.findMany({
        where: { companyId, currency: ccy, kind: { in: ['INVOICE', 'PREPAYMENT'] }, status: { in: ['POSTED', 'PARTIALLY_SETTLED'] } },
        select: { id: true, invoiceNumber: true, dueDate: true, total: true, withholdingAmount: true, retentionAmount: true, retentionReleased: true, amountSettled: true, controlState: true },
      }),
      this.prisma.$queryRaw<{ pay_date: Date; batch_ref: string; open: Prisma.Decimal }[]>`
        SELECT b.pay_date, b.batch_ref, SUM(l.net_pay - l.paid_amount) AS open
          FROM pr_lines l JOIN pr_batches b ON b.id = l.batch_id
         WHERE b.company_id = ${companyId}::uuid AND b.currency = ${ccy} AND b.status IN ('POSTED', 'PARTIALLY_SETTLED', 'SETTLED')
           AND l.status IN ('UNPAID', 'PARTIALLY_PAID')
         GROUP BY b.pay_date, b.batch_ref`,
      this.prisma.$queryRaw<{ due_date: Date; creditor: string; period_code: string; open: Prisma.Decimal }[]>`
        SELECT l.due_date, c.name AS creditor, l.period_code, SUM(l.amount - l.settled) AS open
          FROM pr_liabilities l JOIN pr_creditors c ON c.id = l.creditor_id
         WHERE l.company_id = ${companyId}::uuid AND l.reversed_at IS NULL AND l.amount > l.settled
         GROUP BY l.due_date, c.name, l.period_code`,
      this.prisma.$queryRaw<{ code: string; balance: Prisma.Decimal }[]>`
        SELECT dr.code, SUM(m.amount) AS balance FROM dr_fund_movements m JOIN dr_doctors dr ON dr.id = m.doctor_id
         WHERE m.company_id = ${companyId}::uuid GROUP BY dr.code HAVING SUM(m.amount) > 0`,
      this.prisma.arRefund.findMany({ where: { companyId, currency: ccy, status: 'APPROVED' }, select: { refundNo: true, amount: true } }),
      this.prisma.cashForecastItem.findMany({ where: { companyId, currency: ccy, active: true, expectedOn: { lte: new Date(addDays(horizonEnd, 365)) } }, orderBy: { expectedOn: 'asc' } }),
      this.prisma.payrollBatch.findFirst({
        where: { companyId, currency: ccy, batchType: 'REGULAR', status: { in: ['POSTED', 'PARTIALLY_SETTLED', 'SETTLED'] } },
        orderBy: { payDate: 'desc' },
        include: { liabilities: { where: { reversedAt: null }, include: { creditor: { select: { name: true } } } } },
      }),
    ]);

    const flows: ForecastFlow[] = [];
    const atRisk = { disputed: d(0), rejectionHaircut: d(0), patientHaircut: d(0), onHoldPayables: d(0) };
    const patientRate = dec(patient.billed).gt(0) ? Decimal.min(1, dec(patient.collected).div(dec(patient.billed))) : d(1);
    for (const it of ar) {
      const open = dec(it.open);
      if (it.disputed) { atRisk.disputed = atRisk.disputed.plus(open); continue; }
      const due = iso(it.due_date);
      if (it.party === 'PATIENT') {
        const exp = open.mul(patientRate);
        atRisk.patientHaircut = atRisk.patientHaircut.plus(open.minus(exp));
        flows.push({ date: due, amount: s4(exp), direction: 'IN', category: 'AR_PATIENTS', ref: it.ref });
        continue;
      }
      const st = payerStats.get(it.payer_id ?? '') ?? { delayDays: 0, rejectionRate: d(0), receipts: 0 };
      const exp = it.with_payer ? open.mul(d(1).minus(st.rejectionRate)) : open;
      atRisk.rejectionHaircut = atRisk.rejectionHaircut.plus(open.minus(exp));
      flows.push({ date: addDays(due, st.delayDays), amount: s4(exp), direction: 'IN', category: 'AR_PAYERS', ref: it.ref });
    }
    for (const inv of ap) {
      const open = dec(inv.total).minus(dec(inv.withholdingAmount)).minus(dec(inv.retentionAmount).minus(dec(inv.retentionReleased))).minus(dec(inv.amountSettled));
      if (open.lte(0)) continue;
      if (inv.controlState !== 'NONE') { atRisk.onHoldPayables = atRisk.onHoldPayables.plus(open); continue; }
      flows.push({ date: iso(inv.dueDate), amount: s4(open), direction: 'OUT', category: 'AP_SUPPLIERS', ref: inv.invoiceNumber });
    }
    for (const n of net) flows.push({ date: iso(n.pay_date), amount: s4(dec(n.open)), direction: 'OUT', category: 'PAYROLL_NET', ref: n.batch_ref });
    for (const l of liab) flows.push({ date: iso(l.due_date), amount: s4(dec(l.open)), direction: 'OUT', category: 'STATUTORY', ref: `${l.creditor} ${l.period_code}` });
    const monthEnd = (s: string) => { const t = new Date(s + 'T00:00:00Z'); return iso(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0))); };
    for (const dr of doctors) flows.push({ date: monthEnd(date), amount: s4(dec(dr.balance)), direction: 'OUT', category: 'DOCTORS', ref: dr.code });
    for (const r of refunds) flows.push({ date, amount: s4(dec(r.amount)), direction: 'OUT', category: 'REFUNDS', ref: r.refundNo });
    for (const m of manual) flows.push({ date: iso(m.expectedOn), amount: s4(dec(m.amount)), direction: m.direction as 'IN' | 'OUT', category: m.direction === 'IN' ? 'MANUAL_IN' : 'MANUAL_OUT', ref: m.description });

    // Projected regular payroll for the months in the horizon that PeopleTrack has not sent yet.
    const projected: { period: string; payDate: string; net: string; statutory: string }[] = [];
    if (lastRegular) {
      const pay = new Date(lastRegular.payDate);
      for (let k = 1; k <= 7; k++) {
        const y = pay.getUTCFullYear();
        const m = pay.getUTCMonth() + k;
        const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
        const pd = iso(new Date(Date.UTC(y, m, Math.min(pay.getUTCDate(), last))));
        if (pd > horizonEnd) break;
        if (pd < date) continue;
        const period = pd.slice(0, 7);
        const exists = await this.prisma.payrollBatch.count({ where: { companyId, batchType: 'REGULAR', periodCode: period, status: { notIn: ['SUPERSEDED', 'REVERSED'] } } });
        if (exists) continue;
        const statutory = lastRegular.liabilities.reduce((s, l) => s.plus(dec(l.amount)), d(0));
        flows.push({ date: pd, amount: s4(dec(lastRegular.netTotal)), direction: 'OUT', category: 'PAYROLL_PROJECTED', ref: `${period} (estimate)` });
        const lastDue = lastRegular.liabilities[0]?.dueDate;
        if (statutory.gt(0) && lastDue) {
          const due = new Date(lastDue);
          const dueNext = iso(new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth() + k, Math.min(due.getUTCDate(), 28))));
          flows.push({ date: dueNext, amount: s4(statutory), direction: 'OUT', category: 'STATUTORY_PROJECTED', ref: `${period} (estimate)` });
        }
        projected.push({ period, payDate: pd, net: s4(dec(lastRegular.netTotal)), statutory: s4(statutory) });
      }
    }

    const result = buildForecast(date, weeks, s4(dec(bank.total)), flows);
    const overdue = (dir: 'IN' | 'OUT') => s4(flows.filter((f) => f.direction === dir && f.date < date).reduce((s, f) => s.plus(d(f.amount)), d(0)));
    return {
      ...result,
      currency: ccy,
      bankAccounts: bank.accounts,
      assumptions: {
        lookbackDays: FORECAST_LOOKBACK_DAYS,
        patientCollectionRate: patientRate.toFixed(4),
        payers: [...payerStats.entries()].map(([payerId, s]) => ({ payerId, avgDelayDays: s.delayDays, rejectionRate: s.rejectionRate.toFixed(4), receipts: s.receipts })),
        projectedPayroll: projected,
      },
      overdueIncludedInWeek1: { inflows: overdue('IN'), outflows: overdue('OUT') },
      excluded: { disputedReceivables: s4(atRisk.disputed), rejectionHaircut: s4(atRisk.rejectionHaircut), patientHaircut: s4(atRisk.patientHaircut), payablesOnHold: s4(atRisk.onHoldPayables) },
      manualItems: manual.map((m) => ({ ...m, expectedOn: iso(m.expectedOn), amount: s4(dec(m.amount)) })),
    };
  }

  /** Per payer: amount-weighted days paid beyond due date, and rejected ÷ claimed on claims adjudicated in the window. */
  private async payerStats(companyId: string, since: string, until: string): Promise<Map<string, PayerStats>> {
    const [delays, rejections] = await Promise.all([
      this.prisma.$queryRaw<{ payer_id: string; delay: number | null; n: number }[]>`
        SELECT i.payer_id, (SUM(a.amount * GREATEST(0, r.received_date - i.due_date)) / NULLIF(SUM(a.amount), 0))::float8 AS delay, COUNT(DISTINCT r.id)::int AS n
          FROM ar_allocations a JOIN ar_remittances r ON r.id = a.remittance_id JOIN ar_items i ON i.id = a.item_id
         WHERE i.company_id = ${companyId}::uuid AND i.party = 'PAYER' AND a.reversed_at IS NULL
           AND r.received_date BETWEEN ${since}::date AND ${until}::date
         GROUP BY i.payer_id`,
      this.prisma.$queryRaw<{ payer_id: string; claimed: Prisma.Decimal; rejected: Prisma.Decimal }[]>`
        SELECT payer_id, SUM(claimed_amount) AS claimed, SUM(rejected_amount) AS rejected FROM ar_claims
         WHERE company_id = ${companyId}::uuid AND adjudicated_at BETWEEN ${since}::date AND ${until}::date
         GROUP BY payer_id`,
    ]);
    const out = new Map<string, PayerStats>();
    for (const r of delays) out.set(r.payer_id, { delayDays: Math.round(r.delay ?? 0), rejectionRate: d(0), receipts: r.n });
    for (const r of rejections) {
      const cur = out.get(r.payer_id) ?? { delayDays: 0, rejectionRate: d(0), receipts: 0 };
      cur.rejectionRate = dec(r.claimed).gt(0) ? Decimal.min(1, dec(r.rejected).div(dec(r.claimed))) : d(0);
      out.set(r.payer_id, cur);
    }
    return out;
  }

  // ── manual items ──

  async listItems(user: AuthUser, companyId: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const rows = await this.prisma.cashForecastItem.findMany({ where: { companyId }, orderBy: [{ active: 'desc' }, { expectedOn: 'asc' }], take: 500 });
    return rows.map((m) => ({ ...m, expectedOn: iso(m.expectedOn), amount: s4(dec(m.amount)) }));
  }

  async createItem(user: AuthUser, x: { companyId: string; expectedOn: string; direction: 'IN' | 'OUT'; amount: string; description: string; currency?: string }) {
    assertScope(user, Permission.CASH_MANAGE, x.companyId);
    if (d(x.amount).lte(0)) throw new DomainError('VALIDATION', 'Amount must be above zero', 422);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: x.companyId }, select: { baseCurrency: true } });
    const currency = x.currency ?? company.baseCurrency;
    if (currency !== company.baseCurrency) throw new DomainError('VALIDATION', `The forecast is in ${company.baseCurrency}`, 422);
    return this.prisma.$transaction(async (tx) => {
      const m = await tx.cashForecastItem.create({ data: { companyId: x.companyId, expectedOn: new Date(x.expectedOn), direction: x.direction, amount: x.amount, currency, description: x.description, createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'FORECAST_ITEM_CREATED', entityType: 'cb_forecast_item', entityId: m.id, companyId: x.companyId, data: { expectedOn: x.expectedOn, direction: x.direction, amount: x.amount, description: x.description } });
      return m;
    });
  }

  async deactivateItem(user: AuthUser, id: string) {
    const m = await this.prisma.cashForecastItem.findUnique({ where: { id } });
    if (!m) throw NotFound('Forecast item', id);
    assertScope(user, Permission.CASH_MANAGE, m.companyId);
    return this.prisma.$transaction(async (tx) => {
      const out = await tx.cashForecastItem.update({ where: { id }, data: { active: false } });
      await this.audit.record(tx, { actorId: user.id, action: 'FORECAST_ITEM_REMOVED', entityType: 'cb_forecast_item', entityId: id, companyId: m.companyId, data: {} });
      return out;
    });
  }
}
