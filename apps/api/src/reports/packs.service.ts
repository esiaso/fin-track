import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import {
  d, isValidTimezone, PRIORITY_LABEL, kpiByCode, localDate, nextRunAt, Permission, permissionsFor, REPORT_FORMATS, REPORT_SECTION_CODES, REPORT_SECTIONS, ReportFormat, ReportFrequencyCode, ReportSectionCode,
} from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { DomainError, Forbidden, NotFound, isUniqueViolation } from '../common/errors';
import { ReportsService } from './reports.service';
import { ClaimToCashService } from './claim-to-cash.service';
import { StatementsService } from './statements.service';
import { Pack, PackSection, renderPdf, renderXlsx } from './pack-render';
import { ReceivablesService } from '../ar/receivables.service';
import { ApService } from '../ap/ap.service';
import { CashReportsService } from '../cash/cash-reports.service';
import { CashForecastService } from '../cash/cash-forecast.service';
import { BudgetsService } from '../budgets/budgets.service';
import { BudgetReportsService } from '../budgets/budget-reports.service';
import { PayrollRemittancesService } from '../payroll/remittances.service';
import { DoctorReportsService } from '../doctors/reports.service';
import { KpisService } from '../kpis/kpis.service';
import { FopService } from '../fop/fop.service';
import { CreditService } from '../credit/credit.service';
import { LiquidityService } from '../treasury/liquidity.service';
import { SnapshotsService } from '../treasury/snapshots.service';
import { DisbursementService } from '../treasury/disbursement.service';
import { AssetsService } from '../assets/assets.service';
import { ReconService } from '../governance/recon.service';
import { ComplianceService } from '../governance/compliance.service';
import { PriceCheckService } from '../tariff/price-check.service';
import { TariffReviewsService } from '../tariff/reviews.service';
import { TariffChangesService } from '../tariff/changes.service';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { logAccess, PERSONAL_SECTIONS } from '../privacy/access-log';

