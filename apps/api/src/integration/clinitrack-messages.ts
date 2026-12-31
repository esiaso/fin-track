import { ClaimAdjudicatedPayload, ClaimStatusChangedPayload, ClaimSubmittedPayload, CliniTrackInvoiceFinalizedPayload, IntegrationEventEnvelope, PatientPaymentPayload, PRICES_UPDATED_EVENT, PricesUpdatedPayload, ServiceCategory } from '@fintrack/shared';
import { z } from 'zod';

/**
 * CliniTrack's SynergyOne message envelope (CliniTrack `docs/synergyone-integration.md`): what CliniTrack POSTs to
 * `<FINTRACK_URL>/messages`, one FHIR R4 resource per message.
 */
export interface CliniTrackMessage {
  messageId: string;
  type: string;
  version?: number;
  sentAt?: string;
  source?: string;
  correlation?: { orderId?: string | null; encounterId?: string | null; patientId?: string | null; facilityCode?: string | null };
  resource?: Record<string, unknown>;
}

type Extension = { url?: unknown; valueString?: unknown; valueInteger?: unknown };

/** CliniTrack payment methods to FinTrack's. */
const METHOD: Record<string, PatientPaymentPayload['method']> = { CASH: 'CASH', MPESA: 'MPESA', CARD: 'CARD', BANK: 'BANK_TRANSFER' };

export class UntranslatableMessage extends Error {}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');

function ext(resource: Record<string, unknown>, url: string): string | undefined {
  const list = Array.isArray(resource.extension) ? (resource.extension as Extension[]) : [];
  return text(list.find((e) => e?.url === url)?.valueString) || undefined;
}

type Facility = { externalId: string; companyCode: string };
type Translated = { type: string; entityType: string; entityId: string; version: number; occurredAt: string; payload: Record<string, unknown> };

/**
 * The FinTrack integration event for a CliniTrack message, or null for a message FinTrack does not take. Throws
 * UntranslatableMessage when the message is one FinTrack takes but cannot read.
 *
 * Taken: payments, invoices, claim submissions and outcomes, and the price list. Not taken: charges (revenue is booked from the
 * invoice), claim payments (FinTrack allocates remittances itself), CliniTrack's claim write-offs and write-off
 * requests (FinTrack approves write-offs), and the rejected claim's own RESUBMITTED step (its replacement is taken).
 */
export function fromCliniTrack(msg: CliniTrackMessage, facility: Facility): IntegrationEventEnvelope | null {
  const r = msg.resource ?? {};
  const t =
    msg.type === 'payment.received' ? payment(msg, r, facility)
    : msg.type === 'invoice.issued' ? invoice(msg, r, facility)
    : msg.type === 'claim.submitted' || msg.type === 'claim.outcome' ? claim(r, facility)
    : msg.type === 'prices.updated' ? prices(msg, r, facility)
    : null;
  if (!t) return null;
  const env = IntegrationEventEnvelope.safeParse({
    source_system: 'CLINITRACK',
    event_type: t.type,
    source_entity_type: t.entityType,
    source_entity_id: t.entityId,
    event_id: msg.messageId,
    source_version: t.version,
    occurred_at: t.occurredAt || text(msg.sentAt) || new Date().toISOString(),
    facility_id: facility.externalId,
    correlation_id: msg.messageId,
    payload: t.payload,
  });
  if (!env.success) throw new UntranslatableMessage(`Message ${msg.messageId}: ${issues(env.error)}`);
  return env.data;
}

const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');

function checked<T extends z.ZodTypeAny>(schema: T, what: string, payload: unknown): z.infer<T> {
  const r = schema.safeParse(payload);
  if (!r.success) throw new UntranslatableMessage(`${what}: ${issues(r.error)}`);
  return r.data;
}

/** The calendar day in Kenya (East Africa Time, UTC+3 all year) of an ISO instant. */
export function kenyaDate(iso: string): string {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t + 3 * 3600_000).toISOString().slice(0, 10) : '';
}

