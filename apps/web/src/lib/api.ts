'use client';

import type { FindingDomain, FindingOutcome, FindingRisk, FindingStatus } from '@fintrack/shared';
import { session } from './session';

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api/v1';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit & { idempotencyKey?: string } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'application/json');
  const token = session.token();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init.idempotencyKey) headers.set('Idempotency-Key', init.idempotencyKey);
  const res = await fetch(`${API_URL}${path}`, { ...init, headers });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (res.status === 401 && token) session.signOut('expired');
  if (!res.ok) throw new ApiError(res.status, body?.code ?? String(res.status), body?.message ?? res.statusText, body?.details);
  return body as T;
}

export interface Company { id: string; code: string; name: string; baseCurrency: string; facilities: { id: string; code: string; name: string }[] }
export interface Account { id: string; code: string; name: string; type: string; controlType: string; isPostable: boolean; active: boolean }
/** The revenue account a CliniTrack service type posts to, and how many invoices are held up without one. */
export interface RevenueMappingRow { key: string; label: string; account: { id: string; code: string; name: string } | null; waiting: number }
export interface Period { id: string; code: string; startDate: string; endDate: string; status: 'OPEN' | 'SOFT_CLOSED' | 'LOCKED' }
export interface JournalLine { id: string; lineNo: number; accountId: string; currency: string; debit: string; credit: string; description: string | null; account?: { code: string; name: string } }
export interface Journal {
  id: string; journalNo: string | null; journalDate: string; description: string; status: string; source: string;
  sourceEntityType: string | null; sourceEntityId: string | null; sourceVersion: number | null; createdBy: string;
  approvedBy: string | null; postedAt: string | null; reversalOfId: string | null; contentHash: string | null; lines?: JournalLine[];
}
export interface InboxEvent {
  id: string; sourceSystem: string; eventId: string; eventType: string; sourceEntityType: string; sourceEntityId: string;
  sourceVersion: number; status: string; attempts: number; lastError: string | null; receivedAt: string; processedAt: string | null;
}
export interface TrialBalance {
  rows: { accountId: string; accountCode: string; accountName: string; accountType: string; currency: string; debit: string; credit: string; balance: string }[];
  totals: { currency: string; debit: string; credit: string; balanced: boolean }[];
}

// ───────────── Accounts payable ─────────────
export interface SupplierRef { code: string; name: string }
export interface MatchExceptionRow {
  id: string; invoiceId: string; lineNo: number | null; type: string; message: string; expected: string | null; actual: string | null;
  status: 'OPEN' | 'OVERRIDDEN' | 'RESOLVED'; resolvedBy: string | null; note: string | null; createdAt: string;
  invoice?: { id: string; invoiceNumber: string; total: string; currency: string; supplier: SupplierRef };
}
export interface ApInvoiceRow {
  id: string; invoiceNumber: string; kind: 'INVOICE' | 'CREDIT_NOTE' | 'PREPAYMENT'; invoiceDate: string; dueDate: string; currency: string;
  subtotal: string; taxAmount: string; total: string; withholdingAmount: string; retentionAmount: string; retentionReleased: string; amountSettled: string; amountOpen: string;
  status: string; controlState: string; matchType: string; matchStatus: string; journalId: string | null; supplier: SupplierRef; supplierId: string;
}
export interface ApInvoiceDetail extends ApInvoiceRow {
  lines: { id: string; lineNo: number; description: string; qty: string; unitPrice: string; netAmount: string; taxAmount: string; expenseKey: string | null }[];
  exceptions: MatchExceptionRow[];
  allocations: { id: string; sourceType: string; amount: string; createdAt: string; reversedAt: string | null; journalId: string | null }[];
  po: { poNumber: string } | null;
  sourceEntityId: string; sourceVersion: number;
}
export interface DueInvoice { id: string; kind?: string; retention?: string; invoiceNumber: string; supplier: SupplierRef; dueDate: string; currency: string; total: string; amountSettled: string; payable: string; scheduled: string }
export interface PaymentRunRow {
  id: string; runNo: string; paymentDate: string; currency: string; method: string; status: string; createdBy: string; approvedBy: string | null;
  items: { id?: string; amount: string; status: string; withholding?: string; netPaid?: string; bankReference?: string | null; failureReason?: string | null; invoice?: { invoiceNumber: string; supplier: SupplierRef } }[];
}
export interface PrepaymentRow {
  id: string; invoiceNumber: string; invoiceDate: string; dueDate: string; currency: string; subtotal: string; taxAmount: string; total: string; withholdingAmount: string;
  amountSettled: string; prepaymentApplied: string; unpaid: string; available: string; status: string; purpose: string | null; preparedBy: string | null; approvedBy: string | null;
  journalId: string | null; supplierId: string; supplier: SupplierRef; po: { poNumber: string } | null;
  applications?: { id: string; amount: string; createdAt: string; reversedAt: string | null; journalId: string | null; invoice: { id: string; invoiceNumber: string } }[];
}
export interface RetentionHeldRow { id: string; invoiceNumber: string; currency: string; supplier: SupplierRef; invoiceDate: string; retention: string; released: string; requested: string; held: string }
export interface RetentionReleaseRow {
  id: string; invoiceId: string; amount: string; reason: string; status: 'REQUESTED' | 'APPROVED' | 'REJECTED'; requestedAt: string; decidedAt: string | null; decisionNote: string | null;
  invoice: { id: string; invoiceNumber: string; currency: string; supplier: SupplierRef };
}
export interface GoodsReturnRow {
  id: string; returnNumber: string; returnDate: string; reason: string | null; status: 'NOT_INVOICED' | 'AWAITING_CREDIT' | 'CREDITED' | 'CLOSED'; creditExpected: string; closeNote: string | null;
  po: { poNumber: string; currency: string; supplier: SupplierRef };
  lines: { id: string; qtyReturned: string; qtyInvoiced: string; poLine: { lineRef: string; description: string; unitPrice: string } }[];
  heldInvoices: { id: string; invoiceNumber: string; controlState: string }[];
  creditNote: { id: string; invoiceNumber: string; total: string } | null;
}
export interface AgeingRow { supplier: { id: string; code: string; name: string }; currency: string; current: string; d1_30: string; d31_60: string; d61_90: string; d90_plus: string; total: string }

// ───────────── Receivables & claims ─────────────
export type Party = 'PAYER' | 'PATIENT';
export interface PayerRef { id?: string; code: string; name: string }
export interface Payer extends Required<PayerRef> { type: string; creditTermsDays: number; active: boolean }
export interface ArSummary {
  currency: string; otherCurrencies: { currency: string; open: string }[];
  totalOpen: string; overdue: string; disputed: string; unapplied: string;
  byDebtorType: { type: string; amount: string }[];
  buckets: { bucket: string; amount: string }[];
  claims: { status: string; count: number; claimed: string; approved: string; rejected: string }[];
}
export interface ArAgeingRow {
  key: string; party: Party; debtorType: string; payer: Required<PayerRef> | null; patientRef: string | null; currency: string;
  current: string; d1_30: string; d31_60: string; d61_90: string; d91_180: string; d180_plus: string; total: string; disputed: string;
}
export interface ArInvoiceRow {
  id: string; invoiceNumber: string; invoiceDate: string; currency: string; debtorType: string; total: string; status: string;
  sourceEntityId: string; sourceVersion: number; patientRef: string | null; payer: PayerRef | null;
  payerShare: string; patientShare: string; open: string; disputed: boolean; claims: { claimNumber: string; status: string }[];
}
export interface ArItemRow {
  id: string; lineId: string; party: Party; debtorType: string; payerId: string | null; patientRef: string | null; currency: string;
  amount: string; amountSettled: string; amountCredited: string; amountWrittenOff: string; amountTransferred: string; open: string;
  status: string; controlState: string; dueDate: string; transferredFromId: string | null;
  allocations: { id: string; amount: string; createdAt: string; reversedAt: string | null; remittance: { reference: string; receivedDate: string; party: Party } }[];
  claimLines: { id: string; claimedAmount: string; approvedAmount: string; rejectedAmount: string; status: string; reasonCode: string | null; claim: { claimNumber: string; status: string } }[];
  writeOffs: { id: string; amount: string; status: string; reason: string }[];
}
export interface ArInvoiceDetail extends Omit<ArInvoiceRow, 'payerShare' | 'patientShare' | 'disputed' | 'claims'> {
  memberRef: string | null; encounterRef: string | null; journalId: string | null;
  payer: Payer | null;
  lines: { id: string; lineNo: number; sourceLineId: string; serviceLine: string; revenueKey: string; amount: string; doctorRef: string | null }[];
  items: ArItemRow[];
  claims: { id: string; claimNumber: string; status: string; claimedAmount: string; approvedAmount: string; rejectedAmount: string }[];
  creditNotes: { id: string; creditNumber: string; creditDate: string; reason: string; total: string; journalId: string }[];
  disputes: { id: string; party: Party; reason: string; amount: string; status: string; resolution: string | null; createdAt: string }[];
  versions: { id: string; sourceVersion: number; status: string; total: string }[];
}
export interface ClaimRow {
  id: string; claimNumber: string; status: string; submittedDate: string; adjudicatedAt: string | null; payerReference: string | null;
  claimedAmount: string; approvedAmount: string; rejectedAmount: string; lastNote: string | null; lineCount: number;
  settled: string; open: string; settlementStatus: 'UNSETTLED' | 'PARTIALLY_SETTLED' | 'SETTLED';
  payer: PayerRef; invoice: { id: string; invoiceNumber: string; invoiceDate: string };
}
export interface RemittanceRow {
  id: string; companyId: string; party: Party; payerId: string | null; patientRef: string | null; reference: string; receivedDate: string; currency: string;
  amount: string; amountAllocated: string; unallocated: string; method: string; status: string; journalId: string | null; sourceSystem: string | null; paymentReference?: string | null;
  payer: PayerRef | null; _count?: { lines: number; allocations: number };
}
export interface RemittanceDetail extends RemittanceRow {
  lines: { id: string; lineNo: number; invoiceNumber: string; sourceLineId: string | null; claimNumber: string | null; amount: string; matchedAmount: string; matchNote: string | null }[];
  allocations: { id: string; amount: string; createdAt: string; reversedAt: string | null; reversalReason: string | null; journalId: string; item: { id: string; party: Party; invoice: { id: string; invoiceNumber: string }; line: { sourceLineId: string; serviceLine: string } } }[];
}
export interface OpenItem { id: string; party: Party; currency: string; open: string; dueDate: string; invoice: { invoiceNumber: string }; line: { lineNo: number; sourceLineId: string }; controlState: string }
export interface WorklistRow {
  party: Party; payer: Required<PayerRef> | null; patientRef: string | null; debtorType: string; open: string; overdue: string; disputed: string; oldestDays: number; bucket: string;
  promise: { id: string; amount: string; promisedDate: string; collected: string } | null;
  lastActivity: { type: string; note: string; at: string; nextActionDate: string | null } | null;
}
export interface PromiseRow { id: string; currency?: string; party: Party; payer: PayerRef | null; patientRef: string | null; amount: string; collected: string; promisedDate: string; status: string; note: string | null; createdAt: string }
export interface WriteOffRow { id: string; amount: string; reason: string; status: string; requestedBy: string; decidedBy: string | null; decisionNote: string | null; createdAt: string; journalId: string | null; item: { id: string; party: Party; patientRef: string | null; invoice: { id: string; invoiceNumber: string }; payer: PayerRef | null } }
export interface ProvisionRun { id: string; asOfDate: string; status: string; required: string; existing: string; delta: string; createdBy: string; approvedBy: string | null; journalId: string | null; createdAt: string; details: { debtorType: string; bucket: string; exposure: string; rate: string; provision: string }[] }
export interface ReconRow { accountId: string; code: string; name: string; currency: string; glBalance: string; subledgerBalance: string; difference: string; mappingKeys: string[] }

