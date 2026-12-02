import { Injectable, OnModuleInit } from '@nestjs/common';
import { createHash } from 'crypto';
import { FiscalPeriod, PeriodStatus } from '@prisma/client';
import { d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { PeriodsService } from '../ledger/periods.service';
import { FxRevaluationService } from '../ledger/fx-revaluation.service';
import { ReceivablesService } from '../ar/receivables.service';
import { ApService } from '../ap/ap.service';
import { AccrualsService } from '../ap/accruals.service';
import { PayrollRemittancesService } from '../payroll/remittances.service';
import { DoctorReportsService } from '../doctors/reports.service';
import { AssetsService } from '../assets/assets.service';
import { DepreciationService } from '../assets/depreciation.service';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { ReconService } from '../governance/recon.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';

export const CLOSE_ITEMS = [
  { code: 'UNPOSTED_JOURNALS', title: 'Unposted journals', description: 'Journals dated in the period that are still draft, validated or approved but not posted.', link: '/journals' },
  { code: 'AP_WAITING', title: 'Supplier invoices waiting', description: 'Supplier invoices dated in or before the period that are not yet posted (match exceptions or approvals).', link: '/ap/exceptions' },
  { code: 'INTEGRATION_FAILURES', title: 'Failed integration events', description: 'Events from CliniTrack, SupplyTrack and PeopleTrack for this company that are still failed or dead-lettered, whenever they arrived (their business date is inside the payload).', link: '/integration' },
  { code: 'AR_RECONCILIATION', title: 'Receivables control vs sub-ledger', description: 'AR control and unapplied receipts accounts agree with open receivable items and unallocated remittances.', link: '/ar' },
  { code: 'AP_RECONCILIATION', title: 'Payables control vs sub-ledger', description: 'Trade creditors and supplier advances agree with open supplier documents and unapplied prepayments.', link: '/ap/ageing' },
  { code: 'PAYROLL_RECONCILIATION', title: 'Payroll liabilities vs sub-ledger', description: 'Net salaries and deduction payables agree with unpaid payslips and unremitted deductions.', link: '/payroll/remittances' },
  { code: 'DOCTORS_RECONCILIATION', title: "Doctors' fund vs sub-ledger", description: "Doctors' fund payable and doctor advances agree with fund movements and unrecovered advances.", link: '/doctors' },
  { code: 'BANK_RECONCILIATIONS', title: 'Bank reconciliations approved', description: 'Every active bank and cash account with activity has an approved reconciliation to the period end or later.', link: '/cash/reconciliations' },
  { code: 'FX_REVALUATION', title: 'Foreign currency revaluation', description: 'Foreign-currency balances at the period end are revalued at the closing rate (posted).', link: '/fx/revaluation' },
  { code: 'GRNI_ACCRUAL', title: 'Received-not-invoiced accrual', description: 'Goods and services received by the period end but not yet invoiced are accrued (posted).', link: '/close/accruals' },
  { code: 'DEPRECIATION', title: 'Depreciation posted', description: 'Every asset in use is depreciated to the period end by a posted depreciation run.', link: '/assets/depreciation' },
  { code: 'ASSET_RECONCILIATION', title: 'Asset register vs ledger', description: 'Each asset category\'s cost and accumulated depreciation accounts agree with the register at the period end, and no capitalisation is waiting for approval.', link: '/assets/reconciliation' },
  { code: 'BS_RECONCILIATIONS', title: 'Balance sheet reconciliations reviewed', description: 'Every balance sheet account with a balance is in the reconciliation register, and every account due this period has a reviewed reconciliation that still matches the ledger (C4).', link: '/close/reconciliations' },
] as const;
export type CloseItemCode = (typeof CLOSE_ITEMS)[number]['code'];

export interface CloseRow { ref: string; label: string; amount?: string | null; currency?: string | null; note?: string | null }
interface Measured { code: CloseItemCode; ok: boolean; summary: string; count: number; rows: CloseRow[]; fingerprintData: unknown }

const iso = (dt: Date) => dt.toISOString().slice(0, 10);
const fp = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);
const sumBy = <T>(xs: T[], key: (x: T) => string, val: (x: T) => Decimal) => {
  const m = new Map<string, Decimal>();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? d(0)).plus(val(x)));
  return [...m].map(([k, v]) => `${k} ${v.toFixed(2)}`).join(', ');
};
const MAX_ROWS = 25;

