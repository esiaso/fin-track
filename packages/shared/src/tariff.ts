import { z } from 'zod';
import { d, Decimal } from './money';

/**
 * Tariff governance (Increment 25). CliniTrack owns the price list and FinTrack keeps a copy (Isaya, 28 Dec 2026).
 * FinTrack changes a price through a change request approved by the Tariff Committee, which CliniTrack then applies
 * from its date; invoice lines from CliniTrack are checked against the price in force on their date.
 */

// ───────────── services (the chargemaster) ─────────────

export const SERVICE_CATEGORIES = ['CONSULTATION', 'PROCEDURE', 'LABORATORY', 'IMAGING', 'PHARMACY', 'BED', 'NURSING', 'PACKAGE', 'OTHER'] as const;
export type ServiceCategory = (typeof SERVICE_CATEGORIES)[number];
export const SERVICE_CATEGORY_LABEL: Record<ServiceCategory, string> = {
  CONSULTATION: 'Consultation', PROCEDURE: 'Procedure', LABORATORY: 'Laboratory', IMAGING: 'Imaging', PHARMACY: 'Pharmacy', BED: 'Bed and accommodation', NURSING: 'Nursing', PACKAGE: 'Package', OTHER: 'Other',
};

const code = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, 'codes are letters, digits, dot, dash or underscore (at most 40)');
const money = z.string().regex(/^\d{1,16}(\.\d{1,4})?$/, 'amount must be a decimal string with at most 4 decimals');
const qty = z.string().regex(/^\d{1,12}(\.\d{1,4})?$/, 'quantity must be a decimal string with at most 4 decimals');

/** CliniTrack -> FinTrack: a service was added to or changed in the chargemaster. FinTrack defines it; CliniTrack owns it. */
export const SERVICE_UPSERTED_EVENT = 'clinitrack.service.upserted';
export const ServiceUpsertedPayload = z.object({
  company_code: z.string().min(1),
  service_code: code,
  name: z.string().min(2).max(200),
  category: z.enum(SERVICE_CATEGORIES),
  department_code: z.string().max(40).optional(),
  active: z.boolean().default(true),
  /** For a package (category PACKAGE): the services it includes and how many of each. */
  components: z.array(z.object({ service_code: code, quantity: qty })).max(200).optional(),
});
export type ServiceUpsertedPayload = z.infer<typeof ServiceUpsertedPayload>;

/** CliniTrack -> FinTrack: services with all their prices, from CliniTrack's price list. A price not listed has ended. */
export const PRICES_UPDATED_EVENT = 'clinitrack.prices.updated';
export const PricesUpdatedPayload = z.object({
  company_code: z.string().min(1),
  /** When CliniTrack read the prices: an older message never overwrites a newer one. */
  as_of: z.string().datetime({ offset: true }),
  currency: z.string().length(3),
  items: z.array(z.object({
    service_code: code,
    name: z.string().min(1).max(200),
    category: z.enum(SERVICE_CATEGORIES),
    department_code: z.string().max(40).optional(),
    active: z.boolean(),
    prices: z.array(z.object({
      payer_code: z.string().min(1).nullable(),
      scheme_code: z.string().min(1).nullable(),
      effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      /** Null: no price for this payer from this date. */
      unit_price: money.nullable(),
    })).max(2000),
  })).max(500),
});
export type PricesUpdatedPayload = z.infer<typeof PricesUpdatedPayload>;

/** FinTrack -> CliniTrack: approved prices from one change request, to apply from their effective date. */
export const TARIFF_PUBLISHED_EVENT = 'fintrack.tariff.published';
export interface TariffPublishedPayload {
  company_code: string;
  change_request: string;
  effective_from: string;
  approved_at: string;
  prices: { service_code: string; payer_code: string | null; scheme_code: string | null; currency: string; unit_price: string }[];
}

// ───────────── prices ─────────────

export interface PriceRow { id?: string; payerId: string | null; schemeCode: string | null; effectiveFrom: string; unitPrice: string; /** No price from this date. */ ended?: boolean }

/** The price key: a payer and scheme, a payer only, or the cash price (no payer). */
export const priceKey = (payerId: string | null, schemeCode: string | null) => `${payerId ?? 'CASH'}|${schemeCode ?? ''}`;

/**
 * The approved price for one service on a date (question 6): the payer and scheme price if there is one, else the
 * payer's price, else the cash price. Within a key the latest version whose date has come applies (of two with the same
 * date, the one listed first); a version that ends the price leaves the next key to apply.
 */
export function resolvePrice<T extends PriceRow>(rows: T[], q: { payerId: string | null; schemeCode: string | null; date: string }): (T & { basis: 'SCHEME' | 'PAYER' | 'CASH' }) | null {
  const inForce = (payerId: string | null, schemeCode: string | null) => {
    const r = rows.filter((r) => r.payerId === payerId && (r.schemeCode ?? null) === schemeCode && r.effectiveFrom <= q.date)
      .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : a.effectiveFrom > b.effectiveFrom ? -1 : 0))[0];
    return r?.ended ? undefined : r;
  };
  if (q.payerId && q.schemeCode) {
    const r = inForce(q.payerId, q.schemeCode);
    if (r) return { ...r, basis: 'SCHEME' };
  }
  if (q.payerId) {
    const r = inForce(q.payerId, null);
    if (r) return { ...r, basis: 'PAYER' };
  }
  const r = inForce(null, null);
  return r ? { ...r, basis: 'CASH' } : null;
}

// ───────────── costs and margin ─────────────

