import { z } from 'zod';

export const SourceSystem = z.enum(['CLINITRACK', 'SUPPLYTRACK', 'PEOPLETRACK']);
export type SourceSystem = z.infer<typeof SourceSystem>;

/**
 * Canonical envelope for every inbound integration event.
 * Signature is carried in headers (X-FinTrack-Signature / X-FinTrack-Timestamp), not in the body.
 */
export const IntegrationEventEnvelope = z.object({
  source_system: SourceSystem,
  event_type: z.string().min(3).max(120).regex(/^[a-z0-9_.]+$/),
  source_entity_type: z.string().min(1).max(80),
  source_entity_id: z.string().min(1).max(120),
  event_id: z.string().min(8).max(120),
  source_version: z.number().int().nonnegative(),
  occurred_at: z.string().datetime({ offset: true }),
  facility_id: z.string().min(1).max(64),
  correlation_id: z.string().min(1).max(120),
  payload: z.record(z.unknown()),
});
export type IntegrationEventEnvelope = z.infer<typeof IntegrationEventEnvelope>;

const amount = z.string().regex(/^-?\d{1,16}(\.\d{1,4})?$/, 'amount must be a decimal string with <=4dp');

/** CliniTrack: a patient/payer invoice was finalised and is ready to be recognised in the ledger. */
export const CliniTrackInvoiceFinalizedPayload = z.object({
  invoice_number: z.string().min(1),
  company_code: z.string().min(1),
  currency: z.string().length(3),
  invoice_date: z.string().date(),
  debtor_type: z.enum(['SHA', 'PRIVATE_INSURER', 'CORPORATE', 'GOVERNMENT', 'PATIENT', 'DONOR', 'STAFF']),
  /** Payer membership / scheme reference, already redacted upstream (no PII). */
  debtor_ref: z.string().min(1),
  /** Required unless debtor_type is PATIENT: FinTrack payer code (SHA, insurer, corporate scheme ...). */
  payer_code: z.string().min(1).max(40).optional(),
  /** Pseudonymous CliniTrack patient reference; required when any line has a patient share. */
  patient_ref: z.string().min(1).max(80).optional(),
  encounter_ref: z.string().min(1).max(80).optional(),
  lines: z
    .array(
      z.object({
        line_id: z.string().min(1),
        service_line: z.string().min(1),
        revenue_mapping_key: z.string().min(1),
        department_code: z.string().optional(),
        amount,
        /** Patient co-pay / excess portion of the line. Payer share = amount - patient_share. Ignored for PATIENT debtors. */
        patient_share: amount.optional(),
        doctor_ref: z.string().optional(),
      }),
    )
    .min(1),
});
export type CliniTrackInvoiceFinalizedPayload = z.infer<typeof CliniTrackInvoiceFinalizedPayload>;

// ───────────── SupplyTrack payloads (Increment 2) ─────────────
const qty = z.string().regex(/^\d{1,16}(\.\d{1,4})?$/, 'quantity must be a decimal string with <=4dp');
const rate = z.string().regex(/^0(\.\d{1,6})?$|^1(\.0{1,6})?$/, 'rate must be a fraction between 0 and 1');

export const SupplierApprovedPayload = z.object({
  company_code: z.string().min(1),
  supplier_id: z.string().min(1),
  code: z.string().min(1).max(40),
  name: z.string().min(1).max(200),
  tax_pin: z.string().max(40).optional(),
  currency: z.string().length(3),
  payment_terms_days: z.number().int().min(0).max(365),
  withholding_rate: rate.default('0'),
  payee_ref: z.string().max(120).optional(),
  status: z.enum(['ACTIVE', 'BLOCKED']).default('ACTIVE'),
});
export type SupplierApprovedPayload = z.infer<typeof SupplierApprovedPayload>;

export const PurchaseOrderApprovedPayload = z.object({
  company_code: z.string().min(1),
  po_number: z.string().min(1),
  supplier_id: z.string().min(1),
  currency: z.string().length(3),
  order_date: z.string().date(),
  lines: z
    .array(
      z.object({
        line_ref: z.string().min(1),
        item_ref: z.string().optional(),
        description: z.string().min(1),
        qty: qty,
        unit_price: amount,
        tax_rate: rate.default('0'),
        expense_key: z.string().optional(),
      }),
    )
    .min(1),
});
export type PurchaseOrderApprovedPayload = z.infer<typeof PurchaseOrderApprovedPayload>;