/**
 * Month-end close checklist (A-CLOSE-01..03). Every item is measured live from the ledgers. A period can only be
 * soft-closed or locked when each item passes or carries a finance controller sign-off with a reason. A sign-off
 * records exactly what was accepted (a fingerprint of the measurement); if the figures move it lapses.
 */
@Injectable()
export class CloseService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly periods: PeriodsService,
    private readonly fx: FxRevaluationService,
    private readonly ar: ReceivablesService,
    private readonly ap: ApService,
    private readonly accruals: AccrualsService,
    private readonly payroll: PayrollRemittancesService,
    private readonly doctors: DoctorReportsService,
    private readonly assets: AssetsService,
    private readonly depreciation: DepreciationService,
    private readonly recon: ReconService,
  ) {}

  onModuleInit() {
    this.periods.registerCloseGate(async (_user: AuthUser, p: FiscalPeriod, to: PeriodStatus) => {
      const c = await this.evaluate(p);
      if (c.ready) return;
      const open = c.items.filter((i) => i.status === 'EXCEPTION');
      throw new DomainError('CLOSE_CHECKLIST_INCOMPLETE', `${p.code} cannot be ${to === 'LOCKED' ? 'locked' : 'soft-closed'}: ${open.map((i) => i.title.toLowerCase()).join('; ')} need${open.length === 1 ? 's' : ''} attention or a controller sign-off`, 409, { items: open.map((i) => i.code) });
    });
  }

  async checklist(user: AuthUser, periodId: string) {
    const p = await this.prisma.fiscalPeriod.findUnique({ where: { id: periodId } });
    if (!p) throw NotFound('Period', periodId);
    assertScope(user, Permission.LEDGER_READ, p.companyId);
    return this.evaluate(p);
  }

  /** Sign off an item's current exception with a reason (finance controller: period:manage). */
  async signOff(user: AuthUser, periodId: string, input: { itemCode: string; reason: string }) {
    const p = await this.prisma.fiscalPeriod.findUnique({ where: { id: periodId } });
    if (!p) throw NotFound('Period', periodId);
    assertScope(user, Permission.PERIOD_MANAGE, p.companyId);
    if (p.status === 'LOCKED') throw new DomainError('INVALID_STATUS', `Period ${p.code} is locked`, 409);
    const def = CLOSE_ITEMS.find((i) => i.code === input.itemCode);
    if (!def) throw new DomainError('VALIDATION', `Unknown checklist item ${input.itemCode}`, 422);
    if (!input.reason?.trim()) throw new DomainError('REASON_REQUIRED', 'A sign-off needs a reason');
    const m = await this.measure(p, def.code);
    if (m.ok) throw new DomainError('NOTHING_TO_SIGN_OFF', `${def.title} has no exception to sign off`, 409);
    try {
      return await this.prisma.tx(async (tx) => {
        const live = await tx.periodCloseSignoff.findFirst({ where: { periodId, itemCode: def.code, revokedAt: null } });
        if (live) await tx.periodCloseSignoff.update({ where: { id: live.id }, data: { revokedAt: new Date(), revokedBy: user.id } });
        const s = await tx.periodCloseSignoff.create({ data: { companyId: p.companyId, periodId, itemCode: def.code, fingerprint: fp(m.fingerprintData), summary: m.summary, reason: input.reason.trim(), signedBy: user.id } });
        await this.audit.record(tx, { actorId: user.id, action: 'PERIOD_CLOSE_SIGNED_OFF', entityType: 'fiscal_period', entityId: periodId, companyId: p.companyId, data: { item: def.code, summary: m.summary, reason: s.reason, replaces: live?.id ?? null } });
        return s;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('DUPLICATE', 'Someone else signed this item off at the same time', 409);
      throw e;
    }
  }

  async revoke(user: AuthUser, signoffId: string, reason?: string) {
    const s = await this.prisma.periodCloseSignoff.findUnique({ where: { id: signoffId } });
    if (!s) throw NotFound('Sign-off', signoffId);
    assertScope(user, Permission.PERIOD_MANAGE, s.companyId);
    if (s.revokedAt) throw new DomainError('INVALID_STATUS', 'This sign-off was already withdrawn', 409);
    return this.prisma.tx(async (tx) => {
      const out = await tx.periodCloseSignoff.update({ where: { id: signoffId }, data: { revokedAt: new Date(), revokedBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'PERIOD_CLOSE_SIGNOFF_WITHDRAWN', entityType: 'fiscal_period', entityId: s.periodId, companyId: s.companyId, data: { item: s.itemCode, reason: reason ?? null } });
      return out;
    });
  }

  // ───────────── evaluation ─────────────

  async evaluate(p: FiscalPeriod) {
    const measured = await Promise.all(CLOSE_ITEMS.map((i) => this.measure(p, i.code)));
    const signoffs = await this.prisma.periodCloseSignoff.findMany({ where: { periodId: p.id }, orderBy: { signedAt: 'desc' } });
    const people = new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(signoffs.flatMap((s) => [s.signedBy, s.revokedBy].filter((x): x is string => !!x)))] } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    const view = (s: (typeof signoffs)[number]) => ({ id: s.id, itemCode: s.itemCode, summary: s.summary, reason: s.reason, signedBy: people.get(s.signedBy) ?? s.signedBy, signedAt: s.signedAt, revokedBy: s.revokedBy ? people.get(s.revokedBy) ?? s.revokedBy : null, revokedAt: s.revokedAt });
    const items = CLOSE_ITEMS.map((def, i) => {
      const m = measured[i];
      const live = signoffs.find((s) => s.itemCode === def.code && !s.revokedAt);
      const covers = !!live && !m.ok && live.fingerprint === fp(m.fingerprintData);
      return {
        ...def,
        status: m.ok ? 'PASS' : covers ? 'SIGNED_OFF' : 'EXCEPTION',
        summary: m.summary,
        count: m.count,
        rows: m.rows,
        signoff: covers ? view(live!) : null,
        // A sign-off for figures that have since moved no longer counts; it is shown so the controller can re-sign.
        lapsedSignoff: live && !m.ok && !covers ? view(live) : null,
      };
    });
    return {
      period: { id: p.id, code: p.code, startDate: iso(p.startDate), endDate: iso(p.endDate), status: p.status },
      ready: items.every((i) => i.status !== 'EXCEPTION'),
      passed: items.filter((i) => i.status === 'PASS').length,
      signedOff: items.filter((i) => i.status === 'SIGNED_OFF').length,
      exceptions: items.filter((i) => i.status === 'EXCEPTION').length,
      items,
      history: signoffs.map(view),
      checkedAt: new Date().toISOString(),
    };
  }

  private async measure(p: FiscalPeriod, code: CloseItemCode): Promise<Measured> {
    const companyId = p.companyId;
    const end = iso(p.endDate);
    switch (code) {
      case 'UNPOSTED_JOURNALS': {
        const js = await this.prisma.journal.findMany({ where: { periodId: p.id, status: { in: ['DRAFT', 'VALIDATED', 'APPROVED'] } }, orderBy: { journalDate: 'asc' }, select: { id: true, journalNo: true, journalDate: true, description: true, status: true } });
        return {
          code, ok: !js.length, count: js.length,
          summary: js.length ? `${js.length} journal(s) not posted` : 'Every journal in the period is posted',
          rows: js.slice(0, MAX_ROWS).map((j) => ({ ref: j.journalNo ?? j.id.slice(0, 8), label: j.description, note: `${j.status.toLowerCase()} · ${iso(j.journalDate)}` })),
          fingerprintData: js.map((j) => `${j.id}:${j.status}`),
        };
      }
      case 'AP_WAITING': {
        const inv = await this.prisma.apInvoice.findMany({ where: { companyId, invoiceDate: { lte: p.endDate }, status: { in: ['DRAFT', 'VALIDATED', 'APPROVED'] } }, orderBy: { invoiceDate: 'asc' }, include: { supplier: { select: { name: true } } } });
        return {
          code, ok: !inv.length, count: inv.length,
          summary: inv.length ? `${inv.length} invoice(s) not posted: ${sumBy(inv, (i) => i.currency, (i) => d(i.total.toString()))}` : 'No supplier invoices waiting',
          rows: inv.slice(0, MAX_ROWS).map((i) => ({ ref: i.invoiceNumber, label: i.supplier.name, amount: i.total.toString(), currency: i.currency, note: `${i.matchStatus === 'EXCEPTION' ? 'match exception' : i.status.toLowerCase()} · ${iso(i.invoiceDate)}` })),
          fingerprintData: inv.map((i) => `${i.id}:${i.status}:${i.total}`),
        };
      }
      case 'INTEGRATION_FAILURES': {
        const facilities = (await this.prisma.facility.findMany({ where: { companyId }, select: { externalId: true } })).map((f) => f.externalId);
        const ev = await this.prisma.inboxEvent.findMany({ where: { facilityExtId: { in: facilities }, status: { in: ['DEAD_LETTER', 'FAILED'] } }, orderBy: { occurredAt: 'asc' }, select: { id: true, sourceSystem: true, eventType: true, sourceEntityId: true, status: true, occurredAt: true, lastError: true } });
        return {
          code, ok: !ev.length, count: ev.length,
          summary: ev.length ? `${ev.length} event(s) failed or dead-lettered` : 'No failed events',
          rows: ev.slice(0, MAX_ROWS).map((e) => ({ ref: e.sourceEntityId, label: `${e.sourceSystem} ${e.eventType}`, note: `${e.status.toLowerCase().replace('_', ' ')} · ${(e.lastError ?? '').slice(0, 120)}` })),
          fingerprintData: ev.map((e) => `${e.id}:${e.status}`),
        };
      }
      case 'AR_RECONCILIATION':
      case 'AP_RECONCILIATION':
      case 'PAYROLL_RECONCILIATION':
      case 'DOCTORS_RECONCILIATION': {
        const rows: { code: string; name: string; currency?: string; glBalance: string; subledgerBalance: string; difference: string }[] =
          code === 'AR_RECONCILIATION' ? await this.ar.reconcile(companyId) : code === 'AP_RECONCILIATION' ? await this.ap.reconcile(companyId) : code === 'PAYROLL_RECONCILIATION' ? await this.payroll.reconcile(companyId) : await this.doctors.reconcile(companyId);
        const off = rows.filter((r) => !d(r.difference).isZero());
        return {
          code, ok: !off.length, count: off.length,
          summary: off.length ? `${off.length} account(s) differ: ${off.map((r) => `${r.code}${r.currency ? ' ' + r.currency : ''} ${d(r.difference).toFixed(2)}`).join(', ')}` : rows.length ? `${rows.length} account(s) agree with the sub-ledger` : 'No control accounts mapped',
          rows: off.map((r) => ({ ref: r.code, label: r.name, amount: r.difference, currency: r.currency ?? null, note: `GL ${d(r.glBalance).toFixed(2)} · sub-ledger ${d(r.subledgerBalance).toFixed(2)}` })),
          fingerprintData: off.map((r) => `${r.code}:${r.currency ?? ''}:${r.difference}`),
        };
      }
      case 'BANK_RECONCILIATIONS': {
        const banks = await this.prisma.bankAccount.findMany({ where: { companyId, active: true }, orderBy: { code: 'asc' } });
        const missing: CloseRow[] = [];
        for (const b of banks) {
          const used = await this.prisma.journalLine.count({ where: { accountId: b.accountId, journal: { status: { in: ['POSTED', 'REVERSED'] }, journalDate: { lte: p.endDate } } } });
          if (!used) continue;
          const last = await this.prisma.cbReconciliation.findFirst({ where: { bankAccountId: b.id, status: 'APPROVED' }, orderBy: { asOfDate: 'desc' }, select: { asOfDate: true } });
          if (!last || last.asOfDate < p.endDate) missing.push({ ref: b.code, label: b.name, currency: b.currency, note: last ? `last approved to ${iso(last.asOfDate)}` : 'never reconciled' });
        }
        return {
          code, ok: !missing.length, count: missing.length,
          summary: missing.length ? `${missing.length} account(s) not reconciled to ${end}` : 'All accounts with activity are reconciled',
          rows: missing,
          fingerprintData: missing.map((m) => `${m.ref}:${m.note}`),
        };
      }
      case 'FX_REVALUATION': {
        const lines = await this.fx.exposureLines(companyId, end);
        if (!lines.length) return { code, ok: true, count: 0, summary: 'No foreign-currency balances at the period end', rows: [], fingerprintData: [] };
        const runs = await this.prisma.fxRevaluation.findMany({ where: { companyId, asOfDate: p.endDate, status: { in: ['DRAFT', 'POSTED'] } } });
        const posted = runs.find((r) => r.status === 'POSTED');
        if (posted) return { code, ok: true, count: 0, summary: `Revalued by ${posted.revaluationNo}`, rows: [], fingerprintData: [] };
        const draft = runs.find((r) => r.status === 'DRAFT');
        const ccys = [...new Set(lines.map((l) => l.currency))];
        return {
          code, ok: false, count: lines.length,
          summary: draft ? `${draft.revaluationNo} is waiting for approval` : `${ccys.join(', ')} balances at ${end} are not revalued`,
          rows: lines.slice(0, MAX_ROWS).map((l) => ({ ref: l.accountCode, label: l.accountName, amount: l.foreignBalance, currency: l.currency, note: l.difference ? `difference ${d(l.difference).toFixed(2)}` : 'no closing rate' })),
          fingerprintData: { draft: draft?.id ?? null, lines: lines.map((l) => `${l.accountId}:${l.currency}:${l.foreignBalance}:${l.bookBase}`) },
        };
      }
      case 'GRNI_ACCRUAL': {
        const runs = await this.prisma.accrualRun.findMany({ where: { periodId: p.id, status: { in: ['DRAFT', 'POSTED'] } } });
        const posted = runs.find((r) => r.status === 'POSTED');
        if (posted) return { code, ok: true, count: 0, summary: `Accrued by ${posted.runNo} (${d(posted.totalBase.toString()).toFixed(2)})`, rows: [], fingerprintData: [] };
        const { lines, problems } = await this.accruals.measure(this.prisma, companyId, end);
        if (problems.length) {
          return { code, ok: false, count: lines.length, summary: `Cannot accrue: ${problems.map((x) => x.message).join('; ')}`, rows: [], fingerprintData: { problems: problems.map((x) => x.message), lines: lines.map((l) => `${l.poLineId}:${l.qtyAccrued}:${l.amount}`) } };
        }
        if (!lines.length) return { code, ok: true, count: 0, summary: 'Nothing received and not invoiced at the period end', rows: [], fingerprintData: [] };
        const draft = runs.find((r) => r.status === 'DRAFT');
        const total = lines.reduce((a, l) => a.plus(d(l.baseAmount)), d(0));
        return {
          code, ok: false, count: lines.length,
          summary: draft ? `${draft.runNo} is waiting for approval` : `${lines.length} PO line(s) received and not invoiced, ${total.toFixed(2)} not accrued`,
          rows: lines.slice(0, MAX_ROWS).map((l) => ({ ref: `${l.poNumber}/${l.lineRef}`, label: `${l.supplierName}: ${l.description}`, amount: l.amount, currency: l.currency, note: `received ${d(l.qtyReceived).toFixed()} · invoiced ${d(l.qtyInvoiced).toFixed()}` })),
          fingerprintData: { draft: draft?.id ?? null, lines: lines.map((l) => `${l.poLineId}:${l.qtyAccrued}:${l.amount}`) },
        };
      }
      case 'DEPRECIATION': {
        const due = await this.depreciation.due(this.prisma, companyId, end);
        const posted = await this.prisma.depreciationRun.findFirst({ where: { periodId: p.id, status: 'POSTED' } });
        if (!due.length) return { code, ok: true, count: 0, summary: posted ? `Depreciated by ${posted.runNo} (${d(posted.totalBase.toString()).toFixed(2)})` : 'No asset has depreciation due', rows: [], fingerprintData: [] };
        const draft = await this.prisma.depreciationRun.findFirst({ where: { periodId: p.id, status: 'DRAFT' } });
        const total = due.reduce((a, l) => a.plus(d(l.amount)), d(0));
        return {
          code, ok: false, count: due.length,
          summary: draft ? `${draft.runNo} is waiting for approval` : `${due.length} asset(s) not depreciated to ${end}: ${total.toFixed(2)} due`,
          rows: due.slice(0, MAX_ROWS).map((l) => ({ ref: l.assetNo, label: l.description, amount: l.amount, note: `${l.fromDate} to ${l.toDate}` })),
          fingerprintData: { draft: draft?.id ?? null, lines: due.map((l) => `${l.assetId}:${l.toDate}:${l.amount}`) },
        };
      }
      case 'ASSET_RECONCILIATION': {
        const rows = await this.assets.reconcile(this.prisma, companyId, end);
        const off = rows.filter((r) => !d(r.difference).isZero());
        const waiting = await this.prisma.fixedAsset.findMany({ where: { companyId, status: 'DRAFT', postingDate: { lte: p.endDate } }, orderBy: { assetNo: 'asc' }, select: { id: true, assetNo: true, description: true, cost: true } });
        const out: CloseRow[] = [
          ...off.map((r) => ({ ref: r.code, label: `${r.name} (${r.kind === 'COST' ? 'cost' : 'accumulated depreciation'})`, amount: r.difference, note: `GL ${d(r.glBalance).toFixed(2)} · register ${d(r.registerBalance).toFixed(2)}` })),
          ...waiting.slice(0, MAX_ROWS).map((a) => ({ ref: a.assetNo, label: a.description, amount: a.cost.toString(), note: 'capitalisation waiting for approval' })),
        ];
        const parts = [off.length ? `${off.length} account(s) differ: ${off.map((r) => `${r.code} ${d(r.difference).toFixed(2)}`).join(', ')}` : '', waiting.length ? `${waiting.length} capitalisation(s) waiting for approval` : ''].filter(Boolean);
        return {
          code, ok: !out.length, count: out.length,
          summary: parts.length ? parts.join('; ') : rows.length ? `${rows.length} account(s) agree with the register` : 'No asset categories set up',
          rows: out,
          fingerprintData: { off: off.map((r) => `${r.accountId}:${r.difference}`), waiting: waiting.map((a) => `${a.id}:${a.cost}`) },
        };
      }
      case 'BS_RECONCILIATIONS': {
        const rows = await this.recon.periodRows(this.prisma, p);
        const label: Record<string, string> = { NOT_IN_REGISTER: 'not in the register', NOT_STARTED: 'not started', DRAFT: 'being prepared', PREPARED: 'waiting for review', STALE: 'ledger moved since review' };
        const open = rows.filter((r) => r.state !== 'REVIEWED' && r.state !== 'NOT_DUE');
        const due = rows.filter((r) => r.state !== 'NOT_DUE' && r.state !== 'NOT_IN_REGISTER');
        const counts = Object.entries(open.reduce<Record<string, number>>((a, r) => ({ ...a, [r.state]: (a[r.state] ?? 0) + 1 }), {})).map(([k, n]) => `${n} ${label[k]}`);
        return {
          code, ok: !open.length, count: open.length,
          summary: open.length ? `${open.length} account(s) not reviewed: ${counts.join(', ')}` : due.length ? `${due.length} reconciliation(s) reviewed` : 'No balance sheet account is due',
          rows: open.slice(0, MAX_ROWS).map((r) => ({ ref: r.code, label: r.name, amount: r.ledgerBalance, note: `${label[r.state]}${r.preparer ? ` · preparer ${r.preparer.name ?? ''}` : ''}` })),
          fingerprintData: open.map((r) => `${r.accountId}:${r.state}:${r.ledgerBalance}`),
        };
      }
    }
  }
}
