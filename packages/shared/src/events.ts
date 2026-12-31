import { z } from 'zod';
import { REJECTION_CATEGORIES } from './feeds';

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

/** What CliniTrack bills, by the key its invoice lines carry (mapping REVENUE:<key>), as shown to accountants. */
export const REVENUE_SERVICE_TYPES: Record<string, string> = {
  CONSULTATION: 'Consultation', LAB: 'Laboratory', PHARMACY: 'Pharmacy', IMAGING: 'Imaging', PROCEDURE: 'Procedures', CONSUMABLE: 'Consumables', BED_DAY: 'Ward and bed days', OTHER: 'Other patient services',
};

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
  /** Increment 25: the payer's scheme (e.g. SHA inpatient), when the tariff has scheme prices. */
  scheme_code: z.string().min(1).max(40).optional(),
  /** Increment 26 (optional): when the clinician signed off the services billed, and when the invoice was finalised (KPI 1.3). */
  clinical_signoff_at: z.string().datetime({ offset: true }).optional(),
  finalized_at: z.string().datetime({ offset: true }).optional(),
  lines: z
    .array(
      z.object({
        line_id: z.string().min(1),
        service_line: z.string().min(1),
        revenue_mapping_key: z.string().min(1),
        department_code: z.string().optional(),
        amount,
        /** Increment 25 (optional): the chargemaster service, quantity and unit price billed, for the tariff check. */
        service_code: z.string().min(1).max(40).optional(),
        quantity: z.string().regex(/^\d{1,12}(\.\d{1,4})?$/).optional(),
        unit_price: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/).optional(),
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
  /// Increment 6: the requisition this PO converts, and SupplyTrack's lifecycle status (closing or cancelling a PO
  /// releases its open commitment).
  requisition_ref: z.string().min(1).optional(),
  status: z.enum(['APPROVED', 'CLOSED', 'CANCELLED']).default('APPROVED'),
});
export type PurchaseOrderApprovedPayload = z.infer<typeof PurchaseOrderApprovedPayload>;

/** supplytrack.requisition.approved (Increment 6): approved purchase requisition -> budget pre-commitment. */
export const RequisitionApprovedPayload = z.object({
  company_code: z.string().min(1),
  requisition_number: z.string().min(1),
  request_date: z.string().date(),
  currency: z.string().length(3),
  status: z.enum(['APPROVED', 'CANCELLED']).default('APPROVED'),
  lines: z
    .array(
      z.object({
        line_ref: z.string().min(1),
        description: z.string().min(1),
        /// Estimated net amount (excluding recoverable VAT).
        amount: amount,
        expense_key: z.string().optional(),
      }),
    )
    .min(1),
});
export type RequisitionApprovedPayload = z.infer<typeof RequisitionApprovedPayload>;

export const GoodsReceivedPayload = z.object({
  company_code: z.string().min(1),
  grn_number: z.string().min(1),
  po_number: z.string().min(1),
  kind: z.enum(['GOODS', 'SERVICE']).default('GOODS'),
  received_date: z.string().date(),
  lines: z.array(z.object({ po_line_ref: z.string().min(1), qty_accepted: qty })).min(1),
});
export type GoodsReceivedPayload = z.infer<typeof GoodsReceivedPayload>;

/** supplytrack.return.dispatched: goods sent back to the supplier against a PO (a purchase return). */
export const PurchaseReturnPayload = z.object({
  company_code: z.string().min(1),
  return_number: z.string().min(1),
  po_number: z.string().min(1),
  return_date: z.string().date(),
  reason: z.string().max(500).optional(),
  lines: z.array(z.object({ po_line_ref: z.string().min(1), qty_returned: qty })).min(1),
});
export type PurchaseReturnPayload = z.infer<typeof PurchaseReturnPayload>;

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
  /** Work e-mail of the claims officer who submitted the claim; matched to a FinTrack user for KPI attribution. */
  submitted_by: z.string().email().max(200).optional(),
  /** Increment 26 (optional): when the patient was discharged and when the clean claim was dispatched to the payer (KPI 2.1). */
  discharge_at: z.string().datetime({ offset: true }).optional(),
  dispatched_at: z.string().datetime({ offset: true }).optional(),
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
    .array(z.object({
        line_id: z.string().min(1), approved_amount: money, rejected_amount: money.default('0'), reason_code: z.string().max(40).optional(),
        /** Increment 26 (optional): the payer's reason as a category, for rejection analysis and KPI 6.3. */
        rejection_category: z.enum(REJECTION_CATEGORIES).optional(),
      }))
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
  /** CliniTrack cashier session the receipt was taken in (Increment 23), for drawer and till balancing. */
  cashier_session_id: z.string().max(80).optional(),
  /**
   * The payment channel's own reference (Increment 27): the M-PESA transaction code, card authorisation or bank
   * transfer reference. Independent of the receipt number; M-PESA paybill payments are matched on it.
   */
  payment_reference: z.string().min(1).max(100).optional(),
  /**
   * The visit the payment was taken for, as `encounter_ref` on its invoices. Such a payment (a deposit included) only
   * settles that visit's invoices, and is held for them when they have not arrived yet (A-AR-10).
   */
  encounter_ref: z.string().min(1).max(80).optional(),
});
export type PatientPaymentPayload = z.infer<typeof PatientPaymentPayload>;