export const GoodsReceivedPayload = z.object({
  company_code: z.string().min(1),
  grn_number: z.string().min(1),
  po_number: z.string().min(1),
  kind: z.enum(['GOODS', 'SERVICE']).default('GOODS'),
  received_date: z.string().date(),
  lines: z.array(z.object({ po_line_ref: z.string().min(1), qty_accepted: qty })).min(1),
});
export type GoodsReceivedPayload = z.infer<typeof GoodsReceivedPayload>;

export const SupplierInvoicePayload = z.object({
  company_code: z.string().min(1),
  supplier_id: z.string().min(1),
  invoice_number: z.string().min(1).max(60),
  kind: z.enum(['INVOICE', 'CREDIT_NOTE']).default('INVOICE'),
  /// For credit notes: the supplier invoice number being credited.
  credits_invoice_number: z.string().optional(),
  po_number: z.string().optional(),
  match_type: z.enum(['TWO_WAY', 'THREE_WAY', 'NON_PO']).default('THREE_WAY'),
  invoice_date: z.string().date(),
  currency: z.string().length(3),
  subtotal: amount,
  tax_amount: amount,
  total: amount,
  retention_amount: amount.default('0'),
  lines: z
    .array(
      z.object({
        po_line_ref: z.string().optional(),
        description: z.string().min(1),
        qty: qty,
        unit_price: amount,
        tax_amount: amount,
        expense_key: z.string().optional(),
      }),
    )
    .min(1),
});
export type SupplierInvoicePayload = z.infer<typeof SupplierInvoicePayload>;

// ───────────── CliniTrack receivables payloads (Increment 3) ─────────────
const money = z.string().regex(/^\d{1,16}(\.\d{1,4})?$/, 'amount must be a non-negative decimal string with <=4dp');

/** clinitrack.invoice.credited: credit note against specific invoice lines and parties. */
export const CliniTrackInvoiceCreditedPayload = z.object({
  company_code: z.string().min(1),
  credit_number: z.string().min(1).max(60),
  invoice_number: z.string().min(1),
  credit_date: z.string().date(),
  reason: z.string().min(1).max(300),
  lines: z
    .array(z.object({ line_id: z.string().min(1), payer_amount: money.default('0'), patient_amount: money.default('0') }))
    .min(1),
});
export type CliniTrackInvoiceCreditedPayload = z.infer<typeof CliniTrackInvoiceCreditedPayload>;

/** clinitrack.claim.submitted: a claim (or resubmission, higher source_version) for the payer share of invoice lines. */
export const ClaimSubmittedPayload = z.object({
  company_code: z.string().min(1),
  claim_number: z.string().min(1).max(60),
  payer_code: z.string().min(1),
  invoice_number: z.string().min(1),
  submitted_date: z.string().date(),
  lines: z.array(z.object({ line_id: z.string().min(1), amount: money })).min(1),
});
export type ClaimSubmittedPayload = z.infer<typeof ClaimSubmittedPayload>;

/** clinitrack.claim.status_changed: acknowledgement, query from the payer, or closure. */
export const ClaimStatusChangedPayload = z.object({
  company_code: z.string().min(1),
  claim_number: z.string().min(1),
  status: z.enum(['ACKNOWLEDGED', 'QUERIED', 'CLOSED']),
  note: z.string().max(500).optional(),
  payer_reference: z.string().max(80).optional(),
});
export type ClaimStatusChangedPayload = z.infer<typeof ClaimStatusChangedPayload>;

/** clinitrack.claim.adjudicated: the payer's line-by-line decision. Approval is not settlement. */
export const ClaimAdjudicatedPayload = z.object({
  company_code: z.string().min(1),
  claim_number: z.string().min(1),
  adjudicated_date: z.string().date(),
  payer_reference: z.string().max(80).optional(),
  lines: z
    .array(z.object({ line_id: z.string().min(1), approved_amount: money, rejected_amount: money.default('0'), reason_code: z.string().max(40).optional() }))
    .min(1),
});
export type ClaimAdjudicatedPayload = z.infer<typeof ClaimAdjudicatedPayload>;

/** clinitrack.payment.received: patient payment at the cashier / M-PESA / card, optionally against an invoice. */
export const PatientPaymentPayload = z.object({
  company_code: z.string().min(1),
  receipt_number: z.string().min(1).max(60),
  patient_ref: z.string().min(1).max(80),
  invoice_number: z.string().optional(),
  method: z.enum(['CASH', 'MPESA', 'CARD', 'BANK_TRANSFER']),
  amount: money,
  currency: z.string().length(3),
  received_date: z.string().date(),
});
export type PatientPaymentPayload = z.infer<typeof PatientPaymentPayload>;
