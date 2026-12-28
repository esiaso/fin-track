import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { d, Decimal, FindingDomain, numberKey, positionFigures } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { sha256 } from '../common/hash';
import { approvedBudgetFor, NOT_ACCRUAL, voteHeadFigures } from '../budgets/budgets-common';
import { bookCashOn } from '../cash/cash-common';
import { CashForecastService } from '../cash/cash-forecast.service';
import { addDays, addMonths, dec, iso, monthEnd, monthStart, s4 } from './intelligence-common';

/** A source record as FinTrack knows it, kept here while the engine sees only its id, date and amount. */
export interface SourceRecord { entityType: string; entityId: string; reference: string; date: string; amount: string; involved: string[] }
export interface Control { name: string; ledger: string; used: string; ties: boolean }
export interface Subject { domain: FindingDomain; label: string; path?: string; accountId?: string; facilityId?: string | null; departmentId?: string | null; voteHeadId?: string; period?: string }

const MAX_ROWS = 60_000;
const HISTORY_DAYS = 365;
const control = (name: string, ledger: Decimal, used: Decimal): Control => ({ name, ledger: s4(ledger), used: s4(used), ties: ledger.minus(used).abs().lt('0.01') });

/**
 * Collects what the engine analyses. Everything runs in one READ ONLY, repeatable-read transaction: PostgreSQL itself
 * refuses any write, and the control totals are taken from the same moment as the records they are compared with.
 */
@Injectable()
export class SourcesService {
  constructor(private readonly prisma: PrismaService, private readonly forecast: CashForecastService) {}