export const PACK_TIMEZONE = 'Africa/Nairobi';
const CONTENT_TYPES: Record<ReportFormat, string> = { PDF: 'application/pdf', XLSX: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
const firstOfMonth = (s: string) => s.slice(0, 8) + '01';
const sum = (rows: Record<string, unknown>[], keys: string[]) => Object.fromEntries(keys.map((k) => [k, rows.reduce((a, r) => a.plus(d(String(r[k] ?? 0))), d(0)).toFixed(4)]));
const forbidden = (e: unknown) => {
  const x = e as { httpStatus?: number; status?: number; getStatus?: () => number };
  return x?.httpStatus === 403 || x?.status === 403 || x?.getStatus?.() === 403;
};

export interface PackRequest {
  companyId: string;
  sections: string[];
  format: string;
  facilityId?: string;
  asOf?: string;
  from?: string;
  to?: string;
  name?: string;
}

export interface ScheduleInput {
  companyId: string;
  name: string;
  sections: string[];
  formats: string[];
  frequency: ReportFrequencyCode;
  timeOfDay?: string;
  timezone?: string;
  dayOfWeek?: number;
  dayOfMonth?: number;
  facilityId?: string;
  recipients?: string[];
}

/**
 * Management packs: any mix of report sections rendered as one PDF or Excel file, on demand or on a schedule.
 * Each section is built by the same service the screen uses, with the requester's (or schedule owner's) access,
 * so a pack never shows more than that person could see. Files are stored with their SHA-256 for download.
 */
@Injectable()
export class PacksService {
  private readonly log = new Logger(PacksService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly reports: ReportsService,
    private readonly c2c: ClaimToCashService,
    private readonly ar: ReceivablesService,
    private readonly ap: ApService,
    private readonly cash: CashReportsService,
    private readonly forecasts: CashForecastService,
    private readonly budgets: BudgetsService,
    private readonly budgetReports: BudgetReportsService,
    private readonly remits: PayrollRemittancesService,
    private readonly doctors: DoctorReportsService,
    private readonly kpis: KpisService,
    private readonly fop: FopService,
    private readonly credit: CreditService,
    private readonly liquidity: LiquidityService,
    private readonly snapshots: SnapshotsService,
    private readonly disbursement: DisbursementService,
    private readonly statements: StatementsService,
    private readonly assets: AssetsService,
    private readonly recon: ReconService,
    private readonly compliance: ComplianceService,
    private readonly priceChecks: PriceCheckService,
    private readonly tariffReviews: TariffReviewsService,
    private readonly tariffChanges: TariffChangesService,
  ) {}

  sections() {
    return { sections: REPORT_SECTIONS, formats: REPORT_FORMATS, timezone: PACK_TIMEZONE };
  }

  private validate(sections: string[], formats: string[]) {
    const bad = sections.filter((s) => !(REPORT_SECTION_CODES as string[]).includes(s));
    if (bad.length) throw new DomainError('VALIDATION', `Unknown section(s): ${bad.join(', ')}`, 422);
    if (!sections.length) throw new DomainError('VALIDATION', 'Pick at least one section', 422);
    const badF = formats.filter((f) => !(REPORT_FORMATS as readonly string[]).includes(f));
    if (badF.length || !formats.length) throw new DomainError('VALIDATION', 'Format must be PDF or XLSX', 422);
  }

  // ───────────── building ─────────────

  async buildPack(user: AuthUser, q: { companyId: string; sections: ReportSectionCode[]; facilityId?: string | null; asOf: string; from: string; to: string; name: string }): Promise<Pack> {
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: q.companyId }, select: { name: true, baseCurrency: true } });
    const facility = q.facilityId ? await this.prisma.facility.findUnique({ where: { id: q.facilityId }, select: { name: true, companyId: true } }) : null;
    if (q.facilityId && (!facility || facility.companyId !== q.companyId)) throw NotFound('Facility', q.facilityId);
    const me = await this.prisma.user.findUnique({ where: { id: user.id }, select: { displayName: true } });
    const ctx = { ...q, facilityId: q.facilityId ?? undefined, currency: company.baseCurrency };
    const out: PackSection[] = [];
    for (const code of q.sections) {
      const def = REPORT_SECTIONS.find((s) => s.code === code)!;
      try {
        if (!user.permissions.has(def.permission)) throw Forbidden(`needs ${def.permission}`);
        out.push({ code, title: def.title, ...(await this.section(user, code, ctx)) });
      } catch (e) {
        if (!forbidden(e)) this.log.error(e);
        out.push({ code, title: def.title, tables: [], unavailable: forbidden(e) ? `you do not have access (${(e as Error).message})` : `could not be built (${(e as Error).message})` });
      }
    }
    return { name: q.name, companyName: company.name, currency: company.baseCurrency, asOf: q.asOf, from: q.from, to: q.to, facilityName: facility?.name ?? null, generatedAt: new Date().toISOString(), generatedBy: me?.displayName ?? user.email ?? user.id, sections: out };
  }

  /** One section as tables. Kept here so the pack, the single-report export and the tests agree on the layout. */
  private async section(user: AuthUser, code: ReportSectionCode, c: { companyId: string; facilityId?: string; asOf: string; from: string; to: string; currency: string }): Promise<Omit<PackSection, 'code' | 'title'>> {
    switch (code) {
      case 'TRIAL_BALANCE': {
        const tb = await this.reports.trialBalance(user, { companyId: c.companyId, facilityId: c.facilityId });
        const rows = tb.rows.map((r) => ({ ...r }));
        return {
          subtitle: `All posted journals${c.facilityId ? ' for the facility' : ''}, by account and currency`,
          tables: [{ columns: [{ key: 'accountCode', label: 'Account', width: 1 }, { key: 'accountName', label: 'Name', width: 3 }, { key: 'accountType', label: 'Type', width: 1.2 }, { key: 'currency', label: 'Ccy', width: 0.6 }, { key: 'debit', label: 'Debit', kind: 'amount' }, { key: 'credit', label: 'Credit', kind: 'amount' }, { key: 'balance', label: 'Balance', kind: 'amount' }], rows, totals: { accountCode: 'Total', ...sum(rows, ['debit', 'credit', 'balance']) } }],
          notes: tb.totals.map((t) => `${t.currency}: ${t.balanced ? 'debits equal credits' : 'NOT BALANCED'}`),
        };
      }
      case 'INCOME_STATEMENT': {
        const s = await this.statements.incomeStatement(user, { companyId: c.companyId, from: c.from, to: c.to, facilityId: c.facilityId });
        const cols = [{ key: 'code', label: 'Account', width: 0.8 }, { key: 'name', label: 'Name', width: 3 }, { key: 'current', label: `${s.from} to ${s.to}`, kind: 'amount' as const }, { key: 'comparative', label: `${s.compareFrom} to ${s.compareTo}`, kind: 'amount' as const }, { key: 'variance', label: 'Change', kind: 'amount' as const }];
        return {
          subtitle: `Revenue and expenses in ${c.currency}${c.facilityId ? ' for the facility' : ''}, with the comparative period`,
          tables: [
            ...s.sections.map((sec) => ({ title: sec.title, columns: cols, rows: sec.rows.map((r) => ({ ...r })), totals: { code: `Total ${sec.title.toLowerCase()}`, ...sec.total } })),
            { title: 'Result', columns: cols, rows: [{ code: '', name: 'Surplus (deficit) for the period', ...s.surplus }] },
          ],
          notes: ['Posted journals by journal date, at base-currency amounts. Received-not-invoiced accruals are included at the period end and reversed the next day.'],
        };
      }
      case 'BALANCE_SHEET': {
        const s = await this.statements.balanceSheet(user, { companyId: c.companyId, asOf: c.asOf });
        const cols = [{ key: 'code', label: 'Account', width: 0.8 }, { key: 'name', label: 'Name', width: 3 }, { key: 'current', label: `At ${s.asOf}`, kind: 'amount' as const }, { key: 'comparative', label: `At ${s.compareAsOf}`, kind: 'amount' as const }, { key: 'variance', label: 'Change', kind: 'amount' as const }];
        return {
          subtitle: `Company-wide position in ${c.currency} at ${s.asOf}, compared with ${s.compareAsOf}`,
          tables: [
            ...s.sections.map((sec) => ({ title: sec.title, columns: cols, rows: sec.rows.map((r) => ({ ...r })), totals: { code: `Total ${sec.title.toLowerCase()}`, ...sec.total } })),
            { title: 'Check', columns: cols, rows: [{ code: '', name: 'Total assets', ...s.totalAssets }, { code: '', name: 'Total liabilities and equity', ...s.totalLiabilitiesAndEquity }] },
          ],
          notes: [s.balanced ? 'Assets equal liabilities plus equity.' : `NOT BALANCED: difference ${d(s.difference).toFixed(2)}.`, ...(c.facilityId ? ['The balance sheet is company-wide; the facility filter does not apply to it.'] : [])],
        };
      }
      case 'CASH_FLOW': {
        const s = await this.statements.cashFlow(user, { companyId: c.companyId, from: c.from, to: c.to });
        const cols = [{ key: 'code', label: 'Account', width: 0.8 }, { key: 'name', label: 'Line', width: 3 }, { key: 'current', label: `${s.from} to ${s.to}`, kind: 'amount' as const }, { key: 'comparative', label: `${s.compareFrom} to ${s.compareTo}`, kind: 'amount' as const }];
        const merge = (a: { accountId: string | null; code: string; name: string; amount: string }[], b: { accountId: string | null; code: string; name: string; amount: string }[]) => {
          const keys = [...new Map([...a, ...b].map((l) => [l.accountId ?? l.name, l])).values()];
          return keys.map((l) => ({ code: l.code, name: l.name, current: a.find((x) => (x.accountId ?? x.name) === (l.accountId ?? l.name))?.amount ?? '0', comparative: b.find((x) => (x.accountId ?? x.name) === (l.accountId ?? l.name))?.amount ?? '0' }));
        };
        const cur = s.current;
        const cmp = s.comparative;
        return {
          subtitle: `Indirect method, in ${c.currency}, ${s.from} to ${s.to}, with the comparative period. Company-wide.`,
          tables: [
            { title: 'Operating activities', columns: cols, rows: [{ code: '', name: 'Surplus (deficit) for the period', current: cur.surplus, comparative: cmp.surplus }, ...merge(cur.operating.adjustments, cmp.operating.adjustments), ...merge(cur.operating.workingCapital, cmp.operating.workingCapital)], totals: { code: 'Net cash from operating activities', current: cur.operating.total, comparative: cmp.operating.total } },
            { title: 'Investing activities', columns: cols, rows: merge(cur.investing.lines, cmp.investing.lines), totals: { code: 'Net cash from investing activities', current: cur.investing.total, comparative: cmp.investing.total } },
            { title: 'Financing activities', columns: cols, rows: merge(cur.financing.lines, cmp.financing.lines), totals: { code: 'Net cash from financing activities', current: cur.financing.total, comparative: cmp.financing.total } },
            { title: 'Movement in cash', columns: cols, rows: [
              { code: '', name: 'Net change in cash', current: cur.netChange, comparative: cmp.netChange },
              { code: '', name: 'Exchange differences on cash', current: cur.fxEffect, comparative: cmp.fxEffect },
              { code: '', name: 'Cash at the start', current: cur.openingCash, comparative: cmp.openingCash },
              { code: '', name: 'Cash at the end', current: cur.closingCash, comparative: cmp.closingCash },
            ] },
          ],
          notes: [s.ties ? 'Ties to the movement in cash and cash equivalents on the balance sheet.' : `DOES NOT TIE: difference ${d(cur.difference).toFixed(2)}.`, 'Working capital movements are shown per account; each account\'s section can be changed under Cash flow statement > Classes.', ...(c.facilityId ? ['The cash flow statement is company-wide; the facility filter does not apply to it.'] : [])],
        };
      }
      case 'RECON_REGISTER': {
        const p = await this.prisma.fiscalPeriod.findFirst({ where: { companyId: c.companyId, startDate: { lte: new Date(c.to) }, endDate: { gte: new Date(c.to) } } });
        if (!p) return { subtitle: `No fiscal period covers ${c.to}`, tables: [] };
        const v = await this.recon.period(user, p.id);
        const STATE: Record<string, string> = { NOT_IN_REGISTER: 'Not in the register', NOT_STARTED: 'Not started', DRAFT: 'Being prepared', PREPARED: 'Waiting for review', REVIEWED: 'Reviewed', STALE: 'Ledger moved since review', NOT_DUE: 'Not due' };
        const rows = v.rows.map((r) => ({ code: r.code, name: r.name, frequency: r.frequency ?? '', preparer: r.preparer?.name ?? '', reviewer: r.reviewer?.name ?? '', ledgerBalance: r.ledgerBalance, unexplained: r.unexplained ?? '', state: STATE[r.state] ?? r.state }));
        return {
          subtitle: `Period ${v.period.code} (ends ${v.period.endDate}): ${v.summary.reviewed} of ${v.summary.due} reconciliations due are reviewed${v.summary.notInRegister ? `; ${v.summary.notInRegister} account(s) with a balance are not in the register` : ''}`,
          tables: [{ columns: [{ key: 'code', label: 'Account', width: 0.8 }, { key: 'name', label: 'Name', width: 2.6 }, { key: 'frequency', label: 'Frequency', width: 0.9 }, { key: 'preparer', label: 'Preparer', width: 1.3 }, { key: 'reviewer', label: 'Reviewer', width: 1.3 }, { key: 'ledgerBalance', label: 'Ledger', kind: 'amount' }, { key: 'unexplained', label: 'Unexplained', kind: 'amount' }, { key: 'state', label: 'State', width: 1.4 }], rows }],
          notes: ['Balances are in base currency, debit positive. A reviewed reconciliation stops counting if the ledger balance at the period end changes afterwards.'],
        };
      }
      case 'COMPLIANCE_CALENDAR': {
        const to = new Date(Date.parse(c.to + 'T00:00:00Z') + 30 * 86_400_000).toISOString().slice(0, 10);
        const cal = await this.compliance.calendar(user, { companyId: c.companyId, from: c.from, to });
        const STATE: Record<string, string> = { UPCOMING: 'Upcoming', DUE_SOON: 'Due within 7 days', OVERDUE: 'Overdue', SUBMITTED_ON_TIME: 'Submitted on time', SUBMITTED_LATE: 'Submitted late', NOT_APPLICABLE: 'Not applicable' };
        const lic = await this.compliance.licences(user, c.companyId);
        return {
          subtitle: `Due ${c.from} to ${to}: ${cal.summary.onTime} of ${cal.summary.due} due so far submitted on time${cal.summary.pct ? ` (${cal.summary.pct}%)` : ''}; ${cal.summary.overdue} overdue`,
          tables: [
            { title: 'Returns, payments and reports', columns: [{ key: 'dueDate', label: 'Due', kind: 'date' }, { key: 'name', label: 'Obligation', width: 2.4 }, { key: 'authority', label: 'To', width: 0.8 }, { key: 'periodLabel', label: 'Period', width: 1.3 }, { key: 'amount', label: 'Amount', kind: 'amount' }, { key: 'submittedOn', label: 'Submitted', kind: 'date' }, { key: 'reference', label: 'Reference', width: 1.4 }, { key: 'state', label: 'State', width: 1.3 }], rows: cal.items.map((i) => ({ ...i, amount: i.amount ?? '', submittedOn: i.submittedOn ?? '', reference: i.reference ?? '', state: STATE[i.state] })) },
            { title: 'Licences due for renewal or expired', columns: [{ key: 'name', label: 'Licence', width: 2.4 }, { key: 'authority', label: 'Authority', width: 1 }, { key: 'expiryDate', label: 'Expires', kind: 'date' }, { key: 'daysLeft', label: 'Days left', kind: 'int' }, { key: 'state', label: 'State', width: 1.1 }], rows: lic.licences.filter((l) => l.active && l.state !== 'VALID').map((l) => ({ name: l.name, authority: l.authority, expiryDate: l.expiryDate, daysLeft: l.daysLeft, state: l.state === 'EXPIRED' ? 'Expired' : 'Renewal due' })) },
          ],
        };
      }
      case 'TARIFF_EXCEPTIONS': {
        const x = await this.priceChecks.list(user, c.companyId, { from: c.from, to: c.to, facilityId: c.facilityId });
        const RESULT: Record<string, string> = { ABOVE_TARIFF: 'Above tariff', BELOW_TARIFF: 'Below tariff', NO_TARIFF: 'No approved price', UNKNOWN_SERVICE: 'Not in chargemaster' };
        const STATUS: Record<string, string> = { OPEN: 'Open', CORRECTED: 'Corrected', ACCEPTED: 'Accepted' };
        return {
          subtitle: `Invoice lines dated ${c.from} to ${c.to} billed at a price other than the approved tariff: ${x.summary.open} open (${x.summary.above} above, ${x.summary.below} below, ${x.summary.noTariff} without a tariff)`,
          tables: [{
            columns: [{ key: 'invoiceDate', label: 'Date', kind: 'date' }, { key: 'invoiceNumber', label: 'Invoice', width: 1.2 }, { key: 'service', label: 'Service', width: 2.4 }, { key: 'payerName', label: 'Payer', width: 1.4 }, { key: 'quantity', label: 'Qty', width: 0.6 }, { key: 'billedPrice', label: 'Billed', kind: 'amount' }, { key: 'tariffPrice', label: 'Tariff', kind: 'amount' }, { key: 'lineDifference', label: 'Line difference', kind: 'amount' }, { key: 'resultLabel', label: 'Result', width: 1.2 }, { key: 'statusLabel', label: 'Status', width: 0.9 }],
            rows: x.exceptions.map((e) => ({ ...e, service: `${e.serviceCode}${e.serviceName ? ` ${e.serviceName}` : ''}`, payerName: e.payer ? e.payer.code : 'Cash', tariffPrice: e.tariffPrice ?? '', lineDifference: e.lineDifference ?? '', resultLabel: RESULT[e.result] ?? e.result, statusLabel: STATUS[e.status] ?? e.status })),
          }],
          notes: ['Differences are flagged only; billing corrects them in CliniTrack with a credit note or a new invoice version.'],
        };
      }
      case 'TARIFF_REVIEWS': {
        const rv = await this.tariffReviews.list(user, c.companyId, c.asOf.slice(0, 4));
        const ch = await this.tariffChanges.list(user, c.companyId);
        const STATE: Record<string, string> = { UPCOMING: 'Upcoming', DUE: 'Due within 30 days', OVERDUE: 'Overdue', DONE_ON_TIME: 'Done on time', DONE_LATE: 'Done late' };
        const pending = ch.requests.filter((r) => r.status === 'SUBMITTED' || (r.status === 'APPROVED' && r.appliedFrom && r.appliedFrom > c.asOf));
        return {
          subtitle: `${rv.year}: ${rv.summary.onTime} of ${rv.summary.dueSoFar} reviews due so far done on time; ${rv.summary.overdue} overdue. ${pending.length} price change(s) awaiting the committee or not yet in force.`,
          tables: [
            { title: 'Departmental reviews', columns: [{ key: 'department', label: 'Department', width: 2 }, { key: 'frequency', label: 'Frequency', width: 1.1 }, { key: 'dueDate', label: 'Due', kind: 'date' }, { key: 'completedOn', label: 'Done', kind: 'date' }, { key: 'state', label: 'State', width: 1.2 }, { key: 'owner', label: 'Owner', width: 1.4 }],
              rows: rv.schedules.flatMap((s) => s.reviews.map((r) => ({ department: `${s.departmentCode} ${s.name}`, frequency: s.frequency, dueDate: r.dueDate, completedOn: r.completedOn ?? '', state: STATE[r.state], owner: s.owner?.name ?? '' }))) },
            { title: 'Pending price changes', columns: [{ key: 'requestNo', label: 'Request', width: 1.1 }, { key: 'title', label: 'Title', width: 3 }, { key: 'status', label: 'Status', width: 1 }, { key: 'approvals', label: 'Approvals', width: 0.9 }, { key: 'effective', label: 'Starts', kind: 'date' }],
              rows: pending.map((r) => ({ requestNo: r.requestNo, title: r.title, status: r.status === 'SUBMITTED' ? 'With the committee' : 'Approved', approvals: `${r.approvals} of ${r.approvalsRequired ?? '?'}`, effective: r.appliedFrom ?? r.effectiveFrom })) },
          ],
        };
      }
      case 'ASSET_REGISTER': {
        const reg = await this.assets.register(user, { companyId: c.companyId, asOf: c.asOf, facilityId: c.facilityId });
        const recon = await this.assets.reconciliation(user, c.companyId, c.asOf);
        const rows = reg.rows.map((r) => ({ ...r }));
        return {
          subtitle: `Assets on the register at ${c.asOf}${c.facilityId ? ' for the facility' : ''}, in ${c.currency}`,
          tables: [
            { columns: [{ key: 'assetNo', label: 'Asset', width: 1.1 }, { key: 'description', label: 'Description', width: 3 }, { key: 'categoryCode', label: 'Category', width: 1.6 }, { key: 'facility', label: 'Facility', width: 0.9 }, { key: 'inServiceDate', label: 'In service', width: 1.1 }, { key: 'cost', label: 'Cost', kind: 'amount' }, { key: 'accumulated', label: 'Accumulated depreciation', kind: 'amount' }, { key: 'netBookValue', label: 'Net book value', kind: 'amount' }], rows, totals: { assetNo: 'Total', ...reg.totals } },
            { title: 'Register against the ledger', columns: [{ key: 'code', label: 'Account', width: 0.8 }, { key: 'name', label: 'Name', width: 3 }, { key: 'glBalance', label: 'Ledger', kind: 'amount' }, { key: 'registerBalance', label: 'Register', kind: 'amount' }, { key: 'difference', label: 'Difference', kind: 'amount' }], rows: recon.map((r) => ({ ...r })) },
          ],
          notes: ['Accumulated depreciation counts posted depreciation runs dated on or before the as-of date. The ledger comparison is company-wide.'],
        };
      }
      case 'AR_AGEING': {
        const rows = (await this.ar.ageing(user, c.companyId, c.asOf)).map((r) => ({ ...r, debtor: r.payer ? `${r.payer.code} ${r.payer.name}` : `Patient ${r.patientRef ?? ''}` }));
        const k = ['current', 'd1_30', 'd31_60', 'd61_90', 'd91_180', 'd180_plus', 'total', 'disputed'];
        return {
          subtitle: `Open receivables by days past due at ${c.asOf}`,
          tables: [{ columns: [{ key: 'debtor', label: 'Debtor', width: 3 }, { key: 'debtorType', label: 'Type' }, { key: 'current', label: 'Current', kind: 'amount' }, { key: 'd1_30', label: '1–30', kind: 'amount' }, { key: 'd31_60', label: '31–60', kind: 'amount' }, { key: 'd61_90', label: '61–90', kind: 'amount' }, { key: 'd91_180', label: '91–180', kind: 'amount' }, { key: 'd180_plus', label: '180+', kind: 'amount' }, { key: 'total', label: 'Total', kind: 'amount' }, { key: 'disputed', label: 'Disputed', kind: 'amount' }], rows, totals: { debtor: 'Total', ...sum(rows, k) } }],
        };
      }
      case 'CLAIM_TO_CASH': {
        const f = await this.c2c.funnel(user, { companyId: c.companyId, from: c.from, to: c.to, facilityId: c.facilityId });
        return {
          subtitle: `${f.cohort}, ${c.from} to ${c.to}`,
          tables: [
            { title: 'Funnel', columns: [{ key: 'label', label: 'Stage', width: 3 }, { key: 'amount', label: 'Amount', kind: 'amount' }, { key: 'pctOfBilled', label: '% of billed', kind: 'pct' }], rows: f.stages },
            { title: 'Leakage and cycle time', columns: [{ key: 'label', label: 'Measure', width: 3 }, { key: 'value', label: 'Value', kind: 'amount' }], rows: [
              { label: 'Not claimed', value: f.leakage.notClaimed }, { label: 'Rejected by payers', value: f.leakage.rejected }, { label: 'Credited', value: f.leakage.credited },
              { label: 'Written off', value: f.leakage.writtenOff }, { label: 'Transferred to patients', value: f.leakage.transferredToPatients }, { label: 'Still open', value: f.leakage.stillOpen },
              { label: 'Days invoice to submission', value: f.cycleDays.invoiceToSubmission }, { label: 'Days submission to adjudication', value: f.cycleDays.submissionToAdjudication }, { label: 'Days invoice to first cash', value: f.cycleDays.invoiceToFirstCash },
              { label: 'Allocated to vote heads (period cash)', value: f.downstream.allocatedToVoteHeads }, { label: 'Doctor share earned', value: f.downstream.doctorShareEarned }, { label: 'Doctor share accrued (on collection)', value: f.downstream.doctorShareAccrued },
            ] },
            { title: 'By payer', columns: [{ key: 'name', label: 'Payer', width: 2.6 }, { key: 'type', label: 'Type' }, { key: 'billed', label: 'Billed', kind: 'amount' }, { key: 'claimed', label: 'Claimed', kind: 'amount' }, { key: 'approved', label: 'Approved', kind: 'amount' }, { key: 'rejected', label: 'Rejected', kind: 'amount' }, { key: 'collected', label: 'Collected', kind: 'amount' }, { key: 'open', label: 'Open', kind: 'amount' }, { key: 'collectionRate', label: 'Collected %', kind: 'pct' }, { key: 'daysToCash', label: 'Days to cash', kind: 'int' }], rows: f.byPayer, totals: { name: 'Total', ...sum(f.byPayer, ['billed', 'claimed', 'approved', 'rejected', 'collected', 'open']) } },
          ],
          notes: [f.downstream.allocatedNote, `Direct-billed payers: billed ${d(f.direct.billed).toFixed(2)}, collected ${d(f.direct.collected).toFixed(2)}, open ${d(f.direct.open).toFixed(2)}.`],
        };
      }
      case 'AP_AGEING': {
        const rows = (await this.ap.ageing(user, c.companyId, c.asOf)).map((r) => ({ ...r, name: `${r.supplier.code} ${r.supplier.name}` }));
        const k = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus', 'total'];
        return { subtitle: `Open supplier balances by days past due at ${c.asOf}`, tables: [{ columns: [{ key: 'name', label: 'Supplier', width: 3 }, { key: 'currency', label: 'Ccy', width: 0.6 }, { key: 'current', label: 'Current', kind: 'amount' }, { key: 'd1_30', label: '1–30', kind: 'amount' }, { key: 'd31_60', label: '31–60', kind: 'amount' }, { key: 'd61_90', label: '61–90', kind: 'amount' }, { key: 'd90_plus', label: '90+', kind: 'amount' }, { key: 'total', label: 'Total', kind: 'amount' }], rows, totals: { name: 'Total', ...sum(rows, k) } }] };
      }
      case 'CASH_POSITION': {
        const p = await this.cash.position(user, c.companyId, c.asOf);
        const rows = p.accounts.map((a) => ({ name: `${a.code} ${a.name}`, currency: a.currency, glBalance: a.glBalance, statementDate: a.statement?.periodTo ?? null, statementBalance: a.statement?.closingBalance ?? null, lastReconciled: a.lastReconciled?.asOfDate ?? null, unmatched: a.unmatchedStatement.count, openGl: a.openGl.count }));
        return { subtitle: `Book (GL) balance per bank account at ${c.asOf}, with the latest statement and reconciliation`, tables: [{ columns: [{ key: 'name', label: 'Account', width: 3 }, { key: 'currency', label: 'Ccy', width: 0.6 }, { key: 'glBalance', label: 'Book balance', kind: 'amount' }, { key: 'statementDate', label: 'Statement to', kind: 'date' }, { key: 'statementBalance', label: 'Statement balance', kind: 'amount' }, { key: 'lastReconciled', label: 'Reconciled to', kind: 'date' }, { key: 'unmatched', label: 'Unmatched lines', kind: 'int' }, { key: 'openGl', label: 'Open GL items', kind: 'int' }], rows }] };
      }
      case 'CASH_FORECAST': {
        const f = await this.forecasts.forecast(user, c.companyId, c.asOf, 13);
        const cats = (k: 'inflows' | 'outflows') => [...new Set(f.weeks.flatMap((w) => Object.keys(w[k])))].sort();
        const ins = cats('inflows');
        const outs = cats('outflows');
        const SHORT: Record<string, string> = { AR_PAYERS: 'Payers', AR_PATIENTS: 'Patients', AP_SUPPLIERS: 'Suppliers', PAYROLL_NET: 'Net pay', PAYROLL_PROJECTED: 'Pay (est.)', STATUTORY: 'Statutory', STATUTORY_PROJECTED: 'Stat. (est.)', DOCTORS: 'Doctors', REFUNDS: 'Refunds', MANUAL_IN: 'Other', MANUAL_OUT: 'Other' };
        const label = (s: string) => SHORT[s] ?? s.replace(/_/g, ' ').toLowerCase();
        const rows = f.weeks.map((w) => ({ week: `W${w.week} from ${w.from.slice(8)}/${w.from.slice(5, 7)}`, opening: w.opening, ...Object.fromEntries(ins.map((k) => ['in_' + k, w.inflows[k] ?? null])), totalIn: w.totalIn, ...Object.fromEntries(outs.map((k) => ['out_' + k, w.outflows[k] ?? null])), totalOut: w.totalOut, closing: w.closing }));
        return {
          subtitle: `Weekly from ${f.asOf}; opening is the book balance of ${f.bankAccounts} bank account(s). Lowest closing ${d(f.lowest.closing).toFixed(2)} in week ${f.lowest.week}.`,
          tables: [{ columns: [{ key: 'week', label: 'Week', width: 1.4 }, { key: 'opening', label: 'Opening', kind: 'amount' }, ...ins.map((k) => ({ key: 'in_' + k, label: `+ ${label(k)}`, kind: 'amount' as const })), { key: 'totalIn', label: 'Total in', kind: 'amount' }, ...outs.map((k) => ({ key: 'out_' + k, label: `- ${label(k)}`, kind: 'amount' as const })), { key: 'totalOut', label: 'Total out', kind: 'amount' }, { key: 'closing', label: 'Closing', kind: 'amount' }], rows }],
          notes: [
            `Receipts are timed by each payer's average days beyond due over the last ${f.assumptions.lookbackDays} days; unadjudicated claims are reduced by the payer's rejection rate; patient balances by the patient collection rate (${(Number(f.assumptions.patientCollectionRate) * 100).toFixed(1)}%).`,
            `Left out: disputed receivables ${d(f.excluded.disputedReceivables).toFixed(2)}, payables on hold ${d(f.excluded.payablesOnHold).toFixed(2)}. Beyond the horizon: in ${d(f.beyondHorizon.totalIn).toFixed(2)}, out ${d(f.beyondHorizon.totalOut).toFixed(2)}.`,
            ...(f.assumptions.projectedPayroll.length ? [`Payroll for ${f.assumptions.projectedPayroll.map((p) => p.period).join(', ')} is an estimate from the last regular batch.`] : []),
          ],
        };
      }
      case 'LIQUIDITY': {
        const l = await this.liquidity.view(user, c.companyId, c.asOf);
        const CAT: Record<string, string> = { AP_SUPPLIERS: 'Suppliers', PAYROLL_NET: 'Net pay', PAYROLL_PROJECTED: 'Pay (estimated)', STATUTORY: 'Statutory', STATUTORY_PROJECTED: 'Statutory (estimated)', DOCTORS: 'Doctors', REFUNDS: 'Refunds', MANUAL_OUT: 'Other' };
        return {
          subtitle: `Cash at ${l.asOf}: ${d(l.cash).toFixed(2)} ${l.currency}. Committed outflows over ${l.horizonWeeks} weeks ${d(l.committedOut).toFixed(2)}; runway ${l.runwayDays === null ? 'not limited (nothing committed)' : `${l.runwayDays} days`}.`,
          tables: [
            { title: 'Cash by account', columns: [{ key: 'code', label: 'Account', width: 1 }, { key: 'name', label: 'Name', width: 2.6 }, { key: 'kind', label: 'Kind', width: 0.8 }, { key: 'facility', label: 'Facility', width: 0.8 }, { key: 'currency', label: 'Ccy', width: 0.6 }, { key: 'balance', label: 'Book balance', kind: 'amount' }], rows: l.accounts },
            { title: 'By currency', columns: [{ key: 'currency', label: 'Ccy', width: 0.6 }, { key: 'accounts', label: 'Accounts', kind: 'int' }, { key: 'balance', label: 'Balance', kind: 'amount' }], rows: l.byCurrency },
            { title: 'Committed outflows (13 weeks)', columns: [{ key: 'category', label: 'Category', width: 2 }, { key: 'amount', label: 'Amount', kind: 'amount' }], rows: Object.entries(l.committedByCategory).map(([k, v]) => ({ category: CAT[k] ?? k, amount: v })) },
            { title: 'Payment runs approved and awaiting release', columns: [{ key: 'kind', label: 'Run', width: 0.9 }, { key: 'runNo', label: 'Number', width: 1.2 }, { key: 'date', label: 'Date', kind: 'date' }, { key: 'currency', label: 'Ccy', width: 0.6 }, { key: 'amount', label: 'Amount', kind: 'amount' }], rows: l.awaitingRelease },
          ],
          notes: [`Runway is base-currency book cash divided by the average daily committed outflow over the next ${l.horizonWeeks * 7} days. Lowest forecast closing ${d(l.lowest.closing).toFixed(2)} in week ${l.lowest.week}.`],
        };
      }
      case 'FORECAST_ACCURACY': {
        const a = await this.snapshots.accuracy(user, c.companyId, c.from, c.to);
        return {
          subtitle: `Each week's frozen forecast of closing cash against the actual closing book cash (${a.currency}), for weeks ending ${c.from} to ${c.to}`,
          tables: [
            { title: 'By month', columns: [{ key: 'month', label: 'Month', width: 0.9 }, { key: 'weeks', label: 'Weeks', kind: 'int', width: 0.6 }, { key: 'absError', label: 'Total difference', kind: 'amount' }, { key: 'actual', label: 'Total actual', kind: 'amount' }, { key: 'accuracy', label: 'Accuracy', kind: 'pct' }], rows: a.months },
            { title: 'By week', columns: [{ key: 'asOf', label: 'Frozen', kind: 'date' }, { key: 'weekEnd', label: 'Week ends', kind: 'date' }, { key: 'forecast', label: 'Forecast', kind: 'amount' }, { key: 'actual', label: 'Actual', kind: 'amount' }, { key: 'difference', label: 'Difference', kind: 'amount' }, { key: 'accuracy', label: 'Accuracy', kind: 'pct' }], rows: a.weeks.map((w) => ({ ...w })) },
          ],
          notes: ['Accuracy = 100 − |actual − forecast| ÷ actual × 100, floored at 0. A month adds up its weeks’ differences and actual balances before dividing.'],
        };
      }
      case 'PAYMENT_PRIORITY': {
        const p = await this.disbursement.plan(user, c.companyId, c.asOf);
        const rows = p.payments.map((x) => ({ ...x, category: PRIORITY_LABEL[x.category], fits: x.fits ? 'Yes' : 'No' }));
        return {
          subtitle: `Payments due ${p.from} to ${p.to} (${p.currency}) in priority order, against cash ${d(p.cash).toFixed(2)} plus expected receipts ${d(p.expectedReceipts).toFixed(2)}`,
          tables: [
            { title: 'By category', columns: [{ key: 'label', label: 'Category', width: 1.4 }, { key: 'count', label: 'Items', kind: 'int', width: 0.6 }, { key: 'amount', label: 'Due', kind: 'amount' }, { key: 'fits', label: 'Fits in cash', kind: 'amount' }], rows: p.byCategory },
            { title: 'Payments', columns: [{ key: 'rank', label: '#', kind: 'int', width: 0.4 }, { key: 'category', label: 'Category', width: 1 }, { key: 'ref', label: 'Reference', width: 1.4 }, { key: 'payee', label: 'Payee', width: 2 }, { key: 'dueDate', label: 'Due', kind: 'date' }, { key: 'amount', label: 'Amount', kind: 'amount' }, { key: 'cumulative', label: 'Running total', kind: 'amount' }, { key: 'fits', label: 'Fits', width: 0.5 }], rows, totals: { rank: '', category: 'Total', amount: p.totalDue } },
          ],
          notes: [`Order: statutory, salaries, doctors' fees, suppliers; then oldest due date. ${d(p.shortfall).gt(0) ? `Short by ${d(p.shortfall).toFixed(2)}: payments marked "No" wait for cash.` : 'Everything due fits in the cash available.'}`],
        };
      }
      case 'PAYABLES_MEETING': {
        const p = await this.disbursement.payablesPack(user, c.companyId, c.asOf);
        return {
          subtitle: `What stands between supplier invoices and payment at ${p.asOf}`,
          tables: [
            { title: 'Open match exceptions', columns: [{ key: 'invoiceNumber', label: 'Invoice', width: 1.2 }, { key: 'supplier', label: 'Supplier', width: 2 }, { key: 'type', label: 'Exception', width: 1.2 }, { key: 'message', label: 'Detail', width: 3 }, { key: 'total', label: 'Invoice total', kind: 'amount' }, { key: 'ageDays', label: 'Days open', kind: 'int', width: 0.7 }], rows: p.exceptions },
            { title: 'Invoices on hold or disputed', columns: [{ key: 'invoiceNumber', label: 'Invoice', width: 1.2 }, { key: 'supplier', label: 'Supplier', width: 2 }, { key: 'state', label: 'State', width: 0.9 }, { key: 'currency', label: 'Ccy', width: 0.6 }, { key: 'open', label: 'Open', kind: 'amount' }, { key: 'dueDate', label: 'Due', kind: 'date' }], rows: p.onHold },
            { title: 'Goods received, not invoiced', columns: [{ key: 'poNumber', label: 'PO', width: 1.1 }, { key: 'supplier', label: 'Supplier', width: 2 }, { key: 'description', label: 'Item', width: 2.4 }, { key: 'qtyReceived', label: 'Received', width: 0.7 }, { key: 'qtyInvoiced', label: 'Invoiced', width: 0.7 }, { key: 'currency', label: 'Ccy', width: 0.6 }, { key: 'amount', label: 'Not invoiced', kind: 'amount' }], rows: p.receivedNotInvoiced },
          ],
        };
      }
      case 'RECON_EXCEPTIONS': {
        const x = await this.cash.exceptions(user, c.companyId);
        const rows = x.items.map((i) => ({ ...i, account: i.bankAccount ?? '' }));
        return { subtitle: 'What stands between the books and a signed-off bank reconciliation', tables: [{ columns: [{ key: 'type', label: 'Exception', width: 1.6 }, { key: 'account', label: 'Account', width: 1 }, { key: 'count', label: 'Items', kind: 'int', width: 0.7 }, { key: 'amount', label: 'Amount', kind: 'amount' }, { key: 'oldest', label: 'Oldest', kind: 'date' }, { key: 'message', label: 'Detail', width: 4 }], rows }] };
      }
      case 'BUDGET_VS_ACTUAL': {
        const list = await this.budgets.list(user, c.companyId);
        const b = list.find((x) => x.status === 'APPROVED' && x.startDate.toISOString().slice(0, 10) <= c.asOf && x.endDate.toISOString().slice(0, 10) >= c.asOf) ?? list.find((x) => x.status === 'APPROVED');
        if (!b) return { subtitle: 'No approved budget', tables: [] , notes: ['There is no approved budget for this company yet.'] };
        const p = await this.budgetReports.position(user, b.id);
        const rows = p.rows.map((r) => ({ ...r, name: `${r.code} ${r.name}`, utilisation: r.utilisation === null ? null : Number(r.utilisation) * 100 }));
        const k = ['current', 'preCommitted', 'committed', 'receivedNotInvoiced', 'actual', 'available'];
        return {
          subtitle: `${b.name} (${b.fiscalYear}); appropriation, encumbrances and actuals by vote head`,
          tables: [{ columns: [{ key: 'name', label: 'Vote head', width: 3 }, { key: 'current', label: 'Budget', kind: 'amount' }, { key: 'preCommitted', label: 'Requisitioned', kind: 'amount' }, { key: 'committed', label: 'Committed', kind: 'amount' }, { key: 'receivedNotInvoiced', label: 'Received not invoiced', kind: 'amount' }, { key: 'actual', label: 'Actual', kind: 'amount' }, { key: 'available', label: 'Available', kind: 'amount' }, { key: 'utilisation', label: 'Used', kind: 'pct', width: 0.8 }], rows, totals: { name: 'Total', ...sum(rows, k) } }],
          notes: [`Outside the budget: unmapped expense ${d(p.outsideBudget.unmappedActual).toFixed(2)}; unassigned commitments ${d(p.outsideBudget.unassignedCommitments).toFixed(2)} (${p.outsideBudget.unassignedCount}).`],
        };
      }
      case 'PAYROLL_LIABILITIES': {
        const rows = await this.remits.schedule(user, c.companyId, c.asOf);
        const k = ['accrued', 'remitted', 'offset', 'open', 'overdue', 'scheduled'];
        return { subtitle: `Accrued, remitted and open payroll deductions per creditor at ${c.asOf}`, tables: [{ columns: [{ key: 'name', label: 'Creditor', width: 2.6 }, { key: 'kind', label: 'Kind' }, { key: 'accrued', label: 'Accrued', kind: 'amount' }, { key: 'remitted', label: 'Remitted', kind: 'amount' }, { key: 'offset', label: 'Offsets', kind: 'amount' }, { key: 'open', label: 'Open', kind: 'amount' }, { key: 'overdue', label: 'Overdue', kind: 'amount' }, { key: 'scheduled', label: 'On a run', kind: 'amount' }, { key: 'nextDue', label: 'Next due', kind: 'date' }], rows, totals: { name: 'Total', ...sum(rows, k) } }] };
      }
      case 'STATUTORY_AGEING': {
        const rows = (await this.remits.ageing(user, c.companyId, c.asOf)).filter((r) => r.kind === 'STATUTORY');
        const k = ['notDue', 'd1_30', 'd31_60', 'd61_90', 'd90_plus', 'total'];
        return { subtitle: `Unremitted statutory deductions by days past the due date at ${c.asOf}`, tables: [{ columns: [{ key: 'name', label: 'Authority', width: 3 }, { key: 'notDue', label: 'Not due', kind: 'amount' }, { key: 'd1_30', label: '1–30', kind: 'amount' }, { key: 'd31_60', label: '31–60', kind: 'amount' }, { key: 'd61_90', label: '61–90', kind: 'amount' }, { key: 'd90_plus', label: '90+', kind: 'amount' }, { key: 'total', label: 'Total', kind: 'amount' }], rows, totals: { name: 'Total', ...sum(rows, k) } }] };
      }
      case 'DOCTOR_FUND': {
        const p = await this.doctors.positions(user, c.companyId);
        const rows = p.doctors.map((x) => ({ ...x, doctor: `${x.code} ${x.name}` }));
        const k = ['billed', 'collected', 'earned', 'accrued', 'payable', 'disbursedNet', 'exposure'];
        return { subtitle: 'Doctor fee fund: billed and collected fees, shares accrued on collection, balance payable and advance exposure', tables: [{ columns: [{ key: 'doctor', label: 'Doctor', width: 2.6 }, { key: 'model', label: 'Contract' }, { key: 'billed', label: 'Billed', kind: 'amount' }, { key: 'collected', label: 'Collected', kind: 'amount' }, { key: 'earned', label: 'Share earned', kind: 'amount' }, { key: 'accrued', label: 'Accrued', kind: 'amount' }, { key: 'payable', label: 'Fund balance', kind: 'amount' }, { key: 'disbursedNet', label: 'Paid (net)', kind: 'amount' }, { key: 'exposure', label: 'Advance exposure', kind: 'amount' }], rows, totals: { doctor: 'Total', ...sum(rows, k) } }], notes: p.uncontracted.length ? [`${p.uncontracted.length} doctor reference(s) have fee lines but no approved contract.`] : [] };
      }
      case 'KPI_SCORECARDS': {
        const cards = (await this.kpis.listScorecards(user, { companyId: c.companyId })).filter((s) => s.periodTo.toISOString().slice(0, 10) >= c.from && s.periodFrom.toISOString().slice(0, 10) <= c.to);
        const rows = cards.map((s) => ({ role: s.role.replace('_', ' ').toLowerCase(), subject: s.subject?.name ?? 'Team', period: `${s.periodFrom.toISOString().slice(0, 10)} to ${s.periodTo.toISOString().slice(0, 10)}`, status: s.status, totalScore: s.totalScore?.toString() ?? null, rating: s.rating?.replace('_', ' ').toLowerCase() ?? null, openAppeals: s.openAppeals }));
        return { subtitle: 'Collection and claims team scorecards overlapping the period (drafts are marked as such)', tables: [{ columns: [{ key: 'role', label: 'Role', width: 1.4 }, { key: 'subject', label: 'Person', width: 2 }, { key: 'period', label: 'Period', width: 1.8 }, { key: 'status', label: 'Status' }, { key: 'totalScore', label: 'Score', kind: 'amount', width: 0.8 }, { key: 'rating', label: 'Rating' }, { key: 'openAppeals', label: 'Open appeals', kind: 'int', width: 0.8 }], rows }], notes: [`Scores are weighted against approved targets; each KPI is capped. See ${kpiByCode('DM_CEI') ? 'the KPI catalogue' : 'KPIs'} for definitions.`] };
      }
      case 'CREDIT_REVIEW': {
        const accts = await this.credit.accounts(user, c.companyId);
        const rows = accts.map((a) => ({
          payer: `${a.payer.code} ${a.payer.name}`, status: a.status === 'WATCH' ? 'On watch' : a.status === 'SUSPENDED' ? 'Suspended' : 'Active', limit: a.creditLimit, exposure: a.exposure,
          utilisation: a.utilisationPct, oldest: a.oldestDaysPastDue, review: a.reviewDate ? `${a.reviewDate}${a.reviewOverdue ? ' (overdue)' : ''}` : 'not set', reason: a.statusReason,
        }));
        const suspended = rows.filter((r) => r.status === 'Suspended');
        const cols = [{ key: 'payer', label: 'Payer', width: 2.2 }, { key: 'status', label: 'Status', width: 0.9 }, { key: 'limit', label: 'Credit limit', kind: 'amount' as const }, { key: 'exposure', label: 'Exposure', kind: 'amount' as const }, { key: 'utilisation', label: 'Used', kind: 'pct' as const, width: 0.6 }, { key: 'oldest', label: 'Oldest days past due', kind: 'int' as const, width: 0.9 }, { key: 'review', label: 'Next review', width: 1.1 }];
        return {
          subtitle: 'Every payer account by status and exposure (open receivables plus unbilled work reported by CliniTrack), with the suspension list',
          tables: [
            { title: 'Suspension list', columns: [...cols.slice(0, 4), { key: 'reason', label: 'Why', width: 3 }], rows: suspended },
            { title: 'All payer accounts', columns: cols, rows },
          ],
          notes: [`${suspended.length} suspended and ${rows.filter((r) => r.status === 'On watch').length} on watch. Status changes are sent to CliniTrack, which decides whether to require deposits or stop credit.`],
        };
      }
      case 'FOP_KPIS': {
        const reg = await this.fop.register(user, { companyId: c.companyId, facilityId: c.facilityId });
        const fmt = (r: { value: string | null; status: string } | null, unit: string) => (!r ? 'n/a' : r.status === 'AWAITING' ? 'awaiting data' : r.value === null ? 'no data' : `${d(r.value).toFixed(unit === 'PCT' ? 2 : 1)}${unit === 'PCT' ? '%' : ''}`);
        const rows = reg.kpis.map((k) => ({
          ref: k.definition.ref, name: k.definition.name, owner: k.owner?.name ?? 'Not named',
          period: k.previous?.periodKey ?? '', last: fmt(k.previous, k.definition.unit), lastRag: k.previous?.rag ?? '',
          current: fmt(k.current, k.definition.unit), currentRag: k.current?.rag ?? '',
          target: k.previous?.target ?? k.current?.target ?? 'not approved',
        }));
        return {
          subtitle: 'Financial Operations Framework KPIs: the last completed period (frozen once past its grace days) and the current period so far',
          tables: [{ columns: [{ key: 'ref', label: 'Ref', width: 0.5 }, { key: 'name', label: 'KPI', width: 2.6 }, { key: 'owner', label: 'Owner', width: 1.6 }, { key: 'period', label: 'Last period', width: 1 }, { key: 'last', label: 'Result', width: 1 }, { key: 'lastRag', label: 'RAG', width: 0.8 }, { key: 'current', label: 'This period', width: 1 }, { key: 'currentRag', label: 'RAG', width: 0.8 }, { key: 'target', label: 'Target', width: 0.9 }], rows }],
          notes: ['Green meets the approved target, amber is within the amber band, red is beyond it. KPIs marked awaiting data need records from CliniTrack, SupplyTrack or a later FinTrack increment.'],
        };
      }
    }
  }

  // ───────────── runs ─────────────

  private dates(q: { asOf?: string; from?: string; to?: string }) {
    const asOf = q.asOf ?? localDate(new Date(), PACK_TIMEZONE);
    const from = q.from ?? firstOfMonth(asOf);
    const to = q.to ?? asOf;
    if (to < from) throw new DomainError('VALIDATION', 'The period ends before it starts', 422);
    return { asOf, from, to };
  }

  /** Build, render and store a pack now. */
  async run(user: AuthUser, q: PackRequest, scheduleId?: string) {
    assertScope(user, Permission.REPORT_READ, q.companyId, q.facilityId);
    this.validate(q.sections, [q.format]);
    const { asOf, from, to } = this.dates(q);
    const name = q.name ?? (q.sections.length === 1 ? REPORT_SECTIONS.find((s) => s.code === q.sections[0])!.title : 'Management pack');
    let run;
    try {
      run = await this.prisma.reportRun.create({ data: { companyId: q.companyId, scheduleId, name, sections: q.sections, facilityId: q.facilityId, asOf: new Date(asOf), format: q.format, status: 'RUNNING', requestedBy: user.id } });
    } catch (e) {
      if (scheduleId && isUniqueViolation(e)) return null; // another worker already produced this slot
      throw e;
    }
    try {
      const pack = await this.buildPack(user, { companyId: q.companyId, sections: q.sections as ReportSectionCode[], facilityId: q.facilityId, asOf, from, to, name });
      const content = q.format === 'PDF' ? await renderPdf(pack) : await renderXlsx(pack);
      const sha256 = createHash('sha256').update(content).digest('hex');
      const fileName = `${name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase()}-${asOf}.${q.format === 'PDF' ? 'pdf' : 'xlsx'}`;
      const skipped = pack.sections.filter((s) => s.unavailable).map((s) => `${s.title}: ${s.unavailable}`);
      return await this.prisma.$transaction(async (tx) => {
        const out = await tx.reportRun.update({
          where: { id: run.id },
          data: { status: 'DONE', content, sha256, sizeBytes: content.length, fileName, contentType: CONTENT_TYPES[q.format as ReportFormat], finishedAt: new Date(), error: skipped.length ? `Not included: ${skipped.join('; ')}` : null },
          omit: { content: true },
        });
        await this.audit.record(tx, { actorId: user.id, action: 'REPORT_PACK_GENERATED', entityType: 'report_run', entityId: run.id, companyId: q.companyId, data: { sections: q.sections, format: q.format, asOf, from, to, sha256, scheduleId: scheduleId ?? null } });
        await this.outbox.add(tx, { aggregateType: 'report_run', aggregateId: run.id, eventType: 'fintrack.report.pack.generated', payload: { runId: run.id, companyId: q.companyId, scheduleId: scheduleId ?? null, name, format: q.format, asOf, sha256, sizeBytes: content.length, fileName } });
        return out;
      });
    } catch (e) {
      this.log.error(e);
      await this.prisma.reportRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: String((e as Error).message ?? e).slice(0, 1000), finishedAt: new Date() } });
      throw e;
    }
  }

  /** Render one section straight to a file without storing it (the export button on each report screen). */
  async export(user: AuthUser, q: PackRequest) {
    assertScope(user, Permission.REPORT_READ, q.companyId, q.facilityId);
    this.validate(q.sections, [q.format]);
    const { asOf, from, to } = this.dates(q);
    const def = REPORT_SECTIONS.find((s) => s.code === q.sections[0])!;
    if (!user.permissions.has(def.permission)) throw Forbidden(`Exporting ${def.title.toLowerCase()} needs ${def.permission}`);
    const name = q.name ?? def.title;
    const pack = await this.buildPack(user, { companyId: q.companyId, sections: q.sections as ReportSectionCode[], facilityId: q.facilityId, asOf, from, to, name });
    const content = q.format === 'PDF' ? await renderPdf(pack) : await renderXlsx(pack);
    for (const code of q.sections) if (PERSONAL_SECTIONS[code]) await logAccess(this.prisma, user, { companyId: q.companyId, action: 'EXPORT', subjectType: PERSONAL_SECTIONS[code], resource: `reports.export:${code}` });
    return { content, contentType: CONTENT_TYPES[q.format as ReportFormat], fileName: `${name.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}-${asOf}.${q.format === 'PDF' ? 'pdf' : 'xlsx'}` };
  }

  private mayOpen(user: AuthUser, run: { requestedBy: string; companyId: string; scheduleId: string | null }, schedule?: { ownerId: string; recipients: string[] } | null) {
    if (run.requestedBy === user.id) return true;
    if (schedule?.recipients.includes(user.id) && hasScopedPermission(user, Permission.REPORT_READ, run.companyId)) return true;
    return hasScopedPermission(user, Permission.AUDIT_READ, run.companyId);
  }

  async listRuns(user: AuthUser, companyId: string) {
    assertScope(user, Permission.REPORT_READ, companyId);
    const audit = hasScopedPermission(user, Permission.AUDIT_READ, companyId);
    const rows = await this.prisma.reportRun.findMany({
      where: { companyId, ...(audit ? {} : { OR: [{ requestedBy: user.id }, { schedule: { recipients: { has: user.id } } }] }) },
      omit: { content: true },
      include: { schedule: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.requestedBy))] } }, select: { id: true, displayName: true } });
    return rows.map((r) => ({ ...r, requestedByName: users.find((u) => u.id === r.requestedBy)?.displayName ?? null }));
  }

  async download(user: AuthUser, id: string) {
    const run = await this.prisma.reportRun.findUnique({ where: { id }, include: { schedule: { select: { ownerId: true, recipients: true } } } });
    if (!run) throw NotFound('Report run', id);
    assertScope(user, Permission.REPORT_READ, run.companyId);
    if (!this.mayOpen(user, run, run.schedule)) throw Forbidden('Only the person who ran this pack, its recipients or an auditor can open it');
    if (run.purgedAt) throw new DomainError('REPORT_PURGED', `The file was removed on ${run.purgedAt.toISOString().slice(0, 10)} under the retention policy; its SHA-256 was ${run.sha256}`, 410);
    if (run.status !== 'DONE' || !run.content) throw new DomainError('NOT_READY', `This run is ${run.status}`, 409);
    for (const code of run.sections) if (PERSONAL_SECTIONS[code]) await logAccess(this.prisma, user, { companyId: run.companyId, action: 'EXPORT', subjectType: PERSONAL_SECTIONS[code], resource: `reports.run:${id}:${code}` });
    return { content: Buffer.from(run.content), contentType: run.contentType!, fileName: run.fileName!, sha256: run.sha256! };
  }

  // ───────────── schedules ─────────────

  /** People who may receive a pack: active users who can read reports in the company. */
  async recipients(user: AuthUser, companyId: string) {
    assertScope(user, Permission.REPORT_SCHEDULE, companyId);
    const grants = await this.prisma.roleAssignment.findMany({ where: { OR: [{ companyId }, { companyId: null }], user: { active: true } }, include: { user: { select: { id: true, displayName: true, email: true } } } });
    const by = new Map<string, { id: string; displayName: string; email: string; roles: string[] }>();
    for (const g of grants) by.set(g.userId, { ...g.user, roles: [...(by.get(g.userId)?.roles ?? []), g.role] });
    return [...by.values()].filter((u) => permissionsFor(u.roles).has(Permission.REPORT_READ)).map(({ roles: _r, ...u }) => u).sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  private async checkRecipients(companyId: string, ids: string[]) {
    if (!ids.length) return;
    const grants = await this.prisma.roleAssignment.findMany({ where: { userId: { in: ids }, OR: [{ companyId }, { companyId: null }], user: { active: true } }, select: { userId: true, role: true } });
    const bad = ids.filter((id) => !permissionsFor(grants.filter((g) => g.userId === id).map((g) => g.role)).has(Permission.REPORT_READ));
    if (bad.length) throw new DomainError('VALIDATION', `Recipients must be active users who can read reports in this company (${bad.length} cannot)`, 422);
  }

  private timing(x: { frequency: ReportFrequencyCode; timeOfDay?: string; timezone?: string; dayOfWeek?: number | null; dayOfMonth?: number | null }) {
    const tz = x.timezone ?? PACK_TIMEZONE;
    if (!isValidTimezone(tz)) throw new DomainError('VALIDATION', `Unknown time zone ${tz}`, 422);
    const t = { frequency: x.frequency, timeOfDay: x.timeOfDay ?? '07:00', timezone: tz, dayOfWeek: x.frequency === 'WEEKLY' ? x.dayOfWeek ?? 1 : null, dayOfMonth: x.frequency === 'MONTHLY' ? x.dayOfMonth ?? 1 : null };
    if (t.dayOfWeek !== null && (t.dayOfWeek < 1 || t.dayOfWeek > 7)) throw new DomainError('VALIDATION', 'dayOfWeek is 1 (Monday) to 7 (Sunday)', 422);
    if (t.dayOfMonth !== null && (t.dayOfMonth < 1 || t.dayOfMonth > 28)) throw new DomainError('VALIDATION', 'dayOfMonth is 1–28', 422);
    return { ...t, nextRunAt: nextRunAt(t, new Date()) };
  }

  async listSchedules(user: AuthUser, companyId: string) {
    assertScope(user, Permission.REPORT_READ, companyId);
    const rows = await this.prisma.reportSchedule.findMany({ where: { companyId }, orderBy: [{ active: 'desc' }, { nextRunAt: 'asc' }] });
    const ids = [...new Set(rows.flatMap((r) => [r.ownerId, ...r.recipients]))];
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true, email: true } });
    const name = (id: string) => users.find((u) => u.id === id)?.displayName ?? id;
    return rows.map((r) => ({ ...r, ownerName: name(r.ownerId), recipientNames: r.recipients.map(name) }));
  }

  async createSchedule(user: AuthUser, x: ScheduleInput) {
    assertScope(user, Permission.REPORT_SCHEDULE, x.companyId, x.facilityId);
    this.validate(x.sections, x.formats);
    const t = this.timing(x);
    const recipients = [...new Set(x.recipients ?? [])];
    await this.checkRecipients(x.companyId, recipients);
    return this.prisma.$transaction(async (tx) => {
      const s = await tx.reportSchedule.create({ data: { companyId: x.companyId, name: x.name, sections: x.sections, formats: [...new Set(x.formats)], facilityId: x.facilityId, ...t, recipients, ownerId: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'REPORT_SCHEDULE_CREATED', entityType: 'report_schedule', entityId: s.id, companyId: x.companyId, data: { name: x.name, sections: x.sections, formats: x.formats, frequency: x.frequency, recipients } });
      return s;
    });
  }

  /** Only the owner changes a schedule (it runs with the owner's access). */
  async updateSchedule(user: AuthUser, id: string, x: Partial<Omit<ScheduleInput, 'companyId'>> & { active?: boolean }) {
    const s = await this.prisma.reportSchedule.findUnique({ where: { id } });
    if (!s) throw NotFound('Report schedule', id);
    assertScope(user, Permission.REPORT_SCHEDULE, s.companyId, s.facilityId);
    if (s.ownerId !== user.id) throw Forbidden('Only the owner can change a schedule; it runs with the owner\'s access');
    const sections = x.sections ?? s.sections;
    const formats = x.formats ?? s.formats;
    this.validate(sections, formats);
    const t = this.timing({ frequency: x.frequency ?? s.frequency, timeOfDay: x.timeOfDay ?? s.timeOfDay, timezone: x.timezone ?? s.timezone, dayOfWeek: x.dayOfWeek ?? s.dayOfWeek, dayOfMonth: x.dayOfMonth ?? s.dayOfMonth });
    const recipients = x.recipients ? [...new Set(x.recipients)] : s.recipients;
    await this.checkRecipients(s.companyId, recipients);
    return this.prisma.$transaction(async (tx) => {
      const out = await tx.reportSchedule.update({ where: { id }, data: { name: x.name ?? s.name, sections, formats, recipients, active: x.active ?? s.active, ...t } });
      await this.audit.record(tx, { actorId: user.id, action: 'REPORT_SCHEDULE_UPDATED', entityType: 'report_schedule', entityId: id, companyId: s.companyId, data: x });
      return out;
    });
  }

  async runScheduleNow(user: AuthUser, id: string) {
    const s = await this.prisma.reportSchedule.findUnique({ where: { id } });
    if (!s) throw NotFound('Report schedule', id);
    assertScope(user, Permission.REPORT_SCHEDULE, s.companyId, s.facilityId);
    if (s.ownerId !== user.id) throw Forbidden('Only the owner can run a schedule');
    const runs = [];
    for (const format of s.formats) runs.push(await this.run(user, { companyId: s.companyId, sections: s.sections, format, facilityId: s.facilityId ?? undefined, name: s.name }));
    return runs;
  }

  /** The owner as they are now (roles from the database, not a token); inactive owners do not run. */
  private async ownerAsUser(ownerId: string): Promise<AuthUser | null> {
    const u = await this.prisma.user.findUnique({ where: { id: ownerId }, include: { roles: true } });
    if (!u || !u.active) return null;
    const roles = u.roles.map((r) => ({ role: r.role, companyId: r.companyId, facilityId: r.facilityId }));
    return { id: u.id, email: u.email, roles, permissions: permissionsFor(roles.map((r) => r.role)) };
  }

  /** Worker sweep: claim due schedules, move them to their next time, then build each format once per slot. */
  async runDueSchedules(now = new Date(), limit = 5) {
    const claimed = await this.prisma.$transaction(async (tx) => {
      const due = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM report_schedules WHERE active AND next_run_at <= ${now} ORDER BY next_run_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`;
      const out = [];
      for (const { id } of due) {
        const s = await tx.reportSchedule.findUniqueOrThrow({ where: { id } });
        const slot = localDate(s.nextRunAt, s.timezone);
        await tx.reportSchedule.update({ where: { id }, data: { lastRunAt: now, nextRunAt: nextRunAt({ ...s, frequency: s.frequency as ReportFrequencyCode }, now) } });
        out.push({ s, slot });
      }
      return out;
    });
    const results: { scheduleId: string; runs: number; error?: string }[] = [];
    for (const { s, slot } of claimed) {
      const owner = await this.ownerAsUser(s.ownerId);
      if (!owner || !owner.permissions.has(Permission.REPORT_SCHEDULE)) {
        await this.prisma.reportSchedule.update({ where: { id: s.id }, data: { active: false } });
        await this.prisma.$transaction((tx) => this.audit.record(tx, { actorId: SYSTEM_ACTOR_ID, action: 'REPORT_SCHEDULE_SUSPENDED', entityType: 'report_schedule', entityId: s.id, companyId: s.companyId, data: { reason: 'The owner is inactive or can no longer schedule reports' } }));
        results.push({ scheduleId: s.id, runs: 0, error: 'owner cannot run it; suspended' });
        continue;
      }
      let n = 0;
      for (const format of s.formats) {
        try {
          const r = await this.run(owner, { companyId: s.companyId, sections: s.sections, format, facilityId: s.facilityId ?? undefined, asOf: slot, name: s.name }, s.id);
          if (r) n++;
        } catch (e) {
          results.push({ scheduleId: s.id, runs: n, error: (e as Error).message });
        }
      }
      results.push({ scheduleId: s.id, runs: n });
    }
    return results;
  }
}
