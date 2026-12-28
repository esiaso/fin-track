import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { d } from '@fintrack/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { todayEat } from '../../feeds/billing-feed.service';
import { BankAdapter, ConnectionContext, PulledStatement, StatusOutcome, SubmitOutcome, TransferInstruction } from './adapter';

const iso = (x: Date) => x.toISOString().slice(0, 10);
const tag = (id: string) => id.replace(/-/g, '').slice(0, 12).toUpperCase();

/**
 * Equity Bank, simulated (A-BANK-01). It behaves like the real link will: it takes payment instructions, reports each
 * one's status when asked, and gives a statement of what it paid. The bank's own state is carried in its reference,
 * so a restart loses nothing.
 *
 * Simulation rules: a destination containing "CLOSED" is accepted and then fails as a closed account; every other
 * instruction is paid on the first status check, with today's value date and an FT receipt number.
 *
 * To connect the real bank, implement BankAdapter against Equity's API with the same four steps: authenticate,
 * send the transfer (instruction in, bank reference out), query its status by reference, and fetch the account
 * statement for a period. Register the new class in BankingModule in place of this one.
 */
@Injectable()
export class EquityStubAdapter implements BankAdapter {
  readonly provider = 'EQUITY_STUB' as const;
  readonly polls = true;
  constructor(private readonly prisma: PrismaService) {}

  async submit(_ctx: ConnectionContext, x: TransferInstruction): Promise<SubmitOutcome> {
    if (!x.destination.trim()) return { kind: 'REJECTED', reason: 'No beneficiary on the instruction' };
    if (d(x.amount).lte(0)) return { kind: 'REJECTED', reason: 'Amount must be positive' };
    const closed = /CLOSED/i.test(x.destination);
    return { kind: 'ACCEPTED', providerRef: `${closed ? 'EQR' : 'EQS'}-${tag(x.transferId)}` };
  }

  async status(_ctx: ConnectionContext, t: { id: string; providerRef: string }): Promise<StatusOutcome> {
    if (t.providerRef.startsWith('EQR-')) return { status: 'FAILED', reason: 'Beneficiary account closed' };
    const receipt = `FT${createHash('sha256').update(t.id).digest('hex').slice(0, 10).toUpperCase()}`;
    return { status: 'PAID', receipt, valueDate: todayEat() };
  }

  /** What the stub paid from this account in the period: the transfers it reported as paid. */
  async statement(ctx: ConnectionContext, period: { from: string; to: string }): Promise<PulledStatement> {
    const paid = await this.prisma.bankTransfer.findMany({
      where: { connectionId: ctx.connection.id, status: 'PAID', valueDate: { gte: new Date(period.from), lte: new Date(period.to) } },
      orderBy: [{ valueDate: 'asc' }, { completedAt: 'asc' }, { id: 'asc' }],
    });
    return {
      statementRef: `EQ-${period.from}-${period.to}`,
      lines: paid.map((t) => ({
        date: iso(t.valueDate!),
        amount: d(t.amount.toString()).negated().toFixed(4),
        reference: t.reference,
        description: `Transfer to ${t.payee}`,
        counterparty: t.payee,
        bankTxnId: t.receipt ?? undefined,
      })),
    };
  }
}
