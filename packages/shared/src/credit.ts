import { z } from 'zod';
import { d, Decimal } from './money';

/**
 * Credit control (Increment 22): payer credit status, the dunning ladder, letter templates and payment plans.
 * Pure rules shared by the API, the web app and the tests.
 */

export const CREDIT_STATUSES = ['ACTIVE', 'WATCH', 'SUSPENDED'] as const;
export type CreditStatus = (typeof CREDIT_STATUSES)[number];

/** Company-wide credit thresholds. Changed only by holders of credit:admin, and audited. */
export interface CreditSettings {
  /** Exposure at or above this percentage of the limit puts the account on watch. */
  watchUtilisationPct: string;
  /** Oldest overdue item at or beyond this many days past due puts the account on watch. */
  watchOverdueDays: number;
  /** Oldest overdue item at or beyond this many days past due suspends the account. */
  suspendOverdueDays: number;
  /** Write-offs above this amount (base currency) need a second approver (C6). */
  writeOffSecondApprovalAbove: string;
}

export const DEFAULT_CREDIT_SETTINGS: CreditSettings = { watchUtilisationPct: '90', watchOverdueDays: 60, suspendOverdueDays: 90, writeOffSecondApprovalAbove: '500000' };

/**
 * ACTIVE, WATCH or SUSPENDED with the reason. Exposure over the approved limit, or an item past the suspension days,
 * suspends; near the limit or past the watch days puts the account on watch. Without a limit only ageing counts.
 */
export function creditStatus(x: { exposure: Decimal; limit: Decimal | null; maxOverdueDays: number; settings: CreditSettings }): { status: CreditStatus; reason: string } {
  const { exposure, limit, maxOverdueDays: days, settings: s } = x;
  if (limit && exposure.gt(limit)) return { status: 'SUSPENDED', reason: `Exposure ${exposure.toFixed(2)} is over the credit limit ${limit.toFixed(2)}` };
  if (days >= s.suspendOverdueDays) return { status: 'SUSPENDED', reason: `An item is ${days} days past due (suspend at ${s.suspendOverdueDays})` };
  if (limit && limit.gt(0) && exposure.gte(limit.times(d(s.watchUtilisationPct)).div(100))) {
    return { status: 'WATCH', reason: `Exposure is ${exposure.div(limit).times(100).toFixed(1)}% of the credit limit (watch at ${s.watchUtilisationPct}%)` };
  }
  if (days >= s.watchOverdueDays) return { status: 'WATCH', reason: `An item is ${days} days past due (watch at ${s.watchOverdueDays})` };
  return { status: 'ACTIVE', reason: days > 0 ? `Oldest item ${days} days past due` : 'Nothing past due' };
}

// ───────────── dunning ladder ─────────────

export interface DunningRule { step: number; code: string; name: string; daysOverdue: number; templateCode: string; active: boolean }

/** The framework ladder: statement at 30 days past due, letters at 45 and 60, legal referral at 90. */
export const DEFAULT_DUNNING_RULES: DunningRule[] = [
  { step: 1, code: 'STATEMENT', name: 'Statement of account', daysOverdue: 30, templateCode: 'STATEMENT', active: true },
  { step: 2, code: 'LETTER_1', name: 'First reminder', daysOverdue: 45, templateCode: 'DUNNING_1', active: true },
  { step: 3, code: 'LETTER_2', name: 'Second reminder', daysOverdue: 60, templateCode: 'DUNNING_2', active: true },
  { step: 4, code: 'LEGAL', name: 'Legal referral notice', daysOverdue: 90, templateCode: 'LEGAL_REFERRAL', active: true },
];

/**
 * The step an item is due for: the highest active step its days past due have reached, unless that step (or a later
 * one) was already sent for it. An item that jumps straight to 61 days gets the second reminder only, once.
 */
export function dunningStepFor(daysOverdue: number, rules: DunningRule[], highestSentStep: number): DunningRule | null {
  const reached = rules.filter((r) => r.active && daysOverdue >= r.daysOverdue).sort((a, b) => b.step - a.step)[0];
  if (!reached || reached.step <= highestSentStep) return null;
  return reached;
}

// ───────────── letter templates ─────────────

/** Placeholders a letter may use. Anything else in {{ }} is refused when the wording is saved. */
export const LETTER_PLACEHOLDERS: Record<string, string> = {
  'company.name': 'Hospital group name',
  'payer.name': 'Payer name',
  'payer.code': 'Payer code',
  'contact.name': 'Payer contact name (or "Accounts Payable")',
  'letter.number': 'Letter number',
  'letter.date': 'Date of the letter',
  'total.overdue': 'Total overdue on the items in the letter',
  'currency': 'Currency of the amounts',
  'oldest.days': 'Days past due of the oldest item',
  'items': 'Table of the items: invoice, date, due date, days past due, amount',
  'credit.limit': 'Approved credit limit (or "not set")',
  'credit.status': 'Account status: active, on watch or suspended',
};

