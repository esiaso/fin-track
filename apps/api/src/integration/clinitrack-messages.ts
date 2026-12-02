import { IntegrationEventEnvelope, PatientPaymentPayload } from '@fintrack/shared';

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

type Extension = { url?: unknown; valueString?: unknown };

/** CliniTrack payment methods to FinTrack's. */
const METHOD: Record<string, PatientPaymentPayload['method']> = { CASH: 'CASH', MPESA: 'MPESA', CARD: 'CARD', BANK: 'BANK_TRANSFER' };

export class UntranslatableMessage extends Error {}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');

function ext(resource: Record<string, unknown>, url: string): string | undefined {
  const list = Array.isArray(resource.extension) ? (resource.extension as Extension[]) : [];
  return text(list.find((e) => e?.url === url)?.valueString) || undefined;
}

/**
 * The FinTrack integration event for a CliniTrack message, or null for a message type FinTrack does not take from
 * CliniTrack's SynergyOne feed yet. Throws UntranslatableMessage when the message is one FinTrack takes but cannot read.
 *
 * `payment.received` (a `PaymentNotice`) becomes `clinitrack.payment.received`. The receipt number is CliniTrack's own
 * (`identifier[0]`); the `reference` extension (the M-PESA transaction code, card PDQ or bank slip) is the payment
 * reference, on which M-PESA paybill payments are matched.
 */
export function fromCliniTrack(msg: CliniTrackMessage, facility: { externalId: string; companyCode: string }): IntegrationEventEnvelope | null {
  if (msg.type !== 'payment.received') return null;
  const r = msg.resource ?? {};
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
    received_date: text(r.paymentDate) || text(r.created).slice(0, 10),
    ...(ext(r, 'cashierShift') ? { cashier_session_id: ext(r, 'cashierShift') } : {}),
    ...(reference ? { payment_reference: reference.slice(0, 100) } : {}),
  };
  const checked = PatientPaymentPayload.safeParse(payload);
  if (!checked.success) throw new UntranslatableMessage(`PaymentNotice ${id || receipt}: ${checked.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);

  const env = IntegrationEventEnvelope.safeParse({
    source_system: 'CLINITRACK',
    event_type: 'clinitrack.payment.received',
    source_entity_type: 'receipt',
    source_entity_id: id || receipt,
    event_id: msg.messageId,
    source_version: 1,
    occurred_at: text(r.created) || text(msg.sentAt) || new Date().toISOString(),
    facility_id: facility.externalId,
    correlation_id: msg.messageId,
    payload: checked.data,
  });
  if (!env.success) throw new UntranslatableMessage(`Message ${msg.messageId}: ${env.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return env.data;
}
