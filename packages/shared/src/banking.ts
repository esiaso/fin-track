import { d, Decimal } from './money';

/**
 * Banking adapters (Increment 27). A bank connection links one FinTrack bank account to a payment channel:
 *  EQUITY_STUB   Equity Bank, simulated: payment instructions out, status and statements in, the way the real link
 *                will work, so the real API is a drop-in replacement of one class.
 *  MPESA_DARAJA  Safaricom M-PESA through the Daraja API: B2C payouts (salaries, business payments) and C2B
 *                collections (paybill / till confirmations).
 */
export const BANK_PROVIDERS = ['EQUITY_STUB', 'MPESA_DARAJA'] as const;
export type BankProvider = (typeof BANK_PROVIDERS)[number];
export const BANK_PROVIDER_LABEL: Record<BankProvider, string> = { EQUITY_STUB: 'Equity Bank (stub)', MPESA_DARAJA: 'M-PESA (Daraja)' };
/** Which FinTrack bank account kind each provider serves. */
export const BANK_PROVIDER_KIND: Record<BankProvider, 'BANK' | 'MPESA'> = { EQUITY_STUB: 'BANK', MPESA_DARAJA: 'MPESA' };
/** Which run payment method each provider pays. */
export const BANK_PROVIDER_METHOD: Record<BankProvider, 'BANK_TRANSFER' | 'MPESA'> = { EQUITY_STUB: 'BANK_TRANSFER', MPESA_DARAJA: 'MPESA' };

export const BANK_ENVIRONMENTS = ['SANDBOX', 'PRODUCTION'] as const;
export type BankEnvironment = (typeof BANK_ENVIRONMENTS)[number];

export const TRANSFER_STATUSES = ['SUBMITTED', 'PAID', 'FAILED'] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

/** What a transfer pays: one supplier payment run item or one salary pay run item. */
export const TRANSFER_SOURCES = ['AP_PAYMENT_ITEM', 'PAY_RUN_ITEM'] as const;
export type TransferSource = (typeof TRANSFER_SOURCES)[number];

/** Daraja B2C command per source: salaries are SalaryPayment, everything else BusinessPayment. */
export const DARAJA_COMMAND: Record<TransferSource, 'SalaryPayment' | 'BusinessPayment'> = { PAY_RUN_ITEM: 'SalaryPayment', AP_PAYMENT_ITEM: 'BusinessPayment' };

export const DARAJA_BASE_URL: Record<BankEnvironment, string> = {
  SANDBOX: 'https://sandbox.safaricom.co.ke',
  PRODUCTION: 'https://api.safaricom.co.ke',
};

/**
 * A Kenyan mobile number in the form Daraja expects (2547XXXXXXXX / 2541XXXXXXXX). Accepts 07…, 01…, +254…, 254…
 * with spaces or dashes. Returns null when it is not a Kenyan mobile number.
 */
export function msisdn(raw: string): string | null {
  const s = raw.replace(/[\s-]/g, '');
  const m = /^(?:\+?254|0)?([17]\d{8})$/.exec(s);
  return m ? `254${m[1]}` : null;
}

/** 2547••••5678: enough to recognise a number without storing it whole. */
export const maskMsisdn = (m: string) => (m.length > 7 ? `${m.slice(0, 4)}••••${m.slice(-4)}` : '••••');