  private read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return fn(tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 110_000, maxWait: 10_000 },
    );
  }

  // ───────────── transactions and spending trends ─────────────

  anomalies(companyId: string, asOf: string, materiality: string, dualReleaseAbove: string, currency: string) {
    return this.read(async (tx) => {
      const since = addDays(asOf, -HISTORY_DAYS);
      const records = new Map<string, SourceRecord>();
      const transactions: Record<string, unknown>[] = [];
      const notes: string[] = [];
      const counts: Record<string, number> = {};
      const take = <R extends { id: string; date: Date; amount: string; reference: string; people?: (string | null)[] | null }>(
        kind: string, label: string, rows: R[], entity: (r: R) => [string, string], extra: (r: R) => Record<string, unknown>,
      ) => {
        if (rows.length === MAX_ROWS) notes.push(`Only the latest ${MAX_ROWS} ${label} were read.`);
        counts[label] = rows.length;
        for (const r of rows) {
          const [entityType, entityId] = entity(r);
          records.set(r.id, { entityType, entityId, reference: r.reference, date: iso(r.date), amount: r.amount, involved: [...new Set((r.people ?? []).filter((p): p is string => !!p && p !== SYSTEM_ACTOR_ID))] });
          transactions.push({ id: r.id, kind, date: iso(r.date), amount: r.amount, ...extra(r) });
        }
      };

      take('AP_INVOICE', 'supplier invoices', await tx.$queryRaw<{ id: string; date: Date; amount: string; reference: string; party: string; facility: string; account: string | null; people: string[] }[]>`
        SELECT i.id, i.invoice_date AS date, ROUND(i.total * i.fx_rate, 4)::text AS amount, i.invoice_number AS reference, i.supplier_id AS party, i.facility_id AS facility,
               (SELECT jl.account_id FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
                 WHERE jl.journal_id = i.journal_id AND a.type = 'EXPENSE' ORDER BY jl.base_debit DESC, jl.line_no LIMIT 1) AS account,
               ARRAY[i.prepared_by, i.approved_by] AS people
          FROM ap_invoices i
         WHERE i.company_id = ${companyId}::uuid AND i.kind = 'INVOICE' AND i.status <> 'REVERSED' AND i.total > 0
           AND i.invoice_date BETWEEN ${since}::date AND ${asOf}::date
           AND NOT EXISTS (SELECT 1 FROM ap_invoices c WHERE c.credit_for_id = i.id AND c.status <> 'REVERSED' AND c.total >= i.total)
         ORDER BY i.invoice_date DESC, i.id LIMIT ${MAX_ROWS}`,
      (r) => ['ap_invoice', r.id], (r) => ({ party: r.party, facility: r.facility, account: r.account, number_key: numberKey(r.reference).slice(0, 200) || null }));

      take('AP_PAYMENT', 'supplier payments', await tx.$queryRaw<{ id: string; date: Date; amount: string; reference: string; run_id: string; number: string; bank_reference: string | null; party: string; party_since: Date; facility: string; people: string[] }[]>`
        SELECT it.id, r.payment_date AS date, ROUND(it.net_paid * i.fx_rate, 4)::text AS amount, r.run_no || ' / ' || i.invoice_number AS reference, r.id AS run_id,
               i.invoice_number AS number, it.bank_reference, i.supplier_id AS party, s.created_at AS party_since, i.facility_id AS facility, ARRAY[r.created_by, r.approved_by] AS people
          FROM ap_payment_run_items it JOIN ap_payment_runs r ON r.id = it.run_id JOIN ap_invoices i ON i.id = it.invoice_id JOIN suppliers s ON s.id = i.supplier_id
         WHERE r.company_id = ${companyId}::uuid AND it.status = 'PAID' AND it.net_paid > 0 AND r.payment_date BETWEEN ${since}::date AND ${asOf}::date
         ORDER BY r.payment_date DESC, it.id LIMIT ${MAX_ROWS}`,
      (r) => ['ap_payment_run', r.run_id],
      (r) => ({ party: r.party, party_since: iso(r.party_since), facility: r.facility, group: r.run_id, number_key: numberKey(r.number).slice(0, 200) || null, same_key: r.bank_reference ? sha256(r.bank_reference) : null }));

      // Only receipts whose payment reference and amount occur more than once: nothing else is asked about receipts.
      take('RECEIPT', 'receipts sharing a payment reference', await tx.$queryRaw<{ id: string; date: Date; amount: string; reference: string; payment_reference: string; party: string | null; facility: string | null; people: string[] }[]>`
        SELECT * FROM (
          SELECT r.id, r.received_date AS date, ROUND(r.amount * r.fx_rate, 4)::text AS amount, r.reference, r.payment_reference, r.payer_id AS party, r.facility_id AS facility, ARRAY[r.created_by] AS people,
                 COUNT(*) OVER (PARTITION BY upper(r.payment_reference), r.amount, r.currency) AS n
            FROM ar_remittances r
           WHERE r.company_id = ${companyId}::uuid AND r.payment_reference IS NOT NULL AND r.amount > 0 AND r.received_date BETWEEN ${since}::date AND ${asOf}::date) x
         WHERE n > 1 ORDER BY date DESC, id LIMIT ${MAX_ROWS}`,
      (r) => ['ar_remittance', r.id], (r) => ({ party: r.party, facility: r.facility, same_key: sha256(r.payment_reference.toUpperCase()) }));

      take('BANK_LINE', 'bank statement lines', await tx.$queryRaw<{ id: string; date: Date; amount: string; reference: string; dir: 'IN' | 'OUT'; bank: string; facility: string | null; same: string | null; status: string }[]>`
        SELECT l.id, l.txn_date AS date, ABS(l.amount)::text AS amount, b.code || ' ' || to_char(l.txn_date, 'YYYY-MM-DD') || COALESCE(' ' || l.reference, '') AS reference,
               CASE WHEN l.amount > 0 THEN 'IN' ELSE 'OUT' END AS dir, b.id AS bank, b.facility_id AS facility, l.status::text AS status,
               COALESCE(l.bank_txn_id, CASE WHEN l.reference <> '' THEN l.txn_date::text || '|' || l.reference || '|' || l.description END) AS same
          FROM cb_statement_lines l JOIN cb_bank_accounts b ON b.id = l.bank_account_id
         WHERE b.company_id = ${companyId}::uuid AND b.currency = ${currency} AND l.amount <> 0 AND l.txn_date BETWEEN ${addDays(asOf, -180)}::date AND ${asOf}::date
         ORDER BY l.txn_date DESC, l.id LIMIT ${MAX_ROWS}`,
      (r) => ['cb_statement_line', r.id], (r) => ({ facility: r.facility, group: r.bank, direction: r.dir, same_key: r.same ? sha256(r.same) : null, flags: r.status === 'UNMATCHED' ? ['UNMATCHED'] : [] }));

      take('JOURNAL', 'manual journals', await tx.$queryRaw<{ id: string; date: Date; amount: string; reference: string; created_local: string; facility: string | null; account: string | null; digest: string; revenue: boolean; people: string[] }[]>`
        SELECT j.id, j.journal_date AS date, SUM(jl.base_debit)::text AS amount, COALESCE(j.journal_no, 'Journal') AS reference, j.facility_id AS facility,
               to_char(j.created_at AT TIME ZONE 'Africa/Nairobi', 'YYYY-MM-DD"T"HH24:MI:SS') AS created_local,
               (array_agg(jl.account_id ORDER BY (a.type = 'EXPENSE') DESC, jl.base_debit DESC, jl.line_no))[1] AS account,
               string_agg(jl.account_id::text || ':' || jl.base_debit::text || ':' || jl.base_credit::text || ':' || COALESCE(jl.facility_id::text, ''), '|' ORDER BY jl.account_id, jl.base_debit, jl.base_credit, jl.facility_id) AS digest,
               bool_or(a.type = 'REVENUE') AS revenue, ARRAY[j.created_by, j.approved_by, j.posted_by] AS people
          FROM journals j JOIN journal_lines jl ON jl.journal_id = j.id JOIN accounts a ON a.id = jl.account_id
         WHERE j.company_id = ${companyId}::uuid AND j.source = 'MANUAL' AND j.status = 'POSTED' AND j.reversal_of_id IS NULL AND j.journal_date BETWEEN ${since}::date AND ${asOf}::date
         GROUP BY j.id HAVING SUM(jl.base_debit) > 0 ORDER BY j.journal_date DESC, j.id LIMIT ${MAX_ROWS}`,
      (r) => ['journal', r.id], (r) => ({ facility: r.facility, account: r.account, created_local: r.created_local, same_key: sha256(r.digest), flags: r.revenue ? ['TOUCHES_REVENUE'] : [] }));

      take('WRITE_OFF', 'debt write-offs', await tx.$queryRaw<{ id: string; date: Date; amount: string; reference: string; party: string | null; facility: string; people: string[] }[]>`
        SELECT w.id, COALESCE(w.decided_at, w.created_at)::date AS date, ROUND(w.amount * i.fx_rate, 4)::text AS amount, 'Write-off on ' || inv.invoice_number AS reference, i.payer_id AS party, inv.facility_id AS facility,
               ARRAY[w.requested_by, w.first_approved_by, w.decided_by] AS people
          FROM ar_write_offs w JOIN ar_items i ON i.id = w.item_id JOIN ar_invoices inv ON inv.id = i.invoice_id
         WHERE w.company_id = ${companyId}::uuid AND w.status = 'POSTED' AND w.amount > 0 AND COALESCE(w.decided_at, w.created_at)::date BETWEEN ${since}::date AND ${asOf}::date
         ORDER BY date DESC, w.id LIMIT ${MAX_ROWS}`,
      (r) => ['ar_write_off', r.id], (r) => ({ party: r.party, facility: r.facility }));

      take('CREDIT_NOTE', 'credit notes to debtors', await tx.$queryRaw<{ id: string; invoice_id: string; date: Date; amount: string; reference: string; party: string | null; facility: string }[]>`
        SELECT c.id, inv.id AS invoice_id, c.credit_date AS date, ROUND(c.total * inv.fx_rate, 4)::text AS amount, c.credit_number AS reference, inv.payer_id AS party, inv.facility_id AS facility
          FROM ar_credit_notes c JOIN ar_invoices inv ON inv.id = c.invoice_id
         WHERE c.company_id = ${companyId}::uuid AND c.total > 0 AND c.credit_date BETWEEN ${since}::date AND ${asOf}::date
         ORDER BY c.credit_date DESC, c.id LIMIT ${MAX_ROWS}`,
      (r) => ['ar_invoice', r.invoice_id], (r) => ({ party: r.party, facility: r.facility }));

      // Spending by account, facility and department for whole months. A month still open counts once it is a week old.
      const [open] = await tx.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM fiscal_periods WHERE company_id = ${companyId}::uuid AND status = 'OPEN' AND end_date = ${addDays(monthStart(asOf), -1)}::date`;
      const asOfEndsMonth = asOf === monthEnd(asOf);
      const lastMonth = asOfEndsMonth ? monthStart(asOf) : addMonths(asOf, open.n && Number(asOf.slice(8)) < 7 ? -2 : -1);
      const from = addMonths(lastMonth, -12);
      const to = monthEnd(lastMonth);
      const spend = await tx.$queryRaw<{ account: string; facility: string | null; department: string | null; period: string; amount: string }[]>`
        SELECT jl.account_id AS account, jl.facility_id AS facility, jl.department_id AS department, to_char(j.journal_date, 'YYYY-MM') AS period, SUM(jl.base_debit - jl.base_credit)::text AS amount
          FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id JOIN accounts a ON a.id = jl.account_id
         WHERE j.company_id = ${companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND a.type = 'EXPENSE' AND j.journal_date BETWEEN ${from}::date AND ${to}::date
         GROUP BY 1, 2, 3, 4`;
      const [gl] = await tx.$queryRaw<{ total: string }[]>`
        SELECT COALESCE(SUM(p.net), 0)::text AS total FROM accounts a
          JOIN LATERAL (SELECT SUM(jl.base_debit) - SUM(jl.base_credit) AS net FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
                         WHERE jl.account_id = a.id AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date BETWEEN ${from}::date AND ${to}::date) p ON TRUE
         WHERE a.company_id = ${companyId}::uuid AND a.type = 'EXPENSE'`;
      const area = await this.expenseDomains(tx, companyId);
      const months = Array.from({ length: 13 }, (_, i) => addMonths(from, i).slice(0, 7));
      const bySeries = new Map<string, Map<string, string>>();
      for (const r of spend) {
        const key = [r.account, r.facility ?? '', r.department ?? ''].join('|');
        bySeries.set(key, (bySeries.get(key) ?? new Map()).set(r.period, r.amount));
      }
      const subjects = new Map<string, Subject>();
      const limits = new Map<string, string>();
      let used = d(0);
      const expenseSeries = [...bySeries].map(([key, points]) => {
        const [account, facility, department] = key.split('|');
        const domain = area.get(account) ?? 'LEDGER';
        const first = months.findIndex((m) => points.has(m));
        const values = months.slice(first).map((period) => ({ period, amount: points.get(period) ?? '0' }));
        used = values.reduce((s, v) => s.plus(v.amount), used);
        subjects.set(key, { domain, label: '', accountId: account, facilityId: facility || null, departmentId: department || null, period: values.at(-1)!.period });
        limits.set(key, Decimal.max(...values.map((v) => d(v.amount).abs())).toFixed(4));
        return { key, domain, account, facility: facility || null, department: department || null, points: values };
      });
      return {
        body: { as_of: asOf, currency, materiality, dual_release_above: dualReleaseAbove, transactions, expense_series: expenseSeries },
        records, subjects, limits, counts: { ...counts, 'spending series': expenseSeries.length }, notes,
        controls: [control(`Expenditure in the ledger, ${from.slice(0, 7)} to ${to.slice(0, 7)}`, dec(gl.total), used)],
      };
    });
  }

  /** Salary and doctors' fee accounts belong to payroll and doctors' fees, so only people who may see those see them. */
  private async expenseDomains(tx: Tx, companyId: string): Promise<Map<string, FindingDomain>> {
    const maps = await tx.accountMapping.findMany({ where: { companyId, OR: [{ mappingKey: { startsWith: 'PAYROLL_EXPENSE:' } }, { mappingKey: 'DOCTOR_FEE_EXPENSE' }] } });
    return new Map(maps.map((m) => [m.accountId, m.mappingKey === 'DOCTOR_FEE_EXPENSE' ? 'DOCTORS' : 'PAYROLL']));
  }

  // ───────────── budgets ─────────────

  budget(companyId: string, asOf: string, materiality: string, currency: string) {
    return this.read(async (tx) => {
      const budget = await approvedBudgetFor(tx, companyId, new Date(asOf));
      if (!budget) return null;
      // Figures as of the analysis date, so a run for a past date does not see later spending.
      const figures = await voteHeadFigures(tx, { ...budget, endDate: new Date(asOf) });
      const heads = new Map((await tx.voteHead.findMany({ where: { companyId } })).map((v) => [v.id, v]));
      const monthly = await tx.$queryRaw<{ vote_head_id: string; period: string; amount: string }[]>`
        SELECT m.vote_head_id, to_char(j.journal_date, 'YYYY-MM') AS period, SUM(jl.base_debit - jl.base_credit)::text AS amount
          FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
          JOIN LATERAL (SELECT vote_head_id FROM bg_vote_head_accounts x
                         WHERE x.company_id = j.company_id AND x.account_id = jl.account_id AND (x.facility_id IS NULL OR x.facility_id = jl.facility_id)
                         ORDER BY x.facility_id NULLS LAST LIMIT 1) m ON TRUE
         WHERE j.company_id = ${companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date BETWEEN ${budget.startDate}::date AND ${asOf}::date ${NOT_ACCRUAL}
         GROUP BY 1, 2`;
      const lastWhole = asOf === monthEnd(asOf) ? asOf.slice(0, 7) : addMonths(asOf, -1).slice(0, 7);
      const months: string[] = [];
      for (let m = monthStart(iso(budget.startDate)); m.slice(0, 7) <= lastWhole; m = addMonths(m, 1)) months.push(m.slice(0, 7));
      // Months before the hospital's first spending are not months of zero spending.
      const firstActive = monthly.map((m) => m.period).sort()[0];
      const usable = months.filter((m) => firstActive && m >= firstActive);
      const amounts = new Map(monthly.map((m) => [`${m.vote_head_id}|${m.period}`, m.amount]));
      const subjects = new Map<string, Subject>();
      const limits = new Map<string, string>();
      const rows = figures.flatMap((f) => {
        const head = heads.get(f.voteHeadId)!;
        const p = positionFigures(f);
        if (p.current.isZero() && p.consumed.isZero()) return [];
        subjects.set(f.voteHeadId, { domain: 'BUDGET', label: `${head.code} ${head.name}`, path: `/budgets/${budget.id}/${f.voteHeadId}`, facilityId: head.facilityId, departmentId: head.departmentId, voteHeadId: f.voteHeadId });
        limits.set(f.voteHeadId, Decimal.max(p.current.abs(), p.available.abs()).toFixed(4));
        return [{
          id: f.voteHeadId, facility: head.facilityId, department: head.departmentId, appropriation: s4(p.current), actual: s4(f.actual), available: s4(p.available),
          committed: s4(Decimal.max(0, f.committed.plus(f.receivedNotInvoiced))), months: usable.map((period) => ({ period, amount: amounts.get(`${f.voteHeadId}|${period}`) ?? '0' })),
        }];
      });
      const sum = (xs: Decimal[]) => xs.reduce((a, b) => a.plus(b), d(0));
      return {
        budget: { id: budget.id, name: budget.name },
        body: { as_of: asOf, currency, start: iso(budget.startDate), end: iso(budget.endDate), materiality, vote_heads: rows },
        subjects, limits, counts: { 'vote heads': rows.length }, notes: [] as string[],
        controls: [control('Spending on the budget report', sum(figures.map((f) => f.actual)), sum(monthly.map((m) => dec(m.amount))))],
      };
    });
  }

  // ───────────── cash flow and collections ─────────────

  async cashFlow(companyId: string, asOf: string, materiality: string, minimumCash: string, currency: string) {
    const known = await this.forecast.build(companyId, asOf, 13);
    return this.read(async (tx) => {
      const windowStart = addDays(asOf, -7 * 52);
      // Per journal, so transfers between the hospital's own accounts cancel out. Opening balances (entries against
      // equity) are part of the control total but are not receipts or payments.
      const flows = await tx.$queryRaw<{ week: number; inflow: string; outflow: string; opening: string }[]>`
        SELECT ((${asOf}::date - 1 - date) / 7)::int AS week, COALESCE(SUM(net) FILTER (WHERE net > 0 AND NOT opening), 0)::text AS inflow,
               COALESCE(-SUM(net) FILTER (WHERE net < 0 AND NOT opening), 0)::text AS outflow, COALESCE(SUM(net) FILTER (WHERE opening), 0)::text AS opening
          FROM (SELECT j.id, j.journal_date AS date, SUM(jl.debit - jl.credit) AS net,
                       EXISTS (SELECT 1 FROM journal_lines e JOIN accounts a ON a.id = e.account_id WHERE e.journal_id = j.id AND a.type = 'EQUITY') AS opening
                  FROM cb_bank_accounts b JOIN journal_lines jl ON jl.account_id = b.account_id AND jl.currency = b.currency JOIN journals j ON j.id = jl.journal_id
                 WHERE b.company_id = ${companyId}::uuid AND b.active AND b.currency = ${currency} AND j.status IN ('POSTED', 'REVERSED')
                   AND j.journal_date >= ${windowStart}::date AND j.journal_date < ${asOf}::date
                 GROUP BY j.id, j.journal_date) x
         GROUP BY 1 ORDER BY 1 DESC`;
      const [opening, before, start] = [await bookCashOn(tx, companyId, currency, asOf), await bookCashOn(tx, companyId, currency, addDays(asOf, -1)), await bookCashOn(tx, companyId, currency, addDays(windowStart, -1))];
      const moved = flows.reduce((s, f) => s.plus(f.inflow).minus(f.outflow).plus(f.opening), d(0));
      const byWeek = new Map(flows.map((f) => [f.week, f]));
      const oldest = Math.max(-1, ...flows.filter((f) => d(f.inflow).gt(0) || d(f.outflow).gt(0)).map((f) => f.week));
      const history = Array.from({ length: oldest + 1 }, (_, i) => oldest - i).map((week) => ({ start: addDays(asOf, -7 * (week + 1)), inflow: byWeek.get(week)?.inflow ?? '0', outflow: byWeek.get(week)?.outflow ?? '0' }));

      const overdue = await tx.$queryRaw<{ id: string; invoice_id: string; payer_id: string; reference: string; due: Date; amount: string }[]>`
        SELECT i.id, inv.id AS invoice_id, i.payer_id, inv.invoice_number AS reference, i.due_date AS due,
               (i.amount - i.amount_settled - i.amount_credited - i.amount_written_off - i.amount_transferred)::text AS amount
          FROM ar_items i JOIN ar_invoices inv ON inv.id = i.invoice_id
         WHERE i.company_id = ${companyId}::uuid AND i.party = 'PAYER' AND i.payer_id IS NOT NULL AND i.currency = ${currency} AND i.status IN ('POSTED', 'PARTIALLY_SETTLED')
           AND i.control_state <> 'DISPUTED' AND i.due_date < ${asOf}::date
           AND (i.amount - i.amount_settled - i.amount_credited - i.amount_written_off - i.amount_transferred) > 0
         ORDER BY i.id`;
      const records = new Map<string, SourceRecord>();
      const byPayer = new Map<string, { id: string; amount: string; days_overdue: number }[]>();
      for (const o of overdue) {
        records.set(o.id, { entityType: 'ar_invoice', entityId: o.invoice_id, reference: o.reference, date: iso(o.due), amount: o.amount, involved: [] });
        byPayer.set(o.payer_id, [...(byPayer.get(o.payer_id) ?? []), { id: o.id, amount: o.amount, days_overdue: Math.round((Date.parse(asOf) - o.due.getTime()) / 86_400_000) }]);
      }
      const habits = new Map(known.assumptions.payers.map((p) => [p.payerId, p]));
      const collections = await this.collections(tx, companyId, asOf);

      const lowest = known.weeks.reduce((m, w) => Decimal.max(m, d(w.totalIn).plus(w.totalOut)), d(0));
      const billed = collections.reduce((s, c) => s.plus(c.billed), d(0));
      return {
        body: {
          as_of: asOf, currency, materiality, minimum_cash: minimumCash, opening: known.opening,
          known: known.weeks.map((w) => ({ week: w.week, start: w.from, end: w.to, inflow: w.totalIn, outflow: w.totalOut })), history,
          payers: [...byPayer].map(([party, items]) => ({ party, usual_delay_days: habits.get(party)?.avgDelayDays ?? null, receipts: habits.get(party)?.receipts ?? 0, overdue: items })),
          collections,
        },
        records,
        subjects: new Map<string, Subject>([['CASH', { domain: 'CASH', label: '', path: '/cash/forecast' }], ['COLLECTIONS', { domain: 'AR', label: '', path: '/ar/collections' }]]),
        limits: new Map([['COLLECTIONS', billed.toFixed(4)]]),
        largestWeek: lowest.toFixed(4), counts: { 'weeks of bank activity': history.length, 'overdue payer items': overdue.length }, notes: [] as string[],
        controls: [control('Bank balances in the ledger', opening, d(known.opening)), control('Movement of bank balances over the history', before.minus(start), moved)],
      };
    });
  }

  /** Billed and collected per whole month, in base currency. */
  async collections(tx: Tx | PrismaService, companyId: string, asOf: string) {
    const last = asOf === monthEnd(asOf) ? monthStart(asOf) : addMonths(asOf, -1);
    const from = addMonths(last, -11);
    const to = monthEnd(last);
    return tx.$queryRaw<{ period: string; billed: string; collected: string }[]>`
      SELECT to_char(m, 'YYYY-MM') AS period,
             (SELECT COALESCE(SUM(ROUND(i.total * i.fx_rate, 4)), 0) FROM ar_invoices i WHERE i.company_id = ${companyId}::uuid AND i.status <> 'REVERSED' AND i.invoice_date >= m AND i.invoice_date < m + interval '1 month')::text AS billed,
             (SELECT COALESCE(SUM(ROUND(r.amount * r.fx_rate, 4)), 0) FROM ar_remittances r WHERE r.company_id = ${companyId}::uuid AND r.received_date >= m AND r.received_date < m + interval '1 month')::text AS collected
        FROM generate_series(${from}::date, ${to}::date, interval '1 month') m ORDER BY m`;
  }
}