export const AR_BUCKETS = [
  ['current', 'Current'],
  ['d1_30', '1–30'],
  ['d31_60', '31–60'],
  ['d61_90', '61–90'],
  ['d91_180', '91–180'],
  ['d180_plus', '180+'],
] as const;

export const debtorLabel = (r: { party: Party; payer?: PayerRef | null; patientRef?: string | null }) => (r.party === 'PAYER' ? r.payer?.name ?? 'Payer' : `Patient ${r.patientRef ?? ''}`);

// ───────────── Payroll liabilities (Increment 4) ─────────────
export interface PayrollSummary {
  openNetPay: string; employeesOwed: number; failedPayments: number; openStatutory: string; overdueStatutory: string; openThirdParty: string;
  batchesAwaitingApproval: number; activePayRuns: number; latestPeriod: string | null; reconciliationDifferences: number;
}
export interface PayrollScheduleRow { creditorId: string; code: string; name: string; kind: 'STATUTORY' | 'THIRD_PARTY'; accrued: string; remitted: string; offset: string; open: string; overdue: string; scheduled: string; nextDue: string | null }
export interface StatutoryAgeingRow { creditorId: string; code: string; name: string; kind: string; total: string; notDue: string; d1_30: string; d31_60: string; d61_90: string; d90_plus: string }
export const STATUTORY_BUCKETS: [keyof StatutoryAgeingRow, string][] = [['notDue', 'Not yet due'], ['d1_30', '1–30'], ['d31_60', '31–60'], ['d61_90', '61–90'], ['d90_plus', '90+']];
export interface PayrollPeriodRow { id: string; periodCode: string; status: 'OPEN' | 'LOCKED'; lockedAt: string | null; batches: number; awaitingApproval: number; gross: string; net: string }
export interface PayrollBatchRow {
  id: string; companyId: string; batchRef: string; sourceVersion: number; batchType: 'REGULAR' | 'SUPPLEMENTARY' | 'ADJUSTMENT'; adjustsBatchRef: string | null; periodCode: string; payDate: string; currency: string;
  employeeCount: number; grossTotal: string; deductionsTotal: string; employerTotal: string; netTotal: string; status: string; journalId: string | null; approvedAt: string | null; createdAt: string; contentHash: string;
}
export interface PayrollCreditorRef { code: string; name: string; kind: string }
export interface PayrollLiabilityRow { id: string; creditorId: string; periodCode: string; employeeAmount: string; employerAmount: string; amount: string; settled: string; open: string; dueDate: string; creditor: PayrollCreditorRef; scheduled?: string; daysOverdue?: number; batch?: { batchRef: string; batchType: string } }
export interface PayrollBatchDetail extends PayrollBatchRow {
  approvedUpstreamBy: string | null;
  components: { id: string; code: string; name: string; kind: string; department: string | null; creditorCode: string | null; mappingKey: string | null; amount: string }[];
  liabilities: PayrollLiabilityRow[];
  lines: { id: string; employeeRef: string; department: string | null; method: string; netPay: string; paidAmount: string; status: string; payee: string | null }[];
  versions: { id: string; sourceVersion: number; status: string; createdAt: string }[];
}
export interface PayRunRow { id: string; runNo: string; payDate: string; currency: string; method: string; status: string; itemCount: number; total: string; paid: string; failed: number; pending: number; createdAt: string }
export interface PayRunDetail {
  id: string; companyId: string; runNo: string; payDate: string; currency: string; method: string; bankMappingKey: string; status: string; createdBy: string; approvedBy: string | null; releasedAt: string | null;
  items: { id: string; lineId: string; amount: string; status: string; reference: string | null; failureReason: string | null; journalId: string | null; returnJournalId: string | null; payee: string | null; line: { employeeRef: string; netPay: string; batch: { batchRef: string; periodCode: string } } }[];
  results: { id: string; fileRef: string; paid: number; failed: number; journalId: string | null; createdAt: string }[];
}
export interface PaymentInstruction { itemId: string; employeeRef: string; method: string; account: string; bankCode: string | null; amount: string; currency: string; reference: string }
export interface OpenNetPayRow { lineId: string; employeeRef: string; method: string; batch: { id: string; batchRef: string; periodCode: string; payDate: string }; netPay: string; open: string; onRun: boolean; lastFailure: string | null }
export interface PayrollCreditor { id: string; code: string; name: string; kind: 'STATUTORY' | 'THIRD_PARTY'; mappingKey: string; dueDay: number | null; active: boolean }
export interface PayrollRemittanceRow { id: string; creditorId: string; reference: string; payDate: string; currency: string; amount: string; method: string; status: string; bankReference: string | null; failureReason: string | null; journalId: string | null; createdAt: string; creditor: PayrollCreditorRef }

// ───────────── Doctors' fees ─────────────
export type DoctorFeeModel = 'RETENTION_ADVANCE' | 'FULL_COLLECTED' | 'REVENUE_SHARE' | 'GUARANTEED_MINIMUM' | 'HYBRID_ADVANCE';
export const FEE_MODELS: [DoctorFeeModel, string, string][] = [
  ['REVENUE_SHARE', 'Revenue share', 'Share of what is collected (default)'],
  ['RETENTION_ADVANCE', 'Retention + advance', 'Hospital retains a %, part of the earned share advanced before collection'],
  ['FULL_COLLECTED', '100% of collected', 'Everything collected on the doctor’s lines'],
  ['GUARANTEED_MINIMUM', 'Guaranteed minimum', 'At least sessions / procedures × rate per month'],
  ['HYBRID_ADVANCE', 'Hybrid advance', 'Revenue share plus an approved advance, settled from collections'],
];
export const modelLabel = (m: string | null) => FEE_MODELS.find((x) => x[0] === m)?.[1] ?? 'No contract';
export interface DoctorContract {
  id: string; doctorId: string; model: DoctorFeeModel; effectiveFrom: string; effectiveTo: string | null; sharePct: string; retentionPct: string | null; advancePct: string;
  guaranteeUnit: 'SESSION' | 'PROCEDURE' | null; guaranteeRate: string | null; status: string; notes: string | null; createdBy: string; approvedBy: string | null; rates: { id: string; serviceLine: string; sharePct: string }[];
}
export interface Doctor { id: string; code: string; name: string; specialty: string | null; withholdingRate: string; advanceLimit: string; payeeMethod: string; payeeAccountMasked: string | null; active: boolean; contracts: DoctorContract[] }
export interface DoctorPosition {
  doctorId: string; code: string; name: string; specialty: string | null; model: DoctorFeeModel | null; active: boolean; feeLines: number;
  billed: string; collected: string; earned: string; accrued: string; topUps: string; recovered: string; payable: string; eligibleSettlement: string; eligibleAdvance: string; advanceLimit: string;
  disbursedNet: string; withholding: string; exposureAdvances: string; exposureGuarantee: string; exposure: string; overpaid: boolean;
}
export interface DoctorPositions { doctors: DoctorPosition[]; uncontracted: { doctorRef: string; lines: number; knownDoctor: boolean }[] }
export interface DoctorSummary {
  doctors: number; earned: string; collected: string; accrued: string; payable: string; eligibleSettlement: string; eligibleAdvance: string; disbursedNet: string; withholding: string;
  exposure: string; exposureAdvances: string; exposureGuarantee: string; overpaidDoctors: number; uncontractedLines: number; activeRuns: number; pendingAdvances: number; draftContracts: number;
  lastSyncAt: string | null; reconciliationDifferences: number; byModel: { model: string; doctors: number; payable: string; exposure: string; earned: string }[];
}
export interface DoctorRecon { accountId: string; code: string; name: string; mappingKey: string; glBalance: string; subledgerBalance: string; difference: string }
export interface DoctorFeeLineRow {
  id: string; doctorId: string | null; doctorRef: string; invoiceNumber: string; invoiceDate: string; serviceLine: string; sharePct: string; advancePct: string; gross: string; billed: string; collected: string; writtenOff: string;
  accrued: string; advanceAllocated: string; recovered: string; status: string; earned: string; exposure: string; doctor: { code: string; name: string } | null;
}
export interface DoctorEligibility { doctorId: string; lineCapacity: string; advanceLimit: string; outstanding: string; pendingApproved: string; eligible: string; lines: { id: string; invoiceNumber: string; invoiceDate: string; capacity: string }[] }
export interface DoctorAdvanceRow {
  id: string; doctorId: string; kind: 'ADVANCE' | 'GUARANTEE'; periodCode: string | null; amount: string; withholding: string; recovered: string; released: string; status: string; reference: string | null; reason: string | null;
  journalId: string | null; createdBy: string; approvedBy: string | null; paidAt: string | null; createdAt: string; doctor: { code: string; name: string }; allocations: { feeLineId: string; amount: string }[];
}
export interface DoctorStatement {
  doctor: { id: string; code: string; name: string; specialty: string | null; withholdingRate: string }; from: string; to: string; opening: string; closing: string;
  totals: { accrued: string; topUps: string; recovered: string; disbursed: string };
  movements: { id: string; date: string; kind: string; amount: string; balance: string; invoiceNumber: string | null; serviceLine: string | null; invoiceDate: string | null; journalId: string }[];
  payments: { kind: string; date: string | null; reference: string; gross: string; withholding: string; net: string }[];
  feeLines: { id: string; invoiceNumber: string; invoiceDate: string; serviceLine: string; status: string; billed: string; sharePct: string; earned: string; collected: string; accrued: string; advanceAllocated: string; recovered: string }[];
}
export interface DoctorRunRow { id: string; runNo: string; periodCode: string; payDate: string; status: string; doctors: number; gross: string; withholding: string; net: string; topUps: string; paid: number; failed: number; createdAt: string }
export interface DoctorRunDetail {
  id: string; companyId: string; runNo: string; periodCode: string; payDate: string; status: string; createdBy: string; approvedBy: string | null;
  totals: { gross: string; withholding: string; net: string; topUps: string };
  lines: { id: string; doctorId: string; balance: string; topUp: string; topUpRecoverable: string; guaranteeUnits: number; gross: string; withholding: string; net: string; status: string; reference: string | null; failureReason: string | null; journalId: string | null; doctor?: { code: string; name: string; payeeMethod: string; payeeLast4: string | null } }[];
}

