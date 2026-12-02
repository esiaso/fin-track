import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { d, DuePayment, Permission, prioritisePayments, PRIORITY_LABEL } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { CashForecastService } from '../cash/cash-forecast.service';
import { AccrualsService } from '../ap/accruals.service';
import { bookCashOn, dec, iso, s4 } from '../cash/cash-common';

const addDays = (s: string, n: number) => new Date(Date.parse(s + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const monthEnd = (s: string) => { const t = new Date(s + 'T00:00:00Z'); return iso(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0))); };

/**
 * Disbursement planning for the weekly joint planning meeting: everything due to be paid by the end of the week
 * (supplier invoices, net salaries, statutory deductions, doctors' fees), in priority order against the cash on hand
 * plus the receipts expected that week; and the payables meeting pack (match exceptions, goods received not
 * invoiced, invoices on hold). Base currency only.
 */
@Injectable()
export class DisbursementService {
  constructor(private readonly prisma: PrismaService, private readonly forecast: CashForecastService, private readonly accruals: AccrualsService) {}

  async plan(user: AuthUser, companyId: string, from?: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    return this.planFor(companyId, from ?? iso(new Date()));
  }

  async planFor(companyId: string, from: string) {
    const to = addDays(from, 6);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    const ccy = company.baseCurrency;
    const [ap, net, statutory, doctors, cash, f] = await Promise.all([
      this.prisma.apInvoice.findMany({
        where: { companyId, currency: ccy, kind: { in: ['INVOICE', 'PREPAYMENT'] }, status: { in: ['POSTED', 'PARTIALLY_SETTLED'] }, controlState: 'NONE', dueDate: { lte: new Date(to) }, supplier: { status: 'ACTIVE' } },
        include: { supplier: { select: { name: true } }, runItems: { where: { status: { in: ['PENDING', 'PAID'] } }, include: { run: { select: { status: true } } } } },
      }),
      this.prisma.$queryRaw<{ batch_ref: string; pay_date: Date; open: Prisma.Decimal }[]>`
        SELECT b.batch_ref, b.pay_date, SUM(l.net_pay - l.paid_amount) AS open
          FROM pr_lines l JOIN pr_batches b ON b.id = l.batch_id
         WHERE b.company_id = ${companyId}::uuid AND b.currency = ${ccy} AND b.status IN ('POSTED', 'PARTIALLY_SETTLED') AND l.status IN ('UNPAID', 'PARTIALLY_PAID') AND b.pay_date <= ${to}::date
         GROUP BY b.batch_ref, b.pay_date HAVING SUM(l.net_pay - l.paid_amount) > 0`,
      this.prisma.$queryRaw<{ creditor: string; period_code: string; due_date: Date; open: Prisma.Decimal }[]>`
        SELECT c.name AS creditor, l.period_code, MIN(l.due_date) AS due_date, SUM(l.amount - l.settled) AS open
          FROM pr_liabilities l JOIN pr_creditors c ON c.id = l.creditor_id
         WHERE l.company_id = ${companyId}::uuid AND l.reversed_at IS NULL AND l.amount > l.settled AND l.due_date <= ${to}::date
         GROUP BY c.name, l.period_code`,
      monthEnd(from) <= to
        ? this.prisma.$queryRaw<{ code: string; name: string; balance: Prisma.Decimal }[]>`
            SELECT dr.code, dr.name, SUM(m.amount) AS balance FROM dr_fund_movements m JOIN dr_doctors dr ON dr.id = m.doctor_id
             WHERE m.company_id = ${companyId}::uuid GROUP BY dr.code, dr.name HAVING SUM(m.amount) > 0`
        : Promise.resolve([]),
      bookCashOn(this.prisma, companyId, ccy, from),
      this.forecast.build(companyId, from, 1),
    ]);
    const due: DuePayment[] = [];
    for (const inv of ap) {
      const scheduled = inv.runItems.filter((i) => i.status === 'PENDING' && ['DRAFT', 'APPROVED', 'EXECUTING'].includes(i.run.status)).reduce((a, i) => a.plus(dec(i.amount)), d(0));
      const payable = dec(inv.total).minus(dec(inv.amountSettled)).minus(dec(inv.retentionAmount).minus(dec(inv.retentionReleased))).minus(scheduled);
      if (payable.gt(0)) due.push({ category: 'AP_SUPPLIERS', ref: inv.invoiceNumber, payee: inv.supplier.name, dueDate: iso(inv.dueDate), amount: s4(payable) });
    }
    for (const n of net) due.push({ category: 'PAYROLL_NET', ref: n.batch_ref, payee: 'Staff net pay', dueDate: iso(n.pay_date), amount: s4(dec(n.open)) });
    for (const l of statutory) due.push({ category: 'STATUTORY', ref: `${l.creditor} ${l.period_code}`, payee: l.creditor, dueDate: iso(l.due_date), amount: s4(dec(l.open)) });
    for (const dr of doctors) due.push({ category: 'DOCTORS', ref: dr.code, payee: dr.name, dueDate: monthEnd(from), amount: s4(dec(dr.balance)) });
    const receipts = d(f.weeks[0].totalIn);
    const available = cash.plus(receipts);
    const list = prioritisePayments(due, available);
    const total = due.reduce((s, p) => s.plus(d(p.amount)), d(0));
    const byCategory = (['STATUTORY', 'PAYROLL_NET', 'DOCTORS', 'AP_SUPPLIERS'] as const).map((c) => ({
      category: c, label: PRIORITY_LABEL[c], count: list.filter((p) => p.category === c).length,
      amount: s4(list.filter((p) => p.category === c).reduce((s, p) => s.plus(d(p.amount)), d(0))),
      fits: s4(list.filter((p) => p.category === c && p.fits).reduce((s, p) => s.plus(d(p.amount)), d(0))),
    }));
    return {
      from, to, currency: ccy,
      cash: s4(cash), expectedReceipts: s4(receipts), available: s4(available),
      totalDue: s4(total), fitsTotal: s4(list.filter((p) => p.fits).reduce((s, p) => s.plus(d(p.amount)), d(0))), shortfall: s4(total.minus(available).gt(0) ? total.minus(available) : d(0)),
      byCategory, payments: list,
    };
  }

