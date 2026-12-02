import { z } from 'zod';
import { d, Decimal } from './money';

/**
 * Data feeds from the other suite apps (Increment 26). FinTrack defines these contracts (decision 5); CliniTrack and
 * SupplyTrack own building them. They feed the unbilled services and revenue leakage report, the claims time bar and
 * framework KPIs 1.1, 1.3, 2.1, 6.3 and 8.3. New fields on existing events are in events.ts.
 */

const count = z.number().int().min(0).max(10_000_000);
const money = z.string().regex(/^\d{1,16}(\.\d{1,4})?$/, 'amount must be a non-negative decimal string with <=4dp');

// ───────────── claims: rejection reasons ─────────────

/** The payer's reason for rejecting a claim line, as a category CliniTrack maps its payer codes onto. */
export const REJECTION_CATEGORIES = ['PRICE_MISMATCH', 'ELIGIBILITY', 'PRE_AUTHORISATION', 'DOCUMENTATION', 'CODING', 'DUPLICATE', 'TIME_BAR', 'BENEFIT_LIMIT', 'OTHER'] as const;
export type RejectionCategory = (typeof REJECTION_CATEGORIES)[number];
export const REJECTION_CATEGORY_LABEL: Record<RejectionCategory, string> = {
  PRICE_MISMATCH: 'Price mismatch', ELIGIBILITY: 'Member not eligible', PRE_AUTHORISATION: 'No pre-authorisation', DOCUMENTATION: 'Missing documents', CODING: 'Coding error',
  DUPLICATE: 'Duplicate claim', TIME_BAR: 'Submitted too late', BENEFIT_LIMIT: 'Benefit limit reached', OTHER: 'Other',
};

// ───────────── CliniTrack: daily rendered versus billed ─────────────

/**
 * clinitrack.billing.daily_summary: for one facility and business day, what each department rendered (clinically
 * signed off) and what it billed, with the services still unbilled at the end of the day. One event per facility per
 * day (source_entity_id = facility and date); a higher source_version replaces the day. An unbilled item that is
 * missing from a later day's list has been billed (or cancelled) and is cleared.
 */
export const BILLING_SUMMARY_EVENT = 'clinitrack.billing.daily_summary';
export const BillingDailySummaryPayload = z.object({
  company_code: z.string().min(1),
  business_date: z.string().date(),
  currency: z.string().length(3),
  departments: z
    .array(
      z.object({
        department_code: z.string().min(1).max(40),
        rendered_count: count,
        billed_count: count,
        rendered_value: money,
        billed_value: money,
      }),
    )
    .min(1)
    .max(500),
  /** Every service rendered and not yet billed at the end of the day, however old. */
  unbilled: z
    .array(
      z.object({
        /** CliniTrack's id of the service order line; stable from day to day. */
        item_ref: z.string().min(1).max(120),
        department_code: z.string().min(1).max(40),
        encounter_ref: z.string().max(80).optional(),
        service_code: z.string().max(40).optional(),
        description: z.string().min(1).max(200),
        rendered_at: z.string().datetime({ offset: true }),
        value: money,
      }),
    )
    .max(20_000)
    .default([]),
});
export type BillingDailySummaryPayload = z.infer<typeof BillingDailySummaryPayload>;

/** Why a service was rendered and not billed, recorded on items past the note age. */
export const UNBILLED_ROOT_CAUSES = ['CHARGE_NOT_CAPTURED', 'DOCUMENTATION_PENDING', 'PRE_AUTH_PENDING', 'PATIENT_LEFT', 'WAIVER', 'SYSTEM_ERROR', 'OTHER'] as const;
export type UnbilledRootCause = (typeof UNBILLED_ROOT_CAUSES)[number];
export const UNBILLED_ROOT_CAUSE_LABEL: Record<UnbilledRootCause, string> = {
  CHARGE_NOT_CAPTURED: 'Charge not captured', DOCUMENTATION_PENDING: 'Clinical notes pending', PRE_AUTH_PENDING: 'Waiting for pre-authorisation', PATIENT_LEFT: 'Patient left before billing',
  WAIVER: 'Waiver or exemption', SYSTEM_ERROR: 'System or interface error', OTHER: 'Other',
};

/** Whole days since the service was rendered (East Africa Time calendar days), as of `today`. */
export function unbilledAgeDays(renderedAt: string | Date, today: string): number {
  const t = typeof renderedAt === 'string' ? Date.parse(renderedAt) : renderedAt.getTime();
  const local = new Date(t + 3 * 3_600_000).toISOString().slice(0, 10);
  return Math.max(0, Math.round((Date.parse(today) - Date.parse(local)) / 86_400_000));
}

/** Billed over rendered, as a percentage to 2dp, or null when nothing was rendered. */
export function completenessPct(billed: number, rendered: number): string | null {
  if (rendered <= 0) return null;
  return d(billed).div(rendered).times(100).toDecimalPlaces(2).toFixed(2);
}

// ───────────── claims time bar ─────────────

export type TimeBarState = 'OK' | 'NEAR' | 'PAST';

/** The last day a claim can reach the payer (invoice date + window), days left, and whether to warn. */
export function timeBar(invoiceDate: string, windowDays: number, warnDays: number, today: string): { deadline: string; daysLeft: number; state: TimeBarState } {
  const deadline = new Date(Date.parse(invoiceDate) + windowDays * 86_400_000).toISOString().slice(0, 10);
  const daysLeft = Math.round((Date.parse(deadline) - Date.parse(today)) / 86_400_000);
  return { deadline, daysLeft, state: daysLeft < 0 ? 'PAST' : daysLeft <= warnDays ? 'NEAR' : 'OK' };
}

// ───────────── elapsed hours (KPIs 1.3 and 2.1) ─────────────

/** Hours from one time to a later one, to 2dp; null when either is missing or the order is wrong. */
export function hoursBetween(from: Date | string | null | undefined, to: Date | string | null | undefined): Decimal | null {
  if (!from || !to) return null;
  const ms = new Date(to).getTime() - new Date(from).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  return d(ms).div(3_600_000).toDecimalPlaces(2);
}

// ───────────── SupplyTrack: stock-outs ─────────────

/**
 * supplytrack.stock_out.monthly: for one facility and month, how many essential medical items were requested from the
 * stores and how many of those requests met a stock-out. One event per facility per month; a higher source_version
 * replaces the month.
 */
export const STOCK_OUT_EVENT = 'supplytrack.stock_out.monthly';
export const StockOutMonthlyPayload = z
  .object({
    company_code: z.string().min(1),
    period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    /** Requests for essential items (lines on issue requests from wards and departments). */
    requested_items: count,
    /** Requests for essential items that could not be met from stock. */
    stock_out_incidents: count,
    /** The items behind the incidents, for the drill-down. */
    items: z
      .array(z.object({ item_code: z.string().min(1).max(60), item_name: z.string().min(1).max(200), incidents: count, days_out: z.number().int().min(0).max(31).optional() }))
      .max(5_000)
      .default([]),
  })
  .refine((p) => p.stock_out_incidents <= p.requested_items, { message: 'stock_out_incidents cannot exceed requested_items', path: ['stock_out_incidents'] });
export type StockOutMonthlyPayload = z.infer<typeof StockOutMonthlyPayload>;