/** `payment.received` (a `PaymentNotice`) -> clinitrack.payment.received. The `reference` extension is the payment reference. */
function payment(msg: CliniTrackMessage, r: Record<string, unknown>, facility: Facility): Translated {
  if (r.resourceType !== 'PaymentNotice') throw new UntranslatableMessage(`payment.received must carry a PaymentNotice, not ${text(r.resourceType) || 'nothing'}`);
  const id = text(r.id);
  const receipt = text((r.identifier as Array<{ value?: unknown }> | undefined)?.[0]?.value);
  const amount = r.amount as { value?: unknown; currency?: unknown } | undefined;
  const method = METHOD[ext(r, 'method') ?? ''];
  if (!method) throw new UntranslatableMessage(`Unknown payment method ${ext(r, 'method') ?? '(none)'}`);
  if (typeof amount?.value !== 'number' || !Number.isFinite(amount.value)) throw new UntranslatableMessage('amount.value must be a number');
  const reference = ext(r, 'reference');

  const payload = {
    company_code: facility.companyCode,
    receipt_number: receipt,
    // CliniTrack's patient id is pseudonymous; the account number when a message has none.
    patient_ref: text(msg.correlation?.patientId) || text((r.payee as { display?: unknown } | undefined)?.display),
    method,
    amount: amount.value.toFixed(2),
    currency: text(amount.currency) || 'KES',
    received_date: text(r.paymentDate) || kenyaDate(text(r.created)),
    ...(ext(r, 'cashierShift') ? { cashier_session_id: ext(r, 'cashierShift') } : {}),
    ...(reference ? { payment_reference: reference.slice(0, 100) } : {}),
    // The visit whose bill was paid; none for a balance brought over from an old system.
    ...(text(msg.correlation?.encounterId) ? { encounter_ref: text(msg.correlation?.encounterId) } : {}),
  };
  return {
    type: 'clinitrack.payment.received',
    entityType: 'receipt',
    entityId: id || receipt,
    version: 1,
    occurredAt: text(r.created),
    payload: checked(PatientPaymentPayload, `PaymentNotice ${id || receipt}`, payload),
  };
}

/** CliniTrack payer types to FinTrack debtor types; no payer means the patient is billed. */
const DEBTOR: Record<string, CliniTrackInvoiceFinalizedPayload['debtor_type']> = {
  SHA: 'SHA', INSURER: 'PRIVATE_INSURER', CORPORATE: 'CORPORATE', GOVERNMENT: 'GOVERNMENT', NGO: 'DONOR', STAFF_SCHEME: 'STAFF',
};

/**
 * CliniTrack service types to FinTrack revenue mapping keys (REVENUE:<key>). The three FinTrack already maps by name
 * keep its names; the rest go as CliniTrack names them, and need a mapping in FinTrack before they can be booked.
 */
const REVENUE: Record<string, string> = { CONSULTATION: 'CONSULTATION', LAB_TEST: 'LAB', DRUG: 'PHARMACY' };
export const revenueKey = (serviceType?: string) => REVENUE[serviceType ?? ''] ?? (serviceType || 'OTHER');

type Money = { value?: unknown; currency?: unknown };
type BilledLine = { lineId: string; code: string; text: string; serviceType?: string; department?: string; quantity?: number; cents: number };

const cents = (m: Money | undefined, what: string) => {
  if (typeof m?.value !== 'number' || !Number.isFinite(m.value)) throw new UntranslatableMessage(`${what}: amount must be a number`);
  return Math.round(m.value * 100);
};
const kes = (c: number) => (c / 100).toFixed(2);

/**
 * FinTrack takes no negative invoice lines, and CliniTrack bills a dispensing adjustment (units not handed over) as a
 * negative line on the same invoice. Each is netted into a positive line of the same service type (else the largest),
 * largest first. Invoices and claims net the same lines the same way, so their line ids agree.
 */
export function netLines(lines: BilledLine[], what: string): BilledLine[] {
  const pos = lines.filter((l) => l.cents >= 0).map((l) => ({ ...l }));
  for (const neg of lines.filter((l) => l.cents < 0)) {
    let left = -neg.cents;
    const order = [...pos].sort((a, b) => Number(b.serviceType === neg.serviceType) - Number(a.serviceType === neg.serviceType) || b.cents - a.cents);
    for (const p of order) {
      const take = Math.min(left, p.cents);
      p.cents -= take;
      left -= take;
      if (!left) break;
    }
    if (left) throw new UntranslatableMessage(`${what}: credits exceed the charges billed`);
  }
  return pos;
}