  /** The payables meeting pack: what is stuck before it can be paid. */
  async payablesPack(user: AuthUser, companyId: string, asOf?: string) {
    assertScope(user, Permission.AP_READ, companyId);
    return this.payablesPackFor(companyId, asOf ?? iso(new Date()));
  }

  async payablesPackFor(companyId: string, asOf: string) {
    const [exceptions, held, rni] = await Promise.all([
      this.prisma.matchException.findMany({
        where: { status: 'OPEN', invoice: { companyId } },
        include: { invoice: { select: { id: true, invoiceNumber: true, currency: true, total: true, supplier: { select: { name: true } } } } },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.apInvoice.findMany({
        where: { companyId, controlState: { in: ['ON_HOLD', 'DISPUTED'] }, status: { in: ['DRAFT', 'VALIDATED', 'APPROVED', 'POSTED', 'PARTIALLY_SETTLED'] } },
        include: { supplier: { select: { name: true } } },
        orderBy: { dueDate: 'asc' },
      }),
      this.accruals.compute(this.prisma, companyId, asOf),
    ]);
    return {
      asOf,
      exceptions: exceptions.map((e) => ({ id: e.id, invoiceId: e.invoice.id, invoiceNumber: e.invoice.invoiceNumber, supplier: e.invoice.supplier.name, type: e.type, message: e.message, expected: e.expected, actual: e.actual, currency: e.invoice.currency, total: s4(dec(e.invoice.total)), raisedOn: iso(e.createdAt), ageDays: Math.floor((Date.parse(asOf) - Date.parse(iso(e.createdAt))) / 86_400_000) })),
      onHold: held.map((i) => ({ id: i.id, invoiceNumber: i.invoiceNumber, supplier: i.supplier.name, state: i.controlState, currency: i.currency, open: s4(dec(i.total).minus(dec(i.amountSettled))), dueDate: iso(i.dueDate) })),
      receivedNotInvoiced: rni.map((l) => ({ poNumber: l.poNumber, lineRef: l.lineRef, supplier: l.supplierName, description: l.description, qtyReceived: l.qtyReceived, qtyInvoiced: l.qtyInvoiced, currency: l.currency, amount: l.amount, baseAmount: l.baseAmount })),
    };
  }
}
