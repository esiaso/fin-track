/**
 * Management pack sections and schedule timing. A pack is built with the access of the person who runs it
 * (or owns the schedule), so it can never show more than that person could see on screen.
 */
import { Permission } from './permissions';

export const REPORT_SECTIONS = [
  { code: 'TRIAL_BALANCE', title: 'Trial balance', permission: Permission.REPORT_READ },
  { code: 'INCOME_STATEMENT', title: 'Income statement', permission: Permission.REPORT_READ },
  { code: 'BALANCE_SHEET', title: 'Balance sheet', permission: Permission.REPORT_READ },
  { code: 'CASH_FLOW', title: 'Cash flow statement', permission: Permission.REPORT_READ },
  { code: 'RECON_REGISTER', title: 'Balance sheet reconciliations', permission: Permission.LEDGER_READ },
  { code: 'COMPLIANCE_CALENDAR', title: 'Compliance calendar', permission: Permission.COMPLIANCE_READ },
  { code: 'AR_AGEING', title: 'Receivables ageing', permission: Permission.AR_READ },
  { code: 'CLAIM_TO_CASH', title: 'Claim-to-cash funnel', permission: Permission.AR_READ },
  { code: 'AP_AGEING', title: 'Payables ageing', permission: Permission.AP_READ },
  { code: 'CASH_POSITION', title: 'Cash position', permission: Permission.CASH_READ },
  { code: 'CASH_FORECAST', title: 'Cash forecast (13 weeks)', permission: Permission.CASH_READ },
  { code: 'LIQUIDITY', title: 'Liquidity and runway', permission: Permission.CASH_READ },
  { code: 'FORECAST_ACCURACY', title: 'Cash forecast accuracy', permission: Permission.CASH_READ },
  { code: 'PAYMENT_PRIORITY', title: 'Payment priority list (this week)', permission: Permission.CASH_READ },
  { code: 'PAYABLES_MEETING', title: 'Payables meeting pack', permission: Permission.AP_READ },
  { code: 'RECON_EXCEPTIONS', title: 'Reconciliation exceptions', permission: Permission.CASH_READ },
  { code: 'BUDGET_VS_ACTUAL', title: 'Budget vs commitment vs actual', permission: Permission.BUDGET_READ },
  { code: 'PAYROLL_LIABILITIES', title: 'Payroll liability schedule', permission: Permission.PAYROLL_READ },
  { code: 'STATUTORY_AGEING', title: 'Statutory remittance ageing', permission: Permission.PAYROLL_READ },
  { code: 'DOCTOR_FUND', title: 'Doctor fund', permission: Permission.DOCTORS_READ },
  { code: 'KPI_SCORECARDS', title: 'Collection and claims scorecards', permission: Permission.KPI_READ },
  { code: 'FOP_KPIS', title: 'Finance operations KPIs', permission: Permission.FOP_READ },
  { code: 'CREDIT_REVIEW', title: 'Credit review and suspension list', permission: Permission.AR_READ },
  { code: 'ASSET_REGISTER', title: 'Fixed asset register', permission: Permission.ASSET_READ },
  { code: 'TARIFF_EXCEPTIONS', title: 'Billed prices that differ from the tariff', permission: Permission.TARIFF_READ },
  { code: 'TARIFF_REVIEWS', title: 'Tariff reviews and pending price changes', permission: Permission.TARIFF_READ },
] as const;
export type ReportSectionCode = (typeof REPORT_SECTIONS)[number]['code'];
export const REPORT_SECTION_CODES = REPORT_SECTIONS.map((s) => s.code) as ReportSectionCode[];
export const REPORT_FORMATS = ['PDF', 'XLSX'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];
export type ReportFrequencyCode = 'DAILY' | 'WEEKLY' | 'MONTHLY';

export interface ScheduleTiming {
  frequency: ReportFrequencyCode;
  timeOfDay: string; // HH:mm, local
  timezone: string; // IANA
  dayOfWeek?: number | null; // 1 = Monday … 7 = Sunday
  dayOfMonth?: number | null; // 1–28
}

/** Offset (ms) of `tz` from UTC at the instant `t`. */
function tzOffset(t: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t));
  const g = (k: string) => Number(parts.find((p) => p.type === k)!.value);
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - Math.floor(t / 1000) * 1000;
}

/** The local calendar date (YYYY-MM-DD) in `tz` at instant `t`. */
export function localDate(t: Date, tz: string): string {
  const off = tzOffset(t.getTime(), tz);
  return new Date(t.getTime() + off).toISOString().slice(0, 10);
}

/** UTC instant of local date + time in `tz`. */
export function zonedInstant(date: string, time: string, tz: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const first = guess - tzOffset(guess, tz);
  return new Date(guess - tzOffset(first, tz));
}

/** Next time the schedule fires strictly after `after`. */
export function nextRunAt(s: ScheduleTiming, after: Date): Date {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.timeOfDay)) throw new Error('timeOfDay must be HH:mm');
  const start = localDate(after, s.timezone);
  for (let i = 0; i < 400; i++) {
    const day = new Date(Date.parse(start + 'T00:00:00Z') + i * 86_400_000);
    const iso = day.toISOString().slice(0, 10);
    const dow = ((day.getUTCDay() + 6) % 7) + 1;
    if (s.frequency === 'WEEKLY' && dow !== s.dayOfWeek) continue;
    if (s.frequency === 'MONTHLY' && day.getUTCDate() !== s.dayOfMonth) continue;
    const at = zonedInstant(iso, s.timeOfDay, s.timezone);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error('No run time found within 400 days');
}

/** Supported zones are any IANA name the runtime knows. */
export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