/** Split `total` cents over lines in proportion to their amounts, to the cent (largest remainder). */
export function prorate(lines: { cents: number }[], total: number): number[] {
  const base = lines.reduce((a, l) => a + l.cents, 0);
  if (!base) return lines.map(() => 0);
  const exact = lines.map((l) => (l.cents * total) / base);
  const out = exact.map(Math.floor);
  let rest = total - out.reduce((a, x) => a + x, 0);
  const byFraction = exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0]);
  for (const [, i] of byFraction) {
    if (rest <= 0) break;
    out[i]++;
    rest--;
  }
  return out;
}

function exts(o: unknown): Extension[] {
  const list = (o as { extension?: unknown })?.extension;
  return Array.isArray(list) ? (list as Extension[]) : [];
}
const extOf = (o: unknown, url: string) => text(exts(o).find((e) => e?.url === url)?.valueString) || undefined;

/** `invoice.issued` (an `Invoice`) -> clinitrack.invoice.finalized: one debtor (the payer billed, or the patient). */
function invoice(msg: CliniTrackMessage, r: Record<string, unknown>, facility: Facility): Translated {
  if (r.resourceType !== 'Invoice') throw new UntranslatableMessage(`invoice.issued must carry an Invoice, not ${text(r.resourceType) || 'nothing'}`);
  const number = text((r.identifier as Array<{ value?: unknown }> | undefined)?.[0]?.value);
  const what = `Invoice ${number || text(r.id)}`;
  const recipient = r.recipient as { identifier?: { value?: unknown }; reference?: unknown } | undefined;
  const payerCode = text(recipient?.identifier?.value);
  const payerType = extOf(r, 'payerType');
  const debtor = payerCode ? DEBTOR[payerType ?? ''] : 'PATIENT';
  if (!debtor) throw new UntranslatableMessage(`${what}: unknown payer type ${payerType ?? '(none)'} for payer ${payerCode}`);
  const member = text((r.participant as Array<{ actor?: { identifier?: { value?: unknown } } }> | undefined)?.[0]?.actor?.identifier?.value);
  const patient = text(msg.correlation?.patientId) || text((r.subject as { reference?: unknown } | undefined)?.reference).replace(/^Patient\//, '');

  type Item = { chargeItemReference?: { reference?: unknown }; priceComponent?: Array<{ code?: { coding?: Array<{ code?: unknown }>; text?: unknown }; factor?: unknown; amount?: Money }> };
  const items = Array.isArray(r.lineItem) ? (r.lineItem as Item[]) : [];
  const lines = netLines(
    items.map((it, n) => {
      const pc = it.priceComponent?.[0];
      return {
        lineId: text(it.chargeItemReference?.reference).replace(/^ChargeItem\//, '') || `${number}-${n + 1}`,
        code: text(pc?.code?.coding?.[0]?.code),
        text: text(pc?.code?.text),
        serviceType: extOf(it, 'serviceType'),
        department: extOf(it, 'department'),
        quantity: typeof pc?.factor === 'number' ? pc.factor : undefined,
        cents: cents(pc?.amount, `${what} line ${n + 1}`),
      };
    }),
    what,
  );
  const issued = text(r.date);
  const payload = {
    company_code: facility.companyCode,
    invoice_number: number,
    currency: text((r.totalGross as Money | undefined)?.currency) || 'KES',
    invoice_date: extOf(r, 'issuedDate') || kenyaDate(issued),
    debtor_type: debtor,
    debtor_ref: member || patient,
    ...(payerCode ? { payer_code: payerCode } : {}),
    ...(patient ? { patient_ref: patient } : {}),
    ...(text(msg.correlation?.encounterId) ? { encounter_ref: text(msg.correlation?.encounterId) } : {}),
    ...(issued ? { finalized_at: issued } : {}),
    lines: lines.map((l) => ({
      line_id: l.lineId,
      service_line: (l.text || l.code || l.serviceType || 'Service').slice(0, 200),
      revenue_mapping_key: revenueKey(l.serviceType),
      ...(l.department ? { department_code: l.department } : {}),
      amount: kes(l.cents),
      ...(l.code ? { service_code: l.code.slice(0, 40) } : {}),
    })),
  };
  return { type: 'clinitrack.invoice.finalized', entityType: 'invoice', entityId: number, version: 1, occurredAt: issued, payload: checked(CliniTrackInvoiceFinalizedPayload, what, payload) };
}

/** Which status messages FinTrack takes, and their order within one submission of a claim. */
const STATUS_RANK: Record<string, number> = { ACKNOWLEDGED: 1, CANCELLED: 2 };

/**
 * `claim.submitted` / `claim.outcome` (a `Claim` / `ClaimResponse`). CliniTrack gives a resubmission a new claim
 * number; FinTrack keeps one claim and resubmits it, so every message is filed under the first claim's number
 * (`originalClaim`), versioned by `submission`.
 *  - SUBMITTED -> clinitrack.claim.submitted, the invoice lines at the amount claimed
 *  - ACKNOWLEDGED -> clinitrack.claim.status_changed ACKNOWLEDGED; CANCELLED -> CLOSED
 *  - APPROVED / PARTIALLY_APPROVED / REJECTED -> clinitrack.claim.adjudicated. CliniTrack records the benefit for the
 *    whole claim, so it is spread over the lines in proportion to what each claimed; the rest of each line is rejected.
 *  - RESUBMITTED (on the rejected claim), PAID and WRITTEN_OFF are not taken.
 */
function claim(r: Record<string, unknown>, facility: Facility): Translated | null {
  const status = extOf(r, 'claimStatus') ?? '';
  if (!['SUBMITTED', 'ACKNOWLEDGED', 'CANCELLED', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED'].includes(status)) return null;
  if (r.resourceType !== 'Claim' && r.resourceType !== 'ClaimResponse') throw new UntranslatableMessage(`A claim message must carry a Claim or ClaimResponse, not ${text(r.resourceType) || 'nothing'}`);
  const idents = Array.isArray(r.identifier) ? (r.identifier as Array<{ system?: unknown; value?: unknown }>) : [];
  const own = text(idents.find((i) => !i.system)?.value);
  const payerRef = text(idents.find((i) => i.system === 'payer')?.value) || undefined;
  const number = extOf(r, 'originalClaim') || own;
  const what = `Claim ${own}`;
  const submission = Number(exts(r).find((e) => e?.url === 'submission')?.valueInteger ?? 1) || 1;
  const created = text(r.created);
  const day = extOf(r, 'eventDate') || kenyaDate(created);
  const base = { entityType: 'claim', entityId: number, occurredAt: created };

  if (status === 'ACKNOWLEDGED' || status === 'CANCELLED') {
    const payload = { company_code: facility.companyCode, claim_number: number, status: status === 'ACKNOWLEDGED' ? 'ACKNOWLEDGED' : 'CLOSED', ...(extOf(r, 'note') ? { note: extOf(r, 'note')!.slice(0, 500) } : {}), ...(payerRef ? { payer_reference: payerRef.slice(0, 80) } : {}) };
    return { ...base, entityType: 'claim-status', type: 'clinitrack.claim.status_changed', version: submission * 10 + STATUS_RANK[status], payload: checked(ClaimStatusChangedPayload, what, payload) };
  }

  // The lines claimed: the invoice lines, netted as the invoice was, at the amount submitted.
  type Item = { net?: Money; extension?: unknown };
  const items = Array.isArray(r.item) ? (r.item as Item[]) : [];
  if (!items.length) throw new UntranslatableMessage(`${what}: no items (the invoice lines claimed)`);
  const billed = netLines(items.map((it, n) => ({ lineId: extOf(it, 'chargeItem') ?? `${n + 1}`, code: '', text: '', serviceType: extOf(it, 'serviceType'), cents: cents(it.net, `${what} item ${n + 1}`) })), what);
  const totals = Array.isArray(r.total) ? (r.total as Array<{ category?: { text?: unknown }; amount?: Money }>) : [];
  const total = (k: string) => totals.find((t) => text(t.category?.text) === k)?.amount;
  const claimedTotal = total('submitted') ? cents(total('submitted'), what) : billed.reduce((a, l) => a + l.cents, 0);
  const claimed = prorate(billed, claimedTotal);
  const lines = billed.map((l, i) => ({ ...l, cents: claimed[i] })).filter((l) => l.cents > 0);

  if (status === 'SUBMITTED') {
    const payload = {
      company_code: facility.companyCode,
      claim_number: number,
      payer_code: text((r.insurer as { identifier?: { value?: unknown } } | undefined)?.identifier?.value),
      invoice_number: extOf(r, 'invoice') ?? '',
      submitted_date: day,
      lines: lines.map((l) => ({ line_id: l.lineId, amount: kes(l.cents) })),
    };
    return { ...base, type: 'clinitrack.claim.submitted', version: submission, payload: checked(ClaimSubmittedPayload, what, payload) };
  }

  const benefit = status === 'REJECTED' ? 0 : status === 'APPROVED' ? claimedTotal : total('benefit') ? Math.min(cents(total('benefit'), what), claimedTotal) : 0;
  const approved = prorate(lines, benefit);
  const errorCode = text((r.error as Array<{ code?: { coding?: Array<{ code?: unknown }> } }> | undefined)?.[0]?.code?.coding?.[0]?.code);
  const payload = {
    company_code: facility.companyCode,
    claim_number: number,
    adjudicated_date: day,
    ...(payerRef ? { payer_reference: payerRef.slice(0, 80) } : {}),
    lines: lines.map((l, i) => ({
      line_id: l.lineId,
      approved_amount: kes(approved[i]),
      rejected_amount: kes(l.cents - approved[i]),
      ...(l.cents > approved[i] && errorCode ? { reason_code: errorCode.slice(0, 40) } : {}),
    })),
  };
  return { ...base, entityType: 'claim-adjudication', type: 'clinitrack.claim.adjudicated', version: submission, payload: checked(ClaimAdjudicatedPayload, what, payload) };
}

/** CliniTrack service types to FinTrack chargemaster categories. */
const CATEGORY: Record<string, ServiceCategory> = { CONSULTATION: 'CONSULTATION', LAB_TEST: 'LABORATORY', IMAGING: 'IMAGING', DRUG: 'PHARMACY', PROCEDURE: 'PROCEDURE', BED_DAY: 'BED' };

/**
 * `prices.updated` (a `Bundle` of `ChargeItemDefinition`s) -> clinitrack.prices.updated. An item whose code FinTrack
 * cannot hold is left out rather than holding up the facility's payments and invoices, which wait behind this message.
 */
function prices(msg: CliniTrackMessage, r: Record<string, unknown>, facility: Facility): Translated {
  if (r.resourceType !== 'Bundle') throw new UntranslatableMessage(`prices.updated must carry a Bundle, not ${text(r.resourceType) || 'nothing'}`);
  type Definition = { status?: unknown; title?: unknown; code?: { coding?: Array<{ code?: unknown }> }; propertyGroup?: Array<{ priceComponent?: Array<{ amount?: Money }> }> };
  const entries = Array.isArray(r.entry) ? (r.entry as Array<{ resource?: Definition }>) : [];
  const items = entries.flatMap(({ resource: d }) => {
    const code = text(d?.code?.coding?.[0]?.code);
    if (!d || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(code)) return [];
    const department = extOf(d, 'department');
    return [{
      service_code: code,
      name: (text(d.title) || code).slice(0, 200),
      category: CATEGORY[extOf(d, 'serviceType') ?? ''] ?? 'OTHER',
      ...(department ? { department_code: department.slice(0, 40) } : {}),
      active: d.status !== 'retired',
      prices: (d.propertyGroup ?? []).map((g) => ({
        payer_code: extOf(g, 'payer') ?? null,
        scheme_code: extOf(g, 'scheme') ?? null,
        effective_from: extOf(g, 'effectiveFrom') ?? '',
        unit_price: g.priceComponent?.length ? kes(cents(g.priceComponent[0].amount, `${code} price`)) : null,
      })),
    }];
  });
  const payload = { company_code: facility.companyCode, as_of: text(msg.sentAt), currency: 'KES', items };
  return { type: PRICES_UPDATED_EVENT, entityType: 'price-list', entityId: msg.messageId, version: 1, occurredAt: text(msg.sentAt), payload: checked(PricesUpdatedPayload, 'Price list', payload) };
}