// ───────────── PeopleTrack payloads (Increment 4) ─────────────
const signedAmount = amount;

export const PayrollComponentKind = z.enum(['EARNING', 'REIMBURSEMENT', 'ADVANCE', 'EMPLOYER_CONTRIBUTION', 'DEDUCTION', 'RECOVERY']);
export type PayrollComponentKind = z.infer<typeof PayrollComponentKind>;

/** Payment destination; only used to pay net salary. Stored encrypted by FinTrack; never logged. */
export const PayeeDetails = z.object({
  payment_method: z.enum(['BANK_TRANSFER', 'MPESA']),
  /** Bank account number or M-PESA MSISDN. */
  payee_account: z.string().min(4).max(40),
  payee_bank_code: z.string().max(20).optional(),
});

export const PayrollEmployeeLine = z.object({
  /** Pseudonymous PeopleTrack employee reference (no names, ID or KRA PIN). */
  employee_ref: z.string().min(1).max(80),
  department_code: z.string().max(40).optional(),
  net_pay: signedAmount,
  payee: PayeeDetails.optional(),
  lines: z.array(z.object({ component: z.string().min(1).max(40), amount: signedAmount })).min(1),
});
export type PayrollEmployeeLine = z.infer<typeof PayrollEmployeeLine>;

/**
 * peopletrack.payroll.approved — an approved payroll batch. A higher source_version is a correction of the same
 * batch (accepted only while nothing has been paid); later corrections arrive as ADJUSTMENT batches.
 * control.content_hash = SHA-256 (hex) of payrollCanonical(employees), which FinTrack recomputes.
 */
export const PayrollBatchApprovedPayload = z.object({
  company_code: z.string().min(1),
  batch_ref: z.string().min(1).max(80),
  batch_type: z.enum(['REGULAR', 'SUPPLEMENTARY', 'ADJUSTMENT']).default('REGULAR'),
  adjusts_batch_ref: z.string().max(80).optional(),
  /** Payroll period, YYYY-MM. */
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  pay_date: z.string().date(),
  /** Increment 26 (optional): the salary date set for the period, when it differs from pay_date (KPI 7.2 measures against it). */
  salary_date: z.string().date().optional(),
  /**
   * Increment 26 (optional): the value of the corrections in this batch (KPI 7.1). On a REGULAR batch, corrections made in
   * PeopleTrack before approval; on an ADJUSTMENT batch, the absolute value of its corrections (else its gross is used).
   */
  correction_value: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/).optional(),
  currency: z.string().length(3),
  approved_by_ref: z.string().max(80).optional(),
  components: z
    .array(
      z.object({
        code: z.string().min(1).max(40),
        name: z.string().min(1).max(120),
        kind: PayrollComponentKind,
        /** Expense mapping suffix for EARNING / REIMBURSEMENT / EMPLOYER_CONTRIBUTION (PAYROLL_EXPENSE:<key>). */
        expense_key: z.string().max(60).optional(),
        /** FinTrack creditor code for DEDUCTION / EMPLOYER_CONTRIBUTION (KRA_PAYE, NSSF, SHIF, AHL, SACCO ...). */
        creditor_code: z.string().max(40).optional(),
      }),
    )
    .min(1),
  employees: z.array(PayrollEmployeeLine).min(1),
  control: z.object({
    employee_count: z.number().int().positive(),
    gross_total: signedAmount,
    deductions_total: signedAmount,
    employer_total: signedAmount,
    net_total: signedAmount,
    content_hash: z.string().regex(/^[a-f0-9]{64}$/),
  }),
});
export type PayrollBatchApprovedPayload = z.infer<typeof PayrollBatchApprovedPayload>;

/** peopletrack.payee.updated — new payment destination for an employee (applies to unpaid and failed net pay). */
export const PayeeUpdatedPayload = PayeeDetails.extend({
  company_code: z.string().min(1),
  employee_ref: z.string().min(1).max(80),
});
export type PayeeUpdatedPayload = z.infer<typeof PayeeUpdatedPayload>;

const fx4 = (v: string) => {
  const neg = v.startsWith('-');
  const [i, f = ''] = (neg ? v.slice(1) : v).split('.');
  const s = `${i.replace(/^0+(?=\d)/, '')}.${(f + '0000').slice(0, 4)}`;
  return neg && !/^0\.0000$/.test(s) ? `-${s}` : s;
};

/**
 * Canonical text of a payroll batch's employee lines, hashed (SHA-256) by PeopleTrack into control.content_hash.
 * Employees sorted by employee_ref, components sorted by code, amounts at 4dp. Payee details are excluded.
 */
export function payrollCanonical(employees: Pick<PayrollEmployeeLine, 'employee_ref' | 'department_code' | 'net_pay' | 'lines'>[]): string {
  return [...employees]
    .sort((a, b) => (a.employee_ref < b.employee_ref ? -1 : a.employee_ref > b.employee_ref ? 1 : 0))
    .map((e) => {
      const comps = [...e.lines].sort((a, b) => (a.component < b.component ? -1 : a.component > b.component ? 1 : 0)).map((l) => `${l.component}=${fx4(l.amount)}`);
      return `${e.employee_ref}|${e.department_code ?? ''}|${fx4(e.net_pay)}|${comps.join(',')}`;
    })
    .join('\n');
}