// ───────────── Budgets & vote heads ─────────────
export interface VoteHead {
  id: string; code: string; name: string; description: string | null; facilityId: string | null; departmentId: string | null; parentId: string | null; active: boolean;
  accounts: { id: string; accountId: string; facilityId: string | null; account: { id: string; code: string; name: string; type: string } | null }[];
}
export interface BudgetRow { id: string; fiscalYear: number; name: string; startDate: string; endDate: string; currency: string; status: string; createdBy: string; approvedBy: string | null; approvedAt: string | null; lineCount: number; original: string; current: string; _count: { revisions: number } }
export interface BudgetRevision { id: string; revNo: string; kind: 'SUPPLEMENTARY' | 'VIREMENT' | 'REDUCTION'; reason: string; effectiveDate: string; status: string; createdBy: string; approvedBy: string | null; rejectReason: string | null; createdAt: string; lines: { voteHeadId: string; amount: string }[] }
export interface BudgetDetail extends Omit<BudgetRow, 'lineCount' | 'original' | 'current' | '_count'> {
  companyId: string; notes: string | null;
  lines: { id: string; voteHeadId: string; original: string; revised: string; current: string; notes: string | null; voteHead: { code: string; name: string } }[];
  revisions: BudgetRevision[];
}
export interface BudgetFigures {
  original: string; revisions: string; current: string; preCommitted: string; committed: string; receivedNotInvoiced: string; actual: string; consumed: string; available: string;
  utilisation: string | null; allocated: string; fundedBalance: string;
}
export interface BudgetPosition {
  budget: { id: string; name: string; fiscalYear: number; status: string; startDate: string; endDate: string; currency: string };
  rows: (BudgetFigures & { voteHeadId: string; code: string; name: string; parentId: string | null; active: boolean; overBudget: boolean })[];
  totals: BudgetFigures;
  outsideBudget: { unmappedActual: string; unassignedCommitments: string; unassignedCount: number; unconvertedCount: number };
  bankCash: string; openExceptions: number;
}
export interface CommitmentRow {
  id: string; voteHeadId: string | null; source: 'REQUISITION' | 'PO_LINE'; documentNo: string; requisitionRef: string | null; poId: string | null; expenseKey: string | null; description: string; currency: string; commitDate: string;
  amount: string; relieved: string; released: string; receivedNotInvoiced: string; open: string; baseOpen: string | null; fxRate: string | null; fxRateDate: string | null; status: string; exception: string | null; exceptionAckAt: string | null; voteHead: { code: string; name: string } | null;
}
export interface CommitmentDetail extends CommitmentRow { entries: { id: string; kind: string; amount: string; reason: string | null; trigger: string; entryDate: string; createdAt: string }[] }
export interface VoteHeadDrill {
  budget: { id: string; name: string; fiscalYear: number; status: string };
  voteHead: VoteHead;
  figures: BudgetFigures | null;
  appropriation: { original: string; revisions: { revNo: string; kind: string; status: string; reason: string; amount: string; effectiveDate: string }[] };
  commitments: CommitmentRow[];
  actuals: { journal_id: string; journal_no: string | null; journal_date: string; source_entity_type: string | null; description: string; account_code: string; account_name: string; amount: string }[];
  allocations: { runNo: string; approvedAt: string; method: string; serviceLine: string | null; payerId: string | null; amount: string; note: string | null }[];
}
export interface AllocationRuleRow {
  id: string; voteHeadId: string; name: string; method: 'PERCENTAGE' | 'FIXED' | 'PRIORITY'; priority: number; pct: string | null; capAmount: string | null; payerId: string | null; serviceLine: string | null; facilityId: string | null;
  effectiveFrom: string; effectiveTo: string | null; active: boolean; voteHead: { code: string; name: string };
}
export interface AllocationRunRow { id: string; runNo: string; cutoff: string; status: string; totalSource: string; allocated: string; unallocated: string; createdBy: string; approvedBy: string | null; approvedAt: string | null; createdAt: string; _count: { sources: number } }
export interface AllocationRunDetail extends Omit<AllocationRunRow, '_count'> {
  byVoteHead: { voteHeadId: string; code: string; name: string; total: string; byMethod: Record<string, string> }[];
  slices: { facility: string; payer: string; serviceLine: string; receipts: string; clawbacks: string; count: number }[];
  manualLines: { id: string; voteHeadId: string; amount: string; note: string | null; voteHead?: { code: string; name: string } }[];
  lineCount: number;
}
export const EXCEPTION_LABEL: Record<string, string> = { OVER_BUDGET: 'Over budget', UNMAPPED: 'No vote head', NO_BUDGET: 'No approved budget', FOREIGN_CURRENCY: 'No exchange rate' };

// ── cash, bank & reconciliation ──
export interface BankAccountRow { id: string; accountId: string; code: string; name: string; kind: 'BANK' | 'MPESA' | 'CASH' | 'CARD'; bankName: string | null; branch: string | null; accountNoLast4: string | null; currency: string; facilityId: string | null; staleDays: number; active: boolean; account: { id: string; code: string; name: string } | null }
export interface CashPositionRow {
  id: string; code: string; name: string; kind: string; bankName: string | null; accountNoLast4: string | null; currency: string; active: boolean; account: { code: string; name: string } | null;
  glBalance: string; statement: { id: string; statementRef: string; periodTo: string; closingBalance: string } | null; lastReconciled: { id: string; asOfDate: string; statementBalance: string } | null;
  awaitingApproval: { id: string; asOfDate: string; difference: string } | null; unmatchedStatement: { count: number; amount: string }; openGl: { count: number; amount: string; oldest: string | null }; proposedMatches: number; draftEntries: number;
}
export interface CashPosition { asOf: string; accounts: CashPositionRow[]; totals: { currency: string; glBalance: string }[] }
export interface CashException { type: string; bankAccountId: string | null; bankAccount: string | null; count: number; amount: string | null; oldest: string | null; message: string }
export const CASH_EXCEPTION_LABEL: Record<string, string> = {
  STATEMENT_UNMATCHED: 'Unmatched statement lines',
  GL_STALE: 'Stale ledger items',
  PROPOSED_MATCH: 'Matches to confirm',
  DRAFT_ENTRY: 'Bank entries to approve',
  DRAFT_TRANSFER: 'Transfers to approve',
  CONTINUITY_GAP: 'Statement balance gap',
  RECON_OVERDUE: 'Reconciliation overdue',
  RECON_AWAITING_APPROVAL: 'Reconciliation to approve',
  NO_STATEMENT: 'No statement yet',
};
export interface StatementRow { id: string; bankAccountId: string; statementRef: string; format: string; fileName: string | null; periodFrom: string; periodTo: string; openingBalance: string; closingBalance: string; totalIn: string; totalOut: string; lineCount: number; continuityDiff: string | null; importedAt: string; bankAccount: { code: string; name: string }; matched: number; proposed: number; unmatched: number }
export interface StatementLine { id: string; lineNo: number; txnDate: string; amount: string; reference: string | null; description: string; counterparty: string | null; bankTxnId: string | null; balance: string | null; status: 'UNMATCHED' | 'PROPOSED' | 'MATCHED'; match?: { id: string; kind: string; status: string } | null }
export interface StatementDetail extends Omit<StatementRow, 'bankAccount' | 'matched' | 'proposed' | 'unmatched'> { bankAccount: BankAccountRow; lines: StatementLine[] }
export interface ImportResult { statement: StatementRow; duplicate: boolean; warnings: string[]; autoMatch: { confirmed: number; proposed: number; skipped: number; openStatementLines: number; bankEntriesDrafted: number } | null }
export interface WbGlLine { id: string; journalId: string; journalNo: string | null; date: string; amount: string; description: string; sourceEntityType: string | null; beforeStatements: boolean }
export interface WbProposal { id: string; kind: string; matchKey: string | null; clearedOn: string; total: string; statementLines: { id: string; txnDate: string; amount: string; reference: string | null; description: string }[]; glLines: { id: string; date: string; amount: string; journalNo: string | null; description: string }[] }
export interface Workbench { bankAccount: BankAccountRow; firstStatementFrom: string | null; lastApprovedAsOf: string | null; statementLines: StatementLine[]; glLines: WbGlLine[]; proposals: WbProposal[] }
export interface MatchRow extends Omit<WbProposal, 'total'> { status: string; statementTotal: string; glTotal: string; note: string | null; createdAt: string; closeReason: string | null }
export interface MatchRule { id: string; bankAccountId: string | null; name: string; kind: 'REFERENCE' | 'GROUP' | 'AMOUNT_DATE' | 'BANK_CHARGE'; priority: number; dateWindowDays: number; autoConfirm: boolean; keywords: string | null; offsetAccountId: string | null; active: boolean }
export interface RulesResponse { rules: MatchRule[]; defaultsInUse: boolean; defaults: { name: string; kind: string; dateWindowDays: number; autoConfirm: boolean; priority: number }[] }
export interface BankEntryRow { id: string; entryNo: string; entryDate: string; amount: string; description: string; status: string; ruleId: string | null; journalId: string | null; createdBy: string; rejectReason: string | null; offsetAccount: { code: string; name: string } | null; bankAccount: { id: string; code: string; name: string } | null; statementLines: { id: string; txnDate: string; reference: string | null; description: string; amount: string }[] }
export interface TransferRow { id: string; transferNo: string; transferDate: string; amount: string; toAmount: string | null; reference: string; description: string | null; status: string; journalId: string | null; createdBy: string; rejectReason: string | null; from: { code: string; name: string; currency: string } | null; to: { code: string; name: string; currency: string } | null }
export interface ReconItem { id: string; date: string; amount: string; ref: string | null; description: string }
export interface ReconFigures { statementBalance: string; glBalance: string; depositsInTransit: string; unpresentedPayments: string; unrecordedCredits: string; unrecordedDebits: string; adjustedBank: string; adjustedBook: string; difference: string }
export interface ReconPreview extends ReconFigures { asOfDate: string; statementRef: string; unclearedGl: ReconItem[]; unrecordedStatement: ReconItem[]; continuityGaps: { statementRef: string; difference: string }[] }
export interface BankReconRow extends ReconFigures { id: string; bankAccountId: string; asOfDate: string; status: 'SUBMITTED' | 'APPROVED' | 'REJECTED'; note: string | null; preparedBy: string; preparedAt: string; decidedBy: string | null; decidedAt: string | null; rejectReason: string | null; bankAccount: { code: string; name: string } | null }
export interface BankReconDetail extends Omit<BankReconRow, 'bankAccount'> { bankAccount: BankAccountRow; snapshot: { unclearedGl: ReconItem[]; unrecordedStatement: ReconItem[]; continuityGaps: { statementRef: string; difference: string }[] }; preparedByName: string | null; decidedByName: string | null; statement: { statementRef: string; periodFrom: string; periodTo: string } | null }
export interface RefundCandidate { id: string; reference: string; party: string; payerId: string | null; patientRef: string | null; receivedDate: string; currency: string; available: string }
export interface RefundRow { id: string; refundNo: string; amount: string; currency: string; reason: string; method: string; status: string; createdBy: string; bankReference: string | null; failureReason: string | null; createdAt: string; journalId: string | null; receipt: { reference: string; party: string; patientRef: string | null; amount: string } | null }