/** Daraja timestamps are East Africa Time, YYYYMMDDHHmmss. */
export function darajaTimestamp(at: Date = new Date()): string {
  return new Date(at.getTime() + 3 * 3600_000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

/** YYYYMMDDHHmmss (EAT) -> ISO instant. Null when it does not parse. */
export function parseDarajaTime(s: string | number | null | undefined): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(s ?? ''));
  if (!m) return null;
  const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+03:00`);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** M-PESA moves whole shillings only. */
export function wholeShillings(amount: string | Decimal): number | null {
  const a = d(amount.toString());
  return a.isInteger() && a.gt(0) ? a.toNumber() : null;
}

export interface DarajaResultParameter {
  Key: string;
  Value?: string | number;
}

/** The B2C result Daraja posts to the ResultURL. */
export interface DarajaB2cResult {
  Result: {
    ResultType?: number;
    ResultCode: number | string;
    ResultDesc?: string;
    OriginatorConversationID?: string;
    ConversationID?: string;
    TransactionID?: string;
    ResultParameters?: { ResultParameter?: DarajaResultParameter[] | DarajaResultParameter };
  };
}

export interface B2cOutcome {
  conversationId: string | null;
  originatorConversationId: string | null;
  status: 'PAID' | 'FAILED';
  receipt: string | null;
  amount: string | null;
  completedAt: string | null;
  receiver: string | null;
  reason: string | null;
}

/** Reads a B2C result callback. ResultCode 0 is paid; anything else failed, with Daraja's description as the reason. */
export function readB2cResult(body: unknown): B2cOutcome | null {
  const r = (body as DarajaB2cResult | null)?.Result;
  if (!r || r.ResultCode === undefined || r.ResultCode === null) return null;
  const raw = r.ResultParameters?.ResultParameter;
  const params = new Map((Array.isArray(raw) ? raw : raw ? [raw] : []).map((p) => [p.Key, p.Value]));
  const ok = Number(r.ResultCode) === 0;
  const amount = params.get('TransactionAmount');
  const done = params.get('TransactionCompletedDateTime');
  return {
    conversationId: r.ConversationID ?? null,
    originatorConversationId: r.OriginatorConversationID ?? null,
    status: ok ? 'PAID' : 'FAILED',
    receipt: ok ? String(params.get('TransactionReceipt') ?? r.TransactionID ?? '') || null : null,
    amount: amount === undefined ? null : d(String(amount)).toFixed(2),
    completedAt: done ? parseDarajaCompleted(String(done)) : null,
    receiver: params.get('ReceiverPartyPublicName') ? String(params.get('ReceiverPartyPublicName')) : null,
    reason: ok ? null : `${r.ResultDesc ?? 'Declined by M-PESA'} (code ${r.ResultCode})`,
  };
}

/** "02.12.2026 14:05:09" (EAT) -> ISO. */
function parseDarajaCompleted(s: string): string | null {
  const m = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) return parseDarajaTime(s);
  return new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6]}+03:00`).toISOString();
}

/** The C2B confirmation Daraja posts for each paybill / till payment. */
export interface DarajaC2bConfirmation {
  TransactionType?: string;
  TransID: string;
  TransTime: string;
  TransAmount: string | number;
  BusinessShortCode: string | number;
  BillRefNumber?: string;
  InvoiceNumber?: string;
  OrgAccountBalance?: string | number;
  ThirdPartyTransID?: string;
  MSISDN?: string | number;
  FirstName?: string;
  MiddleName?: string;
  LastName?: string;
}

export interface C2bPayment {
  transId: string;
  paidAt: string;
  amount: string;
  shortCode: string;
  billRef: string | null;
  msisdnMasked: string | null;
  payerName: string | null;
  transactionType: string | null;
}

/** Validates and normalises a C2B confirmation. Returns the reason when it cannot be used. */
export function readC2bConfirmation(body: unknown): { ok: true; payment: C2bPayment } | { ok: false; reason: string } {
  const b = body as Partial<DarajaC2bConfirmation> | null;
  if (!b || typeof b !== 'object') return { ok: false, reason: 'Empty body' };
  const transId = String(b.TransID ?? '').trim();
  if (!/^[A-Z0-9]{6,20}$/i.test(transId)) return { ok: false, reason: 'TransID is missing or malformed' };
  const paidAt = parseDarajaTime(b.TransTime);
  if (!paidAt) return { ok: false, reason: 'TransTime must be YYYYMMDDHHmmss' };
  const amt = String(b.TransAmount ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(amt) || d(amt).lte(0)) return { ok: false, reason: 'TransAmount must be a positive amount' };
  const shortCode = String(b.BusinessShortCode ?? '').trim();
  if (!/^\d{5,7}$/.test(shortCode)) return { ok: false, reason: 'BusinessShortCode is missing' };
  const phone = b.MSISDN === undefined || b.MSISDN === null ? '' : String(b.MSISDN);
  // Daraja now sends a hashed MSISDN for privacy; keep the masked form of a real number, nothing otherwise.
  const m = msisdn(phone);
  const name = [b.FirstName, b.MiddleName, b.LastName].filter((x) => x && String(x).trim()).join(' ').trim();
  return {
    ok: true,
    payment: {
      transId: transId.toUpperCase(),
      paidAt,
      amount: d(amt).toFixed(2),
      shortCode,
      billRef: b.BillRefNumber?.toString().trim() || null,
      msisdnMasked: m ? maskMsisdn(m) : null,
      payerName: name ? name.slice(0, 120) : null,
      transactionType: b.TransactionType ?? null,
    },
  };
}

/** Builds a statement out of transfers for a bank that has no statement API of its own (the stub). */
export function statementFromMovements(opening: Decimal, moves: { date: string; amount: Decimal }[]) {
  const totalIn = moves.filter((m) => m.amount.gt(0)).reduce((a, m) => a.plus(m.amount), d(0));
  const totalOut = moves.filter((m) => m.amount.lt(0)).reduce((a, m) => a.plus(m.amount), d(0)).negated();
  return { opening, closing: opening.plus(totalIn).minus(totalOut), totalIn, totalOut };
}