const PLACEHOLDER = /\{\{\s*([a-z.]+)\s*\}\}/g;

export function unknownPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]).filter((k) => !(k in LETTER_PLACEHOLDERS)))];
}

export function renderLetter(text: string, vars: Record<string, string>): string {
  return text.replace(PLACEHOLDER, (_, k: string) => vars[k] ?? '');
}

/**
 * Starting wording. There is no approved legal wording yet: holders of credit:admin replace these, and every change
 * is kept as a new version with who changed it and why.
 */
export const DEFAULT_LETTER_TEMPLATES: { code: string; name: string; subject: string; body: string }[] = [
  {
    code: 'STATEMENT', name: 'Statement of account',
    subject: 'Statement of account {{letter.number}} from {{company.name}}',
    body: 'Dear {{contact.name}},\n\nPlease find below the items on your account with {{company.name}} that are past their due date, as at {{letter.date}}.\n\n{{items}}\n\nTotal overdue: {{currency}} {{total.overdue}}\n\nIf you have already paid, please send us the remittance advice so we can match your payment. If any item is in dispute, please tell us which and why.\n\nYours faithfully,\nCredit Control, {{company.name}}',
  },
  {
    code: 'DUNNING_1', name: 'First reminder',
    subject: 'Reminder: {{currency}} {{total.overdue}} overdue ({{letter.number}})',
    body: 'Dear {{contact.name}},\n\nOur records show the following items are now overdue, the oldest by {{oldest.days}} days.\n\n{{items}}\n\nTotal overdue: {{currency}} {{total.overdue}}\n\nPlease arrange payment, or contact us to agree a payment plan.\n\nYours faithfully,\nCredit Control, {{company.name}}',
  },
  {
    code: 'DUNNING_2', name: 'Second reminder',
    subject: 'Second reminder: {{currency}} {{total.overdue}} overdue ({{letter.number}})',
    body: 'Dear {{contact.name}},\n\nDespite our earlier reminder, the following items remain unpaid, the oldest by {{oldest.days}} days.\n\n{{items}}\n\nTotal overdue: {{currency}} {{total.overdue}}\n\nYour account status is {{credit.status}}. Please pay or contact us within 14 days.\n\nYours faithfully,\nCredit Control, {{company.name}}',
  },
  {
    code: 'LEGAL_REFERRAL', name: 'Legal referral notice',
    subject: 'Notice before referral: {{currency}} {{total.overdue}} overdue ({{letter.number}})',
    body: 'Dear {{contact.name}},\n\nThe following items are {{oldest.days}} or more days past due and remain unpaid after our reminders.\n\n{{items}}\n\nTotal overdue: {{currency}} {{total.overdue}}\n\nUnless we receive payment or an agreed payment plan, this account will be referred for further action.\n\nYours faithfully,\nCredit Control, {{company.name}}',
  },
];

// ───────────── payment plans ─────────────

export type PlanState = 'ACTIVE' | 'COMPLETED' | 'BROKEN';

/**
 * A plan is COMPLETED once collections since approval reach its total, and BROKEN when an instalment date passes with
 * collections short of everything due by then; otherwise ACTIVE.
 */
export function paymentPlanState(instalments: { dueDate: string; amount: Decimal }[], collected: Decimal, asOf: string): { state: PlanState; dueSoFar: Decimal; shortBy: Decimal } {
  const total = instalments.reduce((a, i) => a.plus(i.amount), d(0));
  const dueSoFar = instalments.filter((i) => i.dueDate < asOf).reduce((a, i) => a.plus(i.amount), d(0));
  if (collected.gte(total)) return { state: 'COMPLETED', dueSoFar, shortBy: d(0) };
  if (collected.lt(dueSoFar)) return { state: 'BROKEN', dueSoFar, shortBy: dueSoFar.minus(collected) };
  return { state: 'ACTIVE', dueSoFar, shortBy: d(0) };
}

// ───────────── outbound event: credit status (C7) ─────────────

/**
 * Published by FinTrack whenever a payer's credit status changes. CliniTrack decides what to do with it (for example
 * ask for a deposit or block new credit admissions for that payer); FinTrack never blocks anything itself.
 */
export const CreditStatusChangedEvent = z.object({
  company_code: z.string(),
  payer_code: z.string(),
  payer_name: z.string(),
  status: z.enum(CREDIT_STATUSES),
  previous_status: z.enum(CREDIT_STATUSES),
  reason: z.string(),
  exposure: z.string(),
  credit_limit: z.string().nullable(),
  currency: z.string().length(3),
  oldest_days_past_due: z.number().int(),
  effective_at: z.string(),
});
export type CreditStatusChangedEvent = z.infer<typeof CreditStatusChangedEvent>;
export const CREDIT_STATUS_EVENT = 'fintrack.credit_status.changed';
