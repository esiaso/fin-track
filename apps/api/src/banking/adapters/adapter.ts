import { BankConnection } from '@prisma/client';
import { BankProvider, TransferSource } from '@fintrack/shared';
import { StatementLineInput } from '../../cash/statements.service';

/** A connection with its decrypted credentials and the callback URLs FinTrack gives the provider. */
export interface ConnectionContext {
  connection: BankConnection;
  secrets: Record<string, string>;
  /** Base of this connection's callback URLs (…/banking/daraja/<token>), when PUBLIC_API_URL is set. */
  callbackBase: string | null;
}

/** One payment to send. The destination is plain text here and nowhere else: it is never stored. */
export interface TransferInstruction {
  transferId: string;
  source: TransferSource;
  reference: string;
  amount: string;
  currency: string;
  /** Equity: payee reference or bank code and account number. M-PESA: the mobile number. */
  destination: string;
  remarks: string;
}

export type SubmitOutcome =
  /** The provider took the instruction; the result comes later (poll or callback). */
  | { kind: 'ACCEPTED'; providerRef: string }
  /** The provider refused it outright; nothing was paid. */
  | { kind: 'REJECTED'; reason: string }
  /** No clear answer (network failure, provider error): the payment may or may not have gone. */
  | { kind: 'UNKNOWN'; error: string };

export interface StatusOutcome {
  status: 'SUBMITTED' | 'PAID' | 'FAILED';
  receipt?: string;
  reason?: string;
  valueDate?: string;
}

export interface PulledStatement {
  statementRef: string;
  lines: StatementLineInput[];
  /** When the bank gives balances; otherwise FinTrack carries on from the previous statement. */
  openingBalance?: string;
  closingBalance?: string;
}

/**
 * What FinTrack needs from a bank or mobile-money channel. A real Equity Bank link replaces the stub by implementing
 * the same methods against the bank's API; nothing else in FinTrack changes.
 */
export interface BankAdapter {
  readonly provider: BankProvider;
  /** Results are fetched by asking (poll) rather than pushed by callback. */
  readonly polls: boolean;
  submit(ctx: ConnectionContext, x: TransferInstruction): Promise<SubmitOutcome>;
  status?(ctx: ConnectionContext, t: { id: string; providerRef: string; reference: string; amount: string; payee: string }): Promise<StatusOutcome>;
  statement?(ctx: ConnectionContext, period: { from: string; to: string }): Promise<PulledStatement>;
  /** Tell the provider where to send collection (C2B) confirmations. */
  registerCollections?(ctx: ConnectionContext): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export const BANK_ADAPTERS = Symbol('BANK_ADAPTERS');