// ───────────── Payer files (remittance advices, claim status statements) ─────────────
export type PayerFileKind = 'REMITTANCE' | 'CLAIM_STATUS';
export interface PayerImportRow {
  id: string; importNo: string; kind: PayerFileKind; payerId: string; payer: { code: string; name: string }; fileName: string; format: 'CSV' | 'XLSX';
  status: 'DRAFT' | 'APPLIED' | 'REJECTED' | 'CANCELLED'; rowCount: number; errorCount: number; warningCount: number; totalPaid: string;
  createdBy: string; createdByName: string | null; createdAt: string; decidedBy: string | null; decidedByName: string | null; decidedAt: string | null; rejectReason: string | null;
  result: { remittances?: { id: string; reference: string; amount: string; currency: string }[]; claimsDecided?: number; statusChanges?: number; applied?: string; unapplied?: string; skipped?: number } | null;
}
export interface PayerImportLine {
  id: string; rowNo: number; paymentReference: string | null; paymentDate: string | null; currency: string | null; invoiceNumber: string | null; claimNumber: string | null; lineId: string | null;
  payerStatus: string | null; statusDate: string | null; claimedAmount: string | null; approvedAmount: string | null; rejectedAmount: string | null; paidAmount: string | null;
  reasonCode: string | null; reason: string | null; payerReference: string | null; check: 'OK' | 'WARNING' | 'ERROR'; message: string | null;
  invoiceId: string | null; claimId: string | null; claimStatus: string | null; expectedApplied: string | null; outcome: 'APPLIED' | 'PARTLY_APPLIED' | 'UNAPPLIED' | 'SKIPPED' | null; outcomeNote: string | null; remittanceId: string | null; appliedAmount: string | null;
}
export interface PayerImportDetail extends PayerImportRow { headerRow: number; mapping: Record<string, string>; ignored: string[]; remittances: { id: string; reference: string }[]; lines: PayerImportLine[] }