export const COST_KINDS = ['ITEM', 'STAFF', 'OTHER'] as const;
export type CostKind = (typeof COST_KINDS)[number];
/** ITEM: quantity × item unit cost; STAFF: minutes × hourly rate ÷ 60; OTHER: quantity × unit cost. */
export interface CostLine { kind: CostKind; quantity: string; unitCost: string }

export function costOf(l: CostLine): Decimal {
  const q = d(l.quantity);
  return l.kind === 'STAFF' ? q.times(l.unitCost).div(60) : q.times(l.unitCost);
}

/** Direct cost, margin and margin % of a proposed fee. Margin % is of the fee; null when the fee is zero. */
export function marginOf(fee: string, lines: CostLine[]) {
  const cost = lines.reduce((a, l) => a.plus(costOf(l)), d(0));
  const margin = d(fee).minus(cost);
  return { directCost: cost.toFixed(2), margin: margin.toFixed(2), marginPct: d(fee).isZero() ? null : margin.div(fee).times(100).toFixed(2) };
}

// ───────────── reviews ─────────────

export const REVIEW_FREQUENCIES = ['QUARTERLY', 'HALF_YEARLY', 'ANNUAL'] as const;
export type ReviewFrequency = (typeof REVIEW_FREQUENCIES)[number];
export const REVIEW_FREQUENCY_LABEL: Record<ReviewFrequency, string> = { QUARTERLY: 'Every quarter', HALF_YEARLY: 'Every six months', ANNUAL: 'Every year' };
const MONTHS: Record<ReviewFrequency, number> = { QUARTERLY: 3, HALF_YEARLY: 6, ANNUAL: 12 };

/** Adds months to an ISO date, keeping the day where the month has it (else its last day). */
export function addMonthsIso(iso: string, months: number): string {
  const [y, m, day] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), Math.min(day, last))).toISOString().slice(0, 10);
}

/** The review due dates from `first` up to and including `to`, one per frequency step. */
export function reviewDates(frequency: ReviewFrequency, first: string, to: string): string[] {
  const out: string[] = [];
  for (let i = 0, x = first; x <= to && i < 400; i++, x = addMonthsIso(first, MONTHS[frequency] * i)) out.push(x);
  return out;
}

export type ReviewState = 'UPCOMING' | 'DUE' | 'OVERDUE' | 'DONE_ON_TIME' | 'DONE_LATE';
/** DUE from 30 days before the due date; OVERDUE after it. */
export function reviewState(r: { dueDate: string; completedOn: string | null }, today: string): ReviewState {
  if (r.completedOn) return r.completedOn <= r.dueDate ? 'DONE_ON_TIME' : 'DONE_LATE';
  if (today > r.dueDate) return 'OVERDUE';
  const soon = new Date(`${r.dueDate}T00:00:00Z`);
  soon.setUTCDate(soon.getUTCDate() - 30);
  return today >= soon.toISOString().slice(0, 10) ? 'DUE' : 'UPCOMING';
}

// ───────────── billed price check ─────────────

export type PriceCheck = 'MATCH' | 'ABOVE_TARIFF' | 'BELOW_TARIFF' | 'NO_TARIFF' | 'UNKNOWN_SERVICE' | 'NOT_CHECKABLE';
export const PRICE_CHECK_LABEL: Record<PriceCheck, string> = {
  MATCH: 'Matches the tariff', ABOVE_TARIFF: 'Billed above the tariff', BELOW_TARIFF: 'Billed below the tariff', NO_TARIFF: 'No approved price on that date',
  UNKNOWN_SERVICE: 'Service not in the chargemaster', NOT_CHECKABLE: 'Line has no service code, quantity or unit price',
};

/**
 * Compares a billed unit price with the approved one. A difference within the tolerance (rules table,
 * TARIFF_PRICE_TOLERANCE, an amount per unit) counts as a match. The line amount is not compared: discounts and
 * patient shares are billing matters, not tariff ones.
 */
export function checkPrice(billed: { unitPrice: string | null; quantity: string | null; amount: string }, approved: string | null, tolerance = '0'): { result: PriceCheck; difference: string | null } {
  if (billed.unitPrice == null || billed.quantity == null) return { result: 'NOT_CHECKABLE', difference: null };
  if (approved == null) return { result: 'NO_TARIFF', difference: null };
  const diff = d(billed.unitPrice).minus(approved);
  if (diff.abs().lte(tolerance)) return { result: 'MATCH', difference: diff.toFixed(2) };
  return { result: diff.gt(0) ? 'ABOVE_TARIFF' : 'BELOW_TARIFF', difference: diff.toFixed(2) };
}

/** Today's date in Kenya. A hospital day starts there, three hours before the UTC date changes. */
export const kenyaToday = (now = Date.now()) => new Date(now + 3 * 3_600_000).toISOString().slice(0, 10);

/** When an approved change starts: its requested date, or the approval date if that has already passed (A-TAR-03). */
export function effectiveOnApproval(requested: string, approvedOn: string): string {
  return requested >= approvedOn ? requested : approvedOn;
}

// ───────────── KPIs 6.1 and 6.2 ─────────────

/** 6.1: share of active services with an approved price in force (any payer, or cash). */
export function coverage(services: { active: boolean; priced: boolean }[]) {
  const act = services.filter((s) => s.active);
  return { total: act.length, priced: act.filter((s) => s.priced).length, pct: act.length ? d(act.filter((s) => s.priced).length).div(act.length).times(100).toFixed(2) : null };
}

export const TARIFF_EXCEPTION_STATUSES = ['OPEN', 'CORRECTED', 'ACCEPTED'] as const;
export type TariffExceptionStatus = (typeof TARIFF_EXCEPTION_STATUSES)[number];