// ───────────── Files ─────────────
/** Fetch a file with the session token and hand it to the browser as a download (no new tab, no token in the URL). */
export async function downloadFile(path: string, fallbackName = 'download', init: { method?: string; body?: unknown } = {}) {
  const token = session.token();
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${API_URL}${path}`, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  if (res.status === 401 && token) session.signOut('expired');
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new ApiError(res.status, body?.code ?? String(res.status), body?.message ?? res.statusText);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ───────────── KPIs ─────────────
export type KpiRole = 'DEBT_MANAGER' | 'DEBT_OFFICER' | 'CLAIMS_MANAGER' | 'CLAIMS_OFFICER';
export const KPI_ROLE_LABEL: Record<KpiRole, string> = { DEBT_MANAGER: 'Debt manager', DEBT_OFFICER: 'Debt officer', CLAIMS_MANAGER: 'Claims manager', CLAIMS_OFFICER: 'Claims officer' };
export interface KpiDefinition {
  code: string; role: KpiRole; name: string; unit: 'PCT' | 'DAYS' | 'RATE' | 'AMOUNT'; direction: 'HIGHER' | 'LOWER'; source: 'COMPUTED' | 'MANUAL';
  numerator: string; denominator: string; exclusions: string; attribution: string; slaClock?: string; defaultTarget: string; defaultWeight: number;
}
export interface KpiCatalogue { roles: KpiRole[]; kpis: KpiDefinition[]; params: Record<string, number>; appealDays: number }
export interface KpiTarget { id: string; kpiCode: string; target: string; weight: number; cap: string }
export interface KpiTargetSet {
  id: string; companyId: string; role: KpiRole; facilityId: string | null; periodFrom: string; periodTo: string; name: string; status: 'DRAFT' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';
  params: Record<string, number>; fromDefaults: boolean; createdBy: string; createdAt: string; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null; targets: KpiTarget[];
}
export interface PersonRef { id: string; name: string; email: string }
export interface ScorecardRow {
  id: string; role: KpiRole; facilityId: string | null; periodFrom: string; periodTo: string; subjectUserId: string | null; subject: PersonRef | null; status: 'DRAFT' | 'PUBLISHED' | 'SUPERSEDED';
  totalScore: string | null; rating: string | null; preparedBy: string; publishedBy: string | null; publishedAt: string | null; appealUntil: string | null; computedAt: string; reviewNote: string | null; openAppeals: number; targetSetId: string;
}
export interface ScoreLine {
  id: string; kpiCode: string; numerator: string | null; denominator: string | null; excluded: number; actual: string | null; target: string; weight: number; cap: string; score: string | null;
  manual: boolean; adjusted: boolean; note: string | null; evidence: { sample?: { ref: string; value?: string; ok?: boolean; note?: string }[]; counts?: Record<string, unknown> }; definition: KpiDefinition;
}
export interface KpiAppeal {
  id: string; scorecardId: string; lineId: string; raisedBy: string; reason: string; proposedActual: string | null; status: 'OPEN' | 'ACCEPTED' | 'REJECTED';
  beforeActual: string | null; beforeScore: string | null; afterActual: string | null; afterScore: string | null; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null; createdAt: string;
  raisedByName?: string | null; decidedByName?: string | null;
}
export interface ScorecardDetail extends Omit<ScorecardRow, 'openAppeals'> {
  lines: ScoreLine[]; appeals: KpiAppeal[]; history: { occurredAt: string; actor: string; action: string; data: Record<string, unknown> }[]; people: Record<string, string>;
  targetSet: { id: string; name: string; params: Record<string, number>; fromDefaults: boolean; decidedBy: string | null; decidedAt: string | null };
}
export interface AppealRow extends KpiAppeal { kpiName: string; subject: string | null; line: { kpiCode: string; actual: string | null; target: string; score: string | null }; scorecard: { id: string; role: KpiRole; periodFrom: string; periodTo: string; subjectUserId: string | null; totalScore: string | null } }
export interface KpiPerson { id: string; name: string; email: string; roles: string[] }
export interface KpiAssignment { id: string; userId: string; role: string; facilityId: string | null; payerId: string | null; debtorType: string | null; patients: boolean; effectiveFrom: string; effectiveTo: string | null; user: PersonRef | null; payer: { id: string; code: string; name: string } | null }

// ───────────── Forecast & reports ─────────────
export interface ForecastWeek { week: number; from: string; to: string; inflows: Record<string, string>; outflows: Record<string, string>; totalIn: string; totalOut: string; net: string; opening: string; closing: string }
export interface ForecastItem { id: string; expectedOn: string; direction: 'IN' | 'OUT'; amount: string; currency: string; description: string; active: boolean; createdAt: string }
export interface CashForecast {
  asOf: string; currency: string; opening: string; closing: string; weeks: ForecastWeek[]; lowest: { week: number; closing: string }; bankAccounts: number;
  beyondHorizon: { inflows: Record<string, string>; outflows: Record<string, string>; totalIn: string; totalOut: string };
  assumptions: { lookbackDays: number; patientCollectionRate: string; payers: { payerId: string; avgDelayDays: number; rejectionRate: string; receipts: number }[]; projectedPayroll: { period: string; payDate: string; net: string; statutory: string }[] };
  overdueIncludedInWeek1: { inflows: string; outflows: string };
  excluded: { disputedReceivables: string; rejectionHaircut: string; patientHaircut: string; payablesOnHold: string };
  manualItems: ForecastItem[];
}
export const FORECAST_CATEGORY_LABEL: Record<string, string> = {
  AR_PAYERS: 'Payer receipts', AR_PATIENTS: 'Patient receipts', MANUAL_IN: 'Other receipts', AP_SUPPLIERS: 'Suppliers', PAYROLL_NET: 'Net pay', PAYROLL_PROJECTED: 'Net pay (estimate)',
  STATUTORY: 'Statutory deductions', STATUTORY_PROJECTED: 'Statutory (estimate)', DOCTORS: 'Doctors', REFUNDS: 'Refunds', MANUAL_OUT: 'Other payments',
};
export interface ClaimToCash {
  currency: string; from: string; to: string; cohort: string;
  stages: { key: string; label: string; amount: string; pctOfBilled: string | null }[];
  leakage: { notClaimed: string; rejected: string; credited: string; writtenOff: string; transferredToPatients: string; stillOpen: string };
  cycleDays: { invoiceToSubmission: number | null; submissionToAdjudication: number | null; invoiceToFirstCash: number | null };
  downstream: { allocatedToVoteHeads: string; allocatedNote: string; doctorShareEarned: string; doctorShareAccrued: string };
  byPayer: { payerId: string; code: string; name: string; type: string; claimable: boolean; invoices: number; billed: string; claimed: string; approved: string; rejected: string; collected: string; open: string; rejectionRate: string | null; collectionRate: string | null; daysToCash: number | null }[];
  direct: { billed: string; collected: string; open: string; note: string };
}
export interface ReportRunRow { id: string; scheduleId: string | null; name: string; sections: string[]; facilityId: string | null; asOf: string; format: 'PDF' | 'XLSX'; status: 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED'; fileName: string | null; sizeBytes: number | null; sha256: string | null; error: string | null; requestedBy: string; requestedByName: string | null; createdAt: string; finishedAt: string | null; purgedAt: string | null; schedule: { name: string } | null }
export interface ReportScheduleRow { id: string; name: string; sections: string[]; formats: string[]; facilityId: string | null; frequency: 'DAILY' | 'WEEKLY' | 'MONTHLY'; dayOfWeek: number | null; dayOfMonth: number | null; timeOfDay: string; timezone: string; recipients: string[]; recipientNames: string[]; active: boolean; ownerId: string; ownerName: string; nextRunAt: string; lastRunAt: string | null }

// ───────────── Data protection ─────────────
export type SubjectType = 'PATIENT' | 'EMPLOYEE' | 'DOCTOR';
export const SUBJECT_LABEL: Record<SubjectType, string> = { PATIENT: 'Patient', EMPLOYEE: 'Employee', DOCTOR: 'Doctor' };
export const REQUEST_KIND_LABEL: Record<string, string> = { ACCESS: 'Access', RECTIFICATION: 'Rectification', ERASURE: 'Erasure', OBJECTION: 'Objection' };
export interface PrivacyInventory {
  inventory: { subject: SubjectType | 'STAFF_USER'; data: string; where: string; source: string; purpose: string; protection: string }[];
  requestDueDays: Record<string, number>;
}
export interface RetentionPolicy { code: string; title: string; description: string; action: 'REDACT' | 'PURGE' | 'REVIEW'; clock: string; defaultDays: number; minDays: number; retainDays: number; active: boolean; isDefault: boolean; note: string | null; updatedAt: string | null; updatedBy: string | null }
export interface LegalHold { id: string; companyId: string | null; recordClass: string | null; reason: string; placedBy: string; placedAt: string; releasedBy: string | null; releasedAt: string | null; releaseNote: string | null; active: boolean; company: { code: string; name: string } | null; placedByName: string | null; releasedByName: string | null }
export interface RetentionClassResult { recordClass: string; action: string; retainDays: number; cutoff: string; eligible: number; affected: number; heldCompanies: string[]; skipped?: string }
export interface RetentionRun { id: string; dryRun: boolean; triggeredBy: string; triggeredByName: string | null; startedAt: string; finishedAt: string | null; error: string | null; results: { classes?: RetentionClassResult[]; legacyPayeeValuesSealed?: number } }
export interface AccessLogEntry { seq: string; occurredAt: string; actorId: string; actorName: string | null; companyId: string | null; action: 'VIEW' | 'EXPORT' | 'DECRYPT'; subjectType: SubjectType; subjectRef: string | null; resource: string; recordCount: number; purpose: string | null }
export interface AccessLogResult { entries: AccessLogEntry[]; total: number; last30Days: { actorId: string; actorName: string | null; action: string; accesses: number; records: number }[] }
export interface DataRequestRow {
  id: string; companyId: string; subjectType: SubjectType; subjectRef: string; kind: string; receivedOn: string; dueOn: string; channel: string | null; details: string | null;
  status: 'OPEN' | 'FULFILLED' | 'REJECTED'; createdBy: string; createdByName: string | null; createdAt: string; handledBy: string | null; handledByName: string | null; handledAt: string | null; responseNote: string | null; exportedAt: string | null; overdue: boolean; daysLeft: number;
}
export interface DataRequestDetail extends DataRequestRow { found: { name: string; records: number }[]; history: { action: string; actorName: string | null; occurredAt: string }[] }

// ───────────── Foreign exchange ─────────────
export const CURRENCIES = ['KES', 'USD', 'EUR', 'GBP', 'UGX', 'TZS'] as const;
export interface FxRateRow { id: string; currency: string; rateDate: string; rate: string; source: string; status: 'DRAFT' | 'APPROVED' | 'SUPERSEDED' | 'REJECTED'; createdBy: string; createdAt: string; decidedBy: string | null; decidedAt: string | null; rejectReason: string | null }
export interface FxLatest { baseCurrency: string; maxAgeDays: number; rates: { currency: string; rateDate: string; rate: string }[] }
export interface FxExposureLine { accountId: string; accountCode: string; accountName: string; controlType: string; currency: string; foreignBalance: string; bookBase: string; rate: string; rateDate: string; revaluedBase: string; difference: string }
export interface FxExposure { asOf: string; baseCurrency: string; lines: FxExposureLine[]; currencies: { currency: string; rate: string | null; rateDate: string | null; difference: string | null }[]; netDifference: string | null }
export interface FxRevaluationRow { id: string; revaluationNo: string; asOfDate: string; reversalDate: string; status: 'DRAFT' | 'POSTED' | 'REJECTED' | 'CANCELLED'; netDifference: string; journalId: string | null; reversalJournalId: string | null; createdBy: string; createdAt: string; decidedBy: string | null; decidedAt: string | null; rejectReason: string | null; _count?: { lines: number } }
export interface FxRevaluationDetail extends FxRevaluationRow {
  lines: { id: string; accountId: string; currency: string; foreignBalance: string; bookBase: string; rate: string; revaluedBase: string; difference: string; account: { code: string; name: string } | null }[];
  journal: { id: string; journalNo: string | null; journalDate: string } | null;
  reversalJournal: { id: string; journalNo: string | null; journalDate: string } | null;
}

// ── Users and access (Increment 14) ──
export interface AccessGrant { id: string; role: string; companyId: string | null; facilityId: string | null; grantedAt: string | null; accessRequestId?: string | null }
export interface AccessUserRow { id: string; email: string; username: string | null; displayName: string; passwordSetAt: string | null; passwordExpiresAt: string | null; active: boolean; createdAt: string; lastSignInAt: string | null; disabledAt: string | null; disabledReason: string | null; linked: boolean; roles: AccessGrant[]; openSessions: number; pendingRequests: number }
export interface PersonRef { id: string; displayName: string; email: string }
export interface AccessConflict { roles: [string, string]; companyId: string | null; reason: string }
export interface AccessRequestRow {
  id: string; userId: string; kind: 'GRANT' | 'REVOKE' | 'ENABLE' | 'PASSWORD'; role: string | null; companyId: string | null; facilityId: string | null; justification: string; conflicts: AccessConflict[];
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED'; requestedBy: string; requestedAt: string; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null;
  user: PersonRef | null; requester: PersonRef | null; decider: PersonRef | null;
}
export interface AccessUserDetail extends Omit<AccessUserRow, 'openSessions' | 'pendingRequests'> {
  requests: AccessRequestRow[];
  sessions: { id: string; createdAt: string; expiresAt: string; revokedAt: string | null; revokedReason: string | null }[];
}
export interface AccessCatalogue { roles: { role: string; label: string; permissions: string[] }[]; conflicts: { roles: [string, string]; reason: string }[] }

// ── Month-end close (Increment 18) ──
export interface CloseRow { ref: string; label: string; amount?: string | null; currency?: string | null; note?: string | null }
export interface CloseSignoff { id: string; itemCode: string; summary: string; reason: string; signedBy: string; signedAt: string; revokedBy: string | null; revokedAt: string | null }
export interface CloseItem { code: string; title: string; description: string; link: string; status: 'PASS' | 'EXCEPTION' | 'SIGNED_OFF'; summary: string; count: number; rows: CloseRow[]; signoff: CloseSignoff | null; lapsedSignoff: CloseSignoff | null }
export interface CloseChecklist {
  period: { id: string; code: string; startDate: string; endDate: string; status: Period['status'] };
  ready: boolean; passed: number; signedOff: number; exceptions: number; items: CloseItem[]; history: CloseSignoff[]; checkedAt: string;
}
export interface AccrualPreviewLine {
  poId: string; poLineId: string; poNumber: string; lineRef: string; supplierId: string; supplierName: string; facilityId: string; accountId: string; accountCode: string; expenseKey: string;
  description: string; currency: string; qtyReceived: string; qtyInvoiced: string; qtyAccrued: string; unitPrice: string; amount: string; fxRate: string; baseAmount: string;
}
export interface AccrualPreview { period: { id: string; code: string; status: string }; asOf: string; reversalDate: string; lines: AccrualPreviewLine[]; problems: string[]; totalBase: string | null }
export interface AccrualRunRow { id: string; runNo: string; periodId: string; periodCode: string | null; asOfDate: string; reversalDate: string; status: 'DRAFT' | 'POSTED' | 'REJECTED' | 'CANCELLED'; totalBase: string; note: string | null; createdBy: string; createdAt: string; decidedBy: string | null; decidedAt: string | null; rejectReason: string | null; journalId: string | null; reversalJournalId: string | null; _count?: { lines: number } }
export interface AccrualRunDetail extends AccrualRunRow {
  lines: { id: string; poNumber: string; lineRef: string; description: string; currency: string; qtyReceived: string; qtyInvoiced: string; qtyAccrued: string; unitPrice: string; amount: string; baseAmount: string; supplier: { code: string; name: string } | null; account: { code: string; name: string } | null }[];
  journal: { id: string; journalNo: string | null; journalDate: string } | null;
  reversalJournal: { id: string; journalNo: string | null; journalDate: string } | null;
}
export interface StatementFigures { current: string; comparative: string; variance: string }
export interface StatementRow extends StatementFigures { accountId: string; code: string; name: string }
export interface StatementSection { type: string; title: string; rows: StatementRow[]; total: StatementFigures }
export interface IncomeStatement { companyName: string; currency: string; facility: { id: string; name: string } | null; periodCode: string | null; from: string; to: string; compareFrom: string; compareTo: string; sections: StatementSection[]; surplus: StatementFigures }
export interface BalanceSheet { companyName: string; currency: string; asOf: string; compareAsOf: string; sections: StatementSection[]; totalAssets: StatementFigures; totalLiabilitiesAndEquity: StatementFigures; balanced: boolean; difference: string }

// ── fixed assets ──
export type AssetStatus = 'DRAFT' | 'ACTIVE' | 'FULLY_DEPRECIATED' | 'DISPOSED' | 'REJECTED' | 'CANCELLED';
export interface AssetCategoryRow {
  id: string; code: string; name: string; method: 'STRAIGHT_LINE' | 'REDUCING_BALANCE'; usefulLifeMonths: number; annualRate: string | null; active: boolean; assets: number;
  costAccountId: string; accumAccountId: string; expenseAccountId: string;
  costAccount: { code: string; name: string } | null; accumAccount: { code: string; name: string } | null; expenseAccount: { code: string; name: string } | null;
}
export interface AssetRow {
  id: string; assetNo: string; description: string; tagNo: string | null; serialNo: string | null; source: 'AP_INVOICE' | 'RECLASS' | 'OPENING'; status: AssetStatus;
  categoryId: string; facilityId: string; category: { code: string; name: string } | null; facility: { code: string; name: string } | null;
  inServiceDate: string; postingDate: string; cost: string; residualValue: string; method: string; usefulLifeMonths: number; annualRate: string | null;
  openingAccumulated: string; accumulatedDepreciation: string; netBookValue: string; depreciatedTo: string | null; disposedOn: string | null;
  createdBy: string; decidedBy: string | null; rejectReason: string | null; journalId: string | null; apInvoiceId: string | null; apInvoiceLineNo: number | null; note: string | null;
}
export interface AssetDisposalRow { id: string; assetId: string; disposalNo: string; disposalDate: string; proceeds: string; bankMappingKey: string | null; reason: string; status: 'DRAFT' | 'POSTED' | 'REJECTED' | 'CANCELLED'; gainLoss: string | null; costAtDisposal: string | null; accumulatedAtDisposal: string | null; journalId: string | null; journalNo?: string | null; createdBy: string; rejectReason: string | null; asset?: { assetNo: string; description: string } | null }
export interface AssetDetail extends AssetRow {
  sourceAccount: { code: string; name: string } | null;
  invoice: { id: string; invoiceNumber: string; invoiceDate: string } | null;
  journalNo: string | null;
  depreciation: { id: string; runId: string; runNo: string; fromDate: string; toDate: string; amount: string; facility: string | null }[];
  disposals: AssetDisposalRow[];
  transfers: { id: string; transferDate: string; reason: string; cost: string; accumulated: string; journalId: string; journalNo: string | null; from: { code: string } | null; to: { code: string } | null }[];
  schedule: { month: string; from: string; to: string; amount: string; accumulatedAfter: string }[];
}
export interface AssetCandidate { apInvoiceId: string; invoiceNumber: string; invoiceDate: string; supplierName: string; facilityId: string; lineNo: number; description: string; accountId: string; accountCode: string; accountName: string; amount: string; capitalised: string; remaining: string }
export interface DepreciationDueLine { assetId: string; assetNo: string; description: string; facilityId: string; facility: string; category: string; fromDate: string; toDate: string; months: number; accumulatedBefore: string; amount: string }
export interface DepreciationPreview { period: { id: string; code: string; status: string }; asOf: string; lines: DepreciationDueLine[]; totalBase: string }
export interface DepreciationRunRow { id: string; runNo: string; periodId: string; periodCode: string | null; asOfDate: string; status: 'DRAFT' | 'POSTED' | 'REJECTED' | 'CANCELLED'; totalBase: string; assets: number; createdBy: string; rejectReason: string | null; journalId: string | null }
export interface DepreciationRunDetail extends DepreciationRunRow {
  journal: { id: string; journalNo: string | null; journalDate: string } | null;
  lines: { id: string; assetId: string; assetNo: string; description: string; category: string; facility: string; fromDate: string; toDate: string; amount: string }[];
}
export interface AssetRegister { asOf: string; rows: { id: string; assetNo: string; description: string; tagNo: string | null; categoryCode: string; category: string; facility: string; inServiceDate: string; cost: string; accumulated: string; netBookValue: string; status: string }[]; totals: { cost: string; accumulated: string; netBookValue: string } }
export interface AssetReconRow { accountId: string; code: string; name: string; kind: 'COST' | 'ACCUMULATED'; glBalance: string; registerBalance: string; difference: string }

// ── finance operations KPI register (Increment 21) ──
export type FopRag = 'GREEN' | 'AMBER' | 'RED' | 'NO_TARGET' | 'NO_DATA';
export interface FopDefinition {
  code: string; ref: string; area: number; name: string; unit: 'PCT' | 'HOURS' | 'DAYS' | 'BUSINESS_DAYS' | 'WORKING_DAYS'; direction: 'HIGHER' | 'LOWER';
  formula: string; numerator: string; denominator: string; exclusions: string; frequencies: string[]; defaultTarget: string; defaultAmber: string;
  ownerTitle: string; ownerRole: string; ownerRoleLabel: string; detailPermission: string; facilityScoped: boolean;
  source: { status: 'COMPUTED' | 'AWAITING'; system: string; increment?: number; note: string };
}
export interface FopRow { ref: string; label?: string; value?: string; ok?: boolean; note?: string }
export interface FopResult {
  kpiCode: string; frequency: string; periodKey: string; periodStart: string; periodEnd: string; scope: string; status: 'COMPUTED' | 'NO_DATA' | 'AWAITING';
  frozen: boolean; frozenAt: string | null; numerator: string | null; denominator: string | null; value: string | null; target: string | null; amber: string | null;
  targetId: string | null; rag: FopRag; ownerUserId: string | null; ownerName?: string | null; note: string | null; counts: Record<string, string | number>; rows?: FopRow[];
}
export interface FopCatalogue { areas: { area: number; name: string }[]; kpis: FopDefinition[]; freezeAfterDays: Record<string, number> }
export interface FopRegisterLine {
  definition: FopDefinition; frequency: string; applies: boolean; owner: { userId: string; since: string; name: string | null } | null;
  current: FopResult | null; previous: FopResult | null; pendingTargets: number; trend: { periodKey: string; value: string | null; rag: FopRag | null }[];
}
export interface FopOwner { id: string; companyId: string; facilityId: string | null; kpiCode: string; userId: string; name?: string | null; effectiveFrom: string; effectiveTo: string | null; assignedBy: string; assignedByName?: string | null }
export interface FopTarget {
  id: string; companyId: string; facilityId: string | null; kpiCode: string; target: string; amber: string; effectiveFrom: string; status: 'DRAFT' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';
  note: string | null; proposedBy: string; proposedByName: string | null; proposedAt: string; decidedBy: string | null; decidedByName: string | null; decidedAt: string | null; decisionNote: string | null;
}
export interface FopDetail {
  definition: FopDefinition; result: FopResult; owners: FopOwner[]; targets: FopTarget[];
  history: { periodKey: string; periodEnd: string; value: string | null; target: string | null; rag: FopRag | null; frozen: boolean }[];
}
export const FOP_UNIT_SUFFIX: Record<FopDefinition['unit'], string> = { PCT: '%', HOURS: ' h', DAYS: ' days', BUSINESS_DAYS: ' business days', WORKING_DAYS: ' working days' };
export const fopValue = (v: string | null | undefined, unit: FopDefinition['unit']) => (v === null || v === undefined ? '—' : `${Number(v).toLocaleString('en-US', { maximumFractionDigits: unit === 'PCT' ? 2 : 1 })}${FOP_UNIT_SUFFIX[unit]}`);

// ───────────── Credit control ─────────────
export type CreditStatus = 'ACTIVE' | 'WATCH' | 'SUSPENDED';
export interface CreditSettings { watchUtilisationPct: string; watchOverdueDays: number; suspendOverdueDays: number; writeOffSecondApprovalAbove: string; isDefault?: boolean; updatedAt?: string | null }
export interface CreditAccountView {
  id: string; payerId: string; currency: string; creditLimit: string | null; reviewDate: string | null; assessment: string | null;
  contactName: string | null; contactEmail: string | null; postalAddress: string | null; unbilledWip: string; unbilledWipAsOf: string | null;
  status: CreditStatus; statusReason: string; statusSince: string; exposure: string; oldestDaysPastDue: number; evaluatedAt: string | null; utilisationPct: string | null;
}
export interface CreditAccountRow extends CreditAccountView { payer: Payer & { id: string }; pendingReviews: number; reviewOverdue: boolean }
export interface CreditReview { id: string; payerId: string; creditLimit: string; reviewDate: string; assessment: string; status: string; proposedBy: string; proposedAt: string; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null; proposedByName: string | null; decidedByName: string | null; payer?: PayerRef | null }
export interface LetterRow { id: string; letterNo: string; payerId: string; step: number; ruleCode: string; currency: string; totalOverdue: string; subject?: string; channel: 'EMAIL' | 'PRINT'; toEmail: string | null; status: string; attempts?: number; lastError: string | null; sentAt: string | null; printedAt: string | null; createdAt: string; payer?: PayerRef | null; itemCount?: number }
export interface LetterDetail extends LetterRow { subject: string; body: string; payer: PayerRef; template: { code: string; name: string; version: number }; items: { id: string; itemId: string; step: number; daysPastDue: number; openAmount: string }[] }
export interface PlanInstalment { id: string; seq: number; dueDate: string; amount: string }
export interface PaymentPlan { id: string; planNo: string; party: Party; payerId: string | null; patientRef: string | null; currency: string; total: string; status: string; note: string | null; collected: string; shortBy: string; proposedBy: string; proposedAt: string; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null; instalments: PlanInstalment[]; payer?: PayerRef | null; proposedByName?: string | null; decidedByName?: string | null; nextDue?: PlanInstalment | null }
export interface CreditAccountDetail { payer: Payer & { id: string }; account: CreditAccountView; reviews: CreditReview[]; letters: LetterRow[]; plans: PaymentPlan[] }
export interface TemplateVersion { id: string; version: number; subject: string; body: string; reason: string; createdBy: string; createdAt: string; createdByName: string | null }
export interface LetterTemplateRow { id: string; code: string; name: string; currentVersion: number; current: TemplateVersion | null; versions: TemplateVersion[] }
export interface DunningRule { step: number; code: string; name: string; daysOverdue: number; templateCode: string; active: boolean }
export interface DunningRunResult { asOf: string; letters: { id: string; letterNo: string; payerCode: string; ruleCode: string; items: number; channel: string }[]; pausedPayers: string[]; steps: number }
export const CREDIT_STATUS_LABEL: Record<CreditStatus, string> = { ACTIVE: 'Active', WATCH: 'On watch', SUSPENDED: 'Suspended' };
export const LETTER_STEP_LABEL: Record<string, string> = { STATEMENT: 'Statement', LETTER_1: 'First reminder', LETTER_2: 'Second reminder', LEGAL: 'Legal referral' };
export const letterStep = (code: string) => LETTER_STEP_LABEL[code] ?? code.replace(/_/g, ' ').toLowerCase();

// ───────────── Treasury and cash ─────────────
export type RuleSource = 'FACILITY' | 'COMPANY' | 'DEFAULT';
export interface Ref3 { id: string; code: string; name: string }
export interface RuleVersionRow { id: string; key: string; facilityId: string | null; facility: Ref3 | null; value: string; effectiveFrom: string; reason: string; status: 'DRAFT' | 'APPROVED' | 'REJECTED' | 'CANCELLED'; proposedBy: string; proposedAt: string; proposedByName: string | null; decidedBy: string | null; decidedAt: string | null; decidedByName: string | null; decisionNote: string | null }
export interface ResolvedRuleView { key: string; value: string; source: RuleSource; effectiveFrom: string | null }
export interface PolicyRuleRow { key: string; name: string; help: string; unit: 'AMOUNT' | 'COUNT'; scope: 'COMPANY' | 'FACILITY'; default: string; min: string; max: string; current: ResolvedRuleView; facilityValues: (ResolvedRuleView & { facility: Ref3 })[]; versions: RuleVersionRow[] }
export interface RulesTable { facilities: Ref3[]; rules: PolicyRuleRow[] }
export interface ReleaseStatus { needed: number; threshold: string; amountBase: string; awaitingSecond: boolean; signatures: { userId: string; name: string | null; at: string }[] }
export interface ForecastWeekSummary { week: number; from: string; to: string; totalIn: string; totalOut: string; closing: string }
export interface Liquidity {
  asOf: string; currency: string; cash: string; horizonWeeks: number; committedOut: string; expectedIn: string; runwayDays: number | null;
  accounts: { id: string; code: string; name: string; kind: string; currency: string; facility: string | null; balance: string }[];
  byCurrency: { currency: string; balance: string; accounts: number }[];
  committedByCategory: Record<string, string>; lowest: { week: number; closing: string }; weeks: ForecastWeekSummary[];
  awaitingRelease: { kind: 'SUPPLIERS' | 'SALARIES'; id: string; runNo: string; date: string; currency: string; amount: string }[];
}
export interface AccuracyWeek { asOf: string; weekEnd: string; forecast: string; actual: string | null; difference: string | null; accuracy: string | null }
export interface ForecastAccuracy { currency: string; weeks: AccuracyWeek[]; months: { month: string; weeks: number; absError: string; actual: string; accuracy: string | null }[] }
export interface ForecastSnapshotRow { id: string; asOf: string; currency: string; opening: string; week1Closing: string; closing: string; kind: 'SCHEDULED' | 'MANUAL' | 'BACKDATED'; createdAt: string }
export type PriorityCategory = 'STATUTORY' | 'PAYROLL_NET' | 'DOCTORS' | 'AP_SUPPLIERS';
export interface PlannedPayment { category: PriorityCategory; ref: string; payee: string; dueDate: string; amount: string; rank: number; cumulative: string; fits: boolean }
export interface PaymentPriority { from: string; to: string; currency: string; cash: string; expectedReceipts: string; available: string; totalDue: string; fitsTotal: string; shortfall: string; byCategory: { category: PriorityCategory; label: string; count: number; amount: string; fits: string }[]; payments: PlannedPayment[] }
export interface PayablesPack {
  asOf: string;
  exceptions: { id: string; invoiceId: string; invoiceNumber: string; supplier: string; type: string; message: string; currency: string; total: string; raisedOn: string; ageDays: number }[];
  onHold: { id: string; invoiceNumber: string; supplier: string; state: string; currency: string; open: string; dueDate: string }[];
  receivedNotInvoiced: { poNumber: string; lineRef: string; supplier: string; description: string; qtyReceived: string; qtyInvoiced: string; currency: string; amount: string; baseAmount: string }[];
}
export interface PettyFloatRow { id: string; code: string; name: string; status: string; currency: string; facility: Ref3 | null; custodianId: string; custodianName: string | null; imprest: string; paidOut: string; pending: string; inBox: string; available: string; pendingVouchers: number; lastCount: { countedAt: string; counted: string; difference: string } | null }
export interface PettyVoucher { id: string; voucherNo: string; voucherDate: string; payee: string; description: string; amount: string; status: string; account: { code: string; name: string } | null; createdByName: string | null; approvedByName: string | null; decisionNote: string | null; replenishmentId: string | null }
export interface PettyReplenishment { id: string; replenishmentNo: string; total: string; status: string; createdBy: string; createdByName: string | null; decidedByName: string | null; decisionNote: string | null; journalId: string | null; createdAt: string }
export interface PettyCount { id: string; countedAt: string; counted: string; expected: string; difference: string; witnessName: string | null; note: string | null; countedByName: string | null; denominations: Record<string, number> }
export interface PettyFloatDetail {
  id: string; companyId: string; code: string; name: string; status: string; currency: string; imprest: string; custodianId: string; custodianName: string | null; createdBy: string; createdByName: string | null; approvedByName: string | null; decisionNote: string | null;
  facility: Ref3; account: { code: string; name: string } | null; bankMappingKey: string;
  position: { imprest: string; paidOut: string; pending: string; inBox: string; available: string }; limits: { voucherMax: string; approvalAbove: string };
  vouchers: PettyVoucher[]; replenishments: PettyReplenishment[]; counts: PettyCount[];
}
export interface CashierTender { tender: 'CASH' | 'MPESA' | 'CARD'; expected: string; counted: string; receipts: number | null; inFinTrack: string; drawerDifference: string; drawer: 'SHORT' | 'OVER' | 'OK'; receiptsDifference: string; receiptsCheck: 'SHORT' | 'OVER' | 'OK' }
export interface CashierSessionRow { id: string; sessionId: string; facility: Ref3 | null; cashierRef: string; cashierName: string | null; tillRef: string | null; businessDate: string; closedAt: string; currency: string; version: number; tolerance: string; tenders: CashierTender[]; shortage: string; overage: string; status: 'BALANCED' | 'EXCEPTION'; reviewedAt: string | null; reviewedByName: string | null; reviewNote: string | null }
export interface TillRow { facility: Ref3 | null; day: string; tender: string; sessions: number; counted: string; receipts: string; statement: string | null; statementDifference: string | null; check: 'SHORT' | 'OVER' | 'OK' | 'NO_STATEMENT' }

// ───────────── Governance (increment 24) ─────────────
export interface DocFileRow {
  id: string; fileName: string; contentType: string; sizeBytes: number; sha256: string; retainUntil: string; uploadedBy: string; uploadedAt: string;
  removedAt: string | null; removedBy: string | null; removeReason: string | null; canRemove: boolean;
}
export interface DocList { canAdd: boolean; why: string | null; files: DocFileRow[] }
export type ReconState = 'NOT_IN_REGISTER' | 'NOT_STARTED' | 'NOT_DUE' | 'DRAFT' | 'PREPARED' | 'REVIEWED' | 'STALE';
export interface Person { id: string; name: string | null }
export interface ReconRow {
  registerId: string | null; accountId: string; code: string; name: string; type: string; frequency: string | null; due: boolean;
  preparer: Person | null; reviewer: Person | null; ledgerBalance: string; state: ReconState; reconciliationId: string | null; unexplained: string | null;
}
export interface ReconPeriod { period: { id: string; code: string; endDate: string; status: string }; summary: { due: number; reviewed: number; waiting: number; notInRegister: number }; rows: ReconRow[] }
export interface ReconRegister {
  canManage: boolean;
  accounts: { accountId: string; code: string; name: string; type: string; controlType: string; accountActive: boolean; balance: string; entry: { id: string; frequency: string; active: boolean; note: string | null; preparer: Person; reviewer: Person } | null }[];
  people: Person[];
}
export interface ReconDetail {
  id: string; companyId: string; status: 'DRAFT' | 'PREPARED' | 'REVIEWED'; state: ReconState;
  period: { id: string; code: string; endDate: string; status: string }; account: { id: string; code: string; name: string; type: string; controlType: string }; asOf: string;
  ledgerBalance: string; liveLedgerBalance: string; supportingBalance: string | null; supportingSource: string | null; unexplained: string | null;
  items: { id: string; description: string; reference: string | null; amount: string; itemDate: string | null; auto: boolean; createdBy: string | null }[];
  preparer: Person; reviewer: Person; preparedBy: string | null; preparedAt: string | null; reviewedBy: string | null; reviewedAt: string | null;
  reviewNote: string | null; returnNote: string | null; documents: number; can: { edit: boolean; review: boolean; reopen: boolean };
}
export interface CashFlowLineRow { accountId: string | null; code: string; name: string; amount: string }
export interface CashFlowFigures {
  surplus: string; operating: { adjustments: CashFlowLineRow[]; workingCapital: CashFlowLineRow[]; total: string }; investing: { lines: CashFlowLineRow[]; total: string }; financing: { lines: CashFlowLineRow[]; total: string };
  netChange: string; fxEffect: string; openingCash: string; closingCash: string; difference: string;
}
export interface CashFlowStatement { companyName: string; currency: string; periodCode: string | null; from: string; to: string; compareFrom: string; compareTo: string; current: CashFlowFigures; comparative: CashFlowFigures; ties: boolean }
export interface CashFlowClassRow { accountId: string; code: string; name: string; type: string; controlType: string; set: string | null; derived: string; cls: string }
export type DueState = 'UPCOMING' | 'DUE_SOON' | 'OVERDUE' | 'SUBMITTED_ON_TIME' | 'SUBMITTED_LATE' | 'NOT_APPLICABLE';
export interface DueItemRow {
  id: string; obligationId: string; code: string; name: string; kind: string; authority: string; periodLabel: string; periodStart: string; periodEnd: string; dueDate: string;
  instalment: number | null; amount: string | null; owner: string | null; ownerRole: string | null; submittedOn: string | null; submittedBy: string | null; reference: string | null;
  note: string | null; notApplicable: boolean; state: DueState; documents: number;
}
export interface ComplianceCalendar { from: string; to: string; canManage: boolean; canAdmin: boolean; summary: { due: number; onTime: number; pct: string | null; overdue: number; dueSoon: number }; items: DueItemRow[] }
export interface ObligationRow {
  id: string; code: string; name: string; kind: string; authority: string; frequency: string; dueDay: number; dueMonthsAfter: number; annualAmount: string | null;
  ownerRole: string | null; ownerUserId: string | null; ownerName: string | null; active: boolean; note: string | null;
}
export interface ObligationList { canAdmin: boolean; obligations: ObligationRow[]; standard: { code: string; name: string; authority: string; frequency: string; dueDay: number }[] }
export interface LicenceRow {
  id: string; name: string; authority: string; licenceNo: string | null; facility: { id: string; code: string; name: string } | null; expiryDate: string; reminderDays: number; active: boolean;
  owner: Person | null; documents: number; state: 'VALID' | 'RENEWAL_DUE' | 'EXPIRED'; remindOn: string; daysLeft: number;
  renewals: { previousExpiry: string; newExpiry: string; reference: string | null; renewedBy: string | null; renewedAt: string }[];
}
export interface LicenceList { canManage: boolean; licences: LicenceRow[]; people: Person[] }

/** A file picked in the browser, as base64 for the JSON upload endpoints. */
export async function fileToBase64(f: File): Promise<string> {
  const bytes = new Uint8Array(await f.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ───────────── Tariff governance (Increment 25) ─────────────

export interface TariffServiceRow {
  id: string; code: string; name: string; category: string; departmentCode: string | null; active: boolean; source: string;
  cashPrice: string | null; priceCount: number; priced: boolean; next: { effectiveFrom: string; unitPrice: string | null; payer: PayerRef | null } | null;
}
export interface TariffServiceList { canManage: boolean; currency: string; services: TariffServiceRow[] }
export interface TariffServiceDetail {
  id: string; code: string; name: string; category: string; departmentCode: string | null; active: boolean; source: string;
  components: { serviceCode: string; quantity: string }[];
  prices: { payer: PayerRef | null; schemeCode: string | null; current: { unitPrice: string; currency: string; effectiveFrom: string } | null; history: { unitPrice: string | null; currency: string; effectiveFrom: string; source: 'FINTRACK' | 'CLINITRACK'; requestNo: string | null; inForce: boolean; future: boolean }[] }[];
}
export interface ItemCostList { canManage: boolean; items: { itemCode: string; name: string; unit: string; unitCost: string; effectiveFrom: string; source: string; versions: number }[] }
export interface StaffRateRow { id: string; cadre: string; name: string; hourlyRate: string; effectiveFrom: string; status: 'PROPOSED' | 'APPROVED' | 'REJECTED'; inForce: boolean; proposedBy: string; proposedAt: string; decidedBy: string | null; decidedAt: string | null; canDecide: boolean }
export interface StaffRateList { canManage: boolean; canApprove: boolean; rates: StaffRateRow[] }
export type TariffChangeStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN';
export type CliniTrackAnswer = 'PENDING' | 'ACCEPTED' | 'REFUSED' | null;
export interface TariffChangeRow {
  clinitrackStatus: CliniTrackAnswer;
  id: string; requestNo: string; title: string; status: TariffChangeStatus; currency: string; effectiveFrom: string; appliedFrom: string | null; lines: number; approvals: number; approvalsRequired: number | null;
  requestedBy: string; createdAt: string; submittedAt: string | null; decidedAt: string | null; publishedAt: string | null; awaitingMe: boolean;
}
export interface TariffChangeList { canManage: boolean; canApprove: boolean; requests: TariffChangeRow[] }
export interface TariffCostRow { id: string; kind: 'ITEM' | 'STAFF' | 'OTHER'; ref: string; description: string; quantity: string; unitCost: string; cost: string }
export interface TariffChangeLine {
  id: string; serviceId: string; serviceCode: string; serviceName: string; category: string; payer: PayerRef | null; schemeCode: string | null;
  currentPrice: string | null; proposedPrice: string; change: string | null; changePct: string | null; note: string | null; costs: TariffCostRow[]; directCost: string; margin: string; marginPct: string | null;
}
export interface TariffChangeDetail {
  clinitrackStatus: CliniTrackAnswer; clinitrackNote: string | null; canResend: boolean;
  id: string; companyId: string; requestNo: string; title: string; reason: string; currency: string; status: TariffChangeStatus; effectiveFrom: string; appliedFrom: string | null; reviewId: string | null;
  requestedBy: string; createdAt: string; submittedAt: string | null; decidedAt: string | null; publishedAt: string | null; returnNote: string | null;
  approvalsRequired: number; approvalsSoFar: number; approvals: { name: string; decision: 'APPROVE' | 'REJECT'; note: string | null; decidedAt: string }[];
  lines: TariffChangeLine[]; payers: Required<PayerRef>[];
  canEdit: boolean; canSubmit: boolean; canWithdraw: boolean; canDecide: boolean; whyNotDecide: string | null;
}
export type TariffReviewState = 'UPCOMING' | 'DUE' | 'OVERDUE' | 'DONE_ON_TIME' | 'DONE_LATE';
export interface TariffReviewRow { id: string; dueDate: string; completedOn: string | null; completedBy: string | null; outcome: string | null; notes: string | null; state: TariffReviewState; requests: { id: string; requestNo: string; status: TariffChangeStatus }[] }
export interface TariffSchedule { id: string; departmentCode: string; name: string; frequency: 'QUARTERLY' | 'HALF_YEARLY' | 'ANNUAL'; firstDue: string; active: boolean; owner: { id: string; name: string } | null; reviews: TariffReviewRow[] }
export interface TariffReviewList { year: string; canManage: boolean; summary: { scheduled: number; dueSoFar: number; done: number; onTime: number; overdue: number; dueSoon: number }; schedules: TariffSchedule[] }
export type PriceCheckResult = 'ABOVE_TARIFF' | 'BELOW_TARIFF' | 'NO_TARIFF' | 'UNKNOWN_SERVICE';
export interface TariffExceptionRow {
  id: string; invoiceId: string; invoiceNumber: string; invoiceDate: string; facility: string | null; serviceCode: string; serviceName: string | null; payer: PayerRef | null; schemeCode: string | null;
  quantity: string; billedPrice: string; tariffPrice: string | null; difference: string | null; lineDifference: string | null; result: PriceCheckResult; status: 'OPEN' | 'CORRECTED' | 'ACCEPTED';
  createdAt: string; resolvedBy: string | null; resolvedAt: string | null; resolution: string | null;
}
export interface TariffExceptionList { canManage: boolean; summary: { open: number; above: number; below: number; noTariff: number; netDifference: string }; exceptions: TariffExceptionRow[] }

// ───────────── Increment 26: data feeds ─────────────
export interface UnbilledFigures { rendered: number; billed: number; completeness: string | null; renderedValue: string; billedValue: string; gap: string }
export interface UnbilledItemRow {
  id: string; itemRef: string; facility: string | null; departmentCode: string; department: string | null; encounterRef: string | null; serviceCode: string | null; description: string;
  renderedAt: string; value: string; currency: string; status: 'OPEN' | 'CLEARED'; firstSeenOn: string; lastSeenOn: string; clearedOn: string | null; ageDays: number; needsNote: boolean;
  rootCause: string | null; note: string | null; notedBy: string | null; notedAt: string | null;
}
export interface UnbilledReport {
  from: string; to: string; noteAfterDays: number; canNote: boolean;
  summary: UnbilledFigures & { days: number; openItems: number; openValue: string; needingNote: number; clearedInRange: number };
  departments: (UnbilledFigures & { code: string; name: string | null; openItems: number; openValue: string })[];
  daily: (UnbilledFigures & { date: string })[];
  items: UnbilledItemRow[];
}
export interface TimeBarRow {
  invoiceId: string; invoiceNumber: string; invoiceDate: string; facility: string; payer: { id: string; code: string; name: string }; windowDays: number; currency: string; lines: number; unclaimed: string;
  deadline: string; daysLeft: number; state: 'OK' | 'NEAR' | 'PAST';
}
export interface TimeBarList { asOf: string; warnDays: number; canSetWindows: boolean; payers: { id: string; code: string; name: string; type: string; creditTermsDays: number; submissionWindowDays: number | null }[]; summary: { unclaimedInvoices: number; near: number; nearValue: string; past: number; pastValue: string; payersWithoutWindow: number }; invoices: TimeBarRow[] }

// ── Increment 27: banking adapters ──
export interface BankConnectionRow {
  id: string; provider: 'EQUITY_STUB' | 'MPESA_DARAJA'; providerLabel: string; environment: 'SANDBOX' | 'PRODUCTION'; active: boolean;
  shortCode: string | null; initiatorName: string | null; c2bShortCode: string | null; credentialsSet: string[]; credentialKeys: string[];
  c2bRegisteredAt: string | null; lastPolledAt: string | null; updatedAt: string;
  bankAccount: { id: string; code: string; name: string; kind: string; currency: string };
  transfers: { submitted: number; paid: number; failed: number; notApplied: number };
  canPullStatement: boolean; collects: boolean;
}
export interface BankConnectionList { canManage: boolean; callbacksReady: boolean; connections: BankConnectionRow[] }
export interface ReadinessCheck { key: string; label: string; ok: boolean; level: 'BLOCKER' | 'WARNING'; detail?: string }
export interface ConnectionReadiness { connectionId: string; provider: string; environment: 'SANDBOX' | 'PRODUCTION'; live: boolean; ready: boolean; checks: ReadinessCheck[]; checkedAt: string }
export interface BankTransferRow {
  id: string; sourceType: 'AP_PAYMENT_ITEM' | 'PAY_RUN_ITEM'; sourceId: string; runId: string; runNo: string; amount: string; currency: string; payee: string; reference: string;
  status: 'SUBMITTED' | 'PAID' | 'FAILED'; providerRef: string | null; receipt: string | null; failureReason: string | null; lastError: string | null; valueDate: string | null;
  submittedAt: string; completedAt: string | null; appliedAt: string | null; applyError: string | null; provider: string; needsAttention: boolean;
}
export interface SendResult { sent: number; accepted: number; rejected: number; unknown: number; applied: number; provider: string; polls: boolean }
export interface C2bRow { id: string; transId: string; paidAt: string; amount: string; shortCode: string; billRef: string | null; msisdn: string | null; payerName: string | null; type: string | null; receipt: { id: string; amount: string; facility: string | null } | null; state: 'MATCHED' | 'NO_RECEIPT' | 'AMOUNT_DIFFERS' }
export interface C2bList { from: string; to: string; summary: { payments: number; total: string; matched: number; unmatched: number; unmatchedValue: string }; items: C2bRow[] }

// ── Increment 28: finance intelligence ──
export interface FindingEvidence { label: string; kind: 'MONEY' | 'PERCENT' | 'COUNT' | 'DAYS' | 'TIMES' | 'TEXT'; value: string }
export interface FindingRow {
  id: string; findingNo: string; rule: string; category: string; domain: FindingDomain; title: string; period: string; currency: string; exposure: string; risk: FindingRisk; confidence: number;
  evidence: FindingEvidence[]; explanation: string; explanationSource: 'TEMPLATE' | 'LLM'; explanationModel: string | null; recommendation: string;
  facility: string | null; department: string | null; costCentre: string | null; account: string | null; party: string | null; sourcePath: string | null; status: FindingStatus; stillDetected: boolean;
  assignedTo: { id: string; name: string } | null; outcome: FindingOutcome | null; resolution: string | null; concludedBy: string | null; reviewedBy: string | null; closedAt: string | null; createdAt: string;
}
export interface FindingList { total: number; page: number; pageSize: number; rows: FindingRow[] }
export interface FindingDetail extends FindingRow {
  transactions: { id: string; role: 'SUSPECT' | 'COMPARISON'; entityType: string; entityId: string; reference: string; date: string; amount: string }[]; transactionCount: number;
  events: { id: string; action: string; note: string | null; at: string; by: string }[];
  proposal: { description: string; lines: { account: string; currency: string; debit: string; credit: string }[] } | null; draftJournal: { id: string; status: string; journalNo: string | null } | null;
  actions: { take: boolean; assign: boolean; start: boolean; conclude: boolean; review: boolean; comment: boolean; draftJournal: boolean; involved: boolean };
}
export type LedgerFigures = { revenue: string; expenditure: string; surplus: string };
export interface CashForecastWeek { week: number; start: string; end: string; known_in: string; known_out: string; expected_in: string; expected_out: string; closing_known: string; closing_expected: string; closing_cautious: string | null }
export interface BudgetForecastRow { id: string; label: string; path: string; appropriation: string; actual: string; available: string; forecast: string; low: string; high: string; method: string; months_used: number; status: string; confidence: number }
export interface AgeingTotals { buckets: Record<string, string>; total: string; otherCurrencies: number }
export interface IntelligenceDashboard {
  currency: string; period: string; lastRun: { runNo: string; asOf: string; status: string; finishedAt: string } | null;
  performance: (LedgerFigures & { margin: string | null; revenueChange: string | null; expenditureChange: string | null; months: (LedgerFigures & { period: string })[]; departments: (LedgerFigures & { facility: string | null; department: string | null })[] }) | null;
  cash: { asOf: string; currency: string; data: { opening: string; minimum_cash: string; history_weeks: number; trend_used: boolean; error_in: number | null; error_out: number | null; weeks: CashForecastWeek[] } } | null;
  budget: { asOf: string; currency: string; data: { start: string; end: string; rows: BudgetForecastRow[] } } | null;
  receivables: (AgeingTotals & { priority: { name: string; overdue: string; over90: string; total: string }[] }) | null;
  payables: (AgeingTotals & { largest: { id: string; invoice: string; supplier: string; due: string; open: string }[] }) | null;
  collections: { period: string; billed: string; collected: string; rate: string | null }[] | null;
  findings: { byRisk: { risk: FindingRisk; n: number; exposure: string }[]; top: FindingRow[] };
}
export interface IntelligencePart { status: 'OK' | 'FAILED' | 'SKIPPED'; reason?: string; controls: { name: string; ledger: string | null; used: string | null; ties: boolean }[]; counts: Record<string, number>; notes: string[]; refused: { rule: string; problem: string }[] }
export interface IntelligenceRun { id: string; runNo: string; trigger: string; asOf: string; status: string; engineVersion: string | null; parts: Partial<Record<'anomalies' | 'budget' | 'cashFlow', IntelligencePart>>; raised: number; refreshed: number; error: string | null; createdAt: string; finishedAt: string | null; requestedByName: string | null }
export interface IntelligenceRuns { configured: boolean; runs: IntelligenceRun[] }
export interface IntelligenceOfficers { canManage: boolean; rows: { domain: FindingDomain; officer: { id: string; name: string } | null; candidates: { id: string; name: string }[] }[] }
