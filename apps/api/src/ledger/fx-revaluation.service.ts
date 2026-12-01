import { Injectable } from '@nestjs/common';
import { FxRevaluation, FxRevaluationLine } from '@prisma/client';
import { d, Decimal, Permission, revaluationDifference } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DomainError, NotFound } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { JournalsService, LineInput } from './journals.service';
import { FxRatesService } from './fx-rates.service';

const iso = (x: Date) => x.toISOString().slice(0, 10);
const s4 = (x: Decimal) => x.toFixed(4);
const nextDay = (date: string) => iso(new Date(new Date(date).getTime() + 86_400_000));

export interface ExposureLine {
  accountId: string;
  accountCode: string;
  accountName: string;
  controlType: string;
  currency: string;
  foreignBalance: string;
  bookBase: string;
  rate: string;
  rateDate: string;
  revaluedBase: string;
  difference: string;
}

/**
 * Foreign-currency exposure and period-end revaluation (A-FX-04).
 *
 * Monetary balances (bank, receivable, payable, unapplied cash and the other control accounts, plus any account
 * restricted to a foreign currency) are restated. FX clearing is left out: it only joins the legs of conversions and
 * is zero in base by construction. Balances are restated at the closing rate. The unrealised difference is posted at the
 * as-of date against the unrealised exchange account and reversed the next day, so realised differences are still
 * measured against booking rates when items settle.
 */
@Injectable()
export class FxRevaluationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly fx: FxRatesService,
    private readonly audit: AuditService,
  ) {}

  async exposure(user: AuthUser, companyId: string, asOf: string) {
    assertScope(user, Permission.LEDGER_READ, companyId);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    const lines = await this.compute(this.prisma, companyId, asOf, { allowMissingRates: true });
    const byCurrency = new Map<string, { currency: string; rate: string | null; rateDate: string | null; difference: Decimal }>();
    for (const l of lines) {
      const c = byCurrency.get(l.currency) ?? { currency: l.currency, rate: l.rate || null, rateDate: l.rateDate || null, difference: d(0) };
      c.difference = c.difference.plus(d(l.difference || '0'));
      byCurrency.set(l.currency, c);
    }
    return {
      asOf,
      baseCurrency: company.baseCurrency,
      lines,
      currencies: [...byCurrency.values()].map((c) => ({ ...c, difference: c.rate ? c.difference.toFixed(2) : null })),
      netDifference: lines.some((l) => !l.rate) ? null : lines.reduce((a, l) => a.plus(d(l.difference)), d(0)).toFixed(2),
    };
  }

  /** Foreign-currency balances at a date, without the access check: used by the period close checklist. */
  exposureLines(companyId: string, asOf: string) {
    return this.compute(this.prisma, companyId, asOf, { allowMissingRates: true });
  }

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.LEDGER_READ, companyId);
    return this.prisma.fxRevaluation.findMany({ where: { companyId }, orderBy: [{ asOfDate: 'desc' }, { createdAt: 'desc' }], take: 200, include: { _count: { select: { lines: true } } } });
  }

  async get(user: AuthUser, id: string) {
    const r = await this.prisma.fxRevaluation.findUnique({ where: { id }, include: { lines: true } });
    if (!r) throw NotFound('Revaluation', id);
    assertScope(user, Permission.LEDGER_READ, r.companyId);
    const accounts = new Map((await this.prisma.account.findMany({ where: { id: { in: r.lines.map((l) => l.accountId) } }, select: { id: true, code: true, name: true } })).map((a) => [a.id, a]));
    const journals = await this.prisma.journal.findMany({ where: { id: { in: [r.journalId, r.reversalJournalId].filter((x): x is string => !!x) } }, select: { id: true, journalNo: true, journalDate: true } });
    return {
      ...r,
      lines: r.lines.map((l) => ({ ...l, account: accounts.get(l.accountId) ?? null })).sort((a, b) => (a.account?.code ?? '').localeCompare(b.account?.code ?? '') || a.currency.localeCompare(b.currency)),
      journal: journals.find((j) => j.id === r.journalId) ?? null,
      reversalJournal: journals.find((j) => j.id === r.reversalJournalId) ?? null,
    };
  }

  /** Prepare a revaluation at a date (normally the last day of a period). Needs an approved closing rate per currency. */
  async prepare(user: AuthUser, input: { companyId: string; asOfDate: string }) {
    assertScope(user, Permission.FX_MANAGE, input.companyId);
    return this.prisma.tx(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'fx-reval:' + input.companyId}))`;
      const live = await tx.fxRevaluation.findFirst({ where: { companyId: input.companyId, asOfDate: new Date(input.asOfDate), status: { in: ['DRAFT', 'POSTED'] } } });
      if (live) throw new DomainError('DUPLICATE', `Revaluation ${live.revaluationNo} at ${input.asOfDate} is already ${live.status}`, 409, { id: live.id });
      await this.assertNoLaterPosted(tx, input.companyId, input.asOfDate);
      const lines = await this.compute(tx, input.companyId, input.asOfDate);
      if (!lines.length) throw new DomainError('NOTHING_TO_REVALUE', `There are no foreign-currency balances at ${input.asOfDate}`, 422);
      const net = lines.reduce((a, l) => a.plus(d(l.difference)), d(0));
      const revaluationNo = await this.nextNumber(tx, input.companyId);
      const r = await tx.fxRevaluation.create({
        data: {
          companyId: input.companyId, revaluationNo, asOfDate: new Date(input.asOfDate), reversalDate: new Date(nextDay(input.asOfDate)), netDifference: s4(net), createdBy: user.id,
          lines: { create: lines.map((l) => ({ accountId: l.accountId, currency: l.currency, foreignBalance: l.foreignBalance, bookBase: l.bookBase, rate: l.rate, revaluedBase: l.revaluedBase, difference: l.difference })) },
        },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'FX_REVALUATION_PREPARED', entityType: 'fx_revaluation', entityId: r.id, companyId: input.companyId, data: { revaluationNo, asOfDate: input.asOfDate, net: net.toFixed(2), lines: lines.length } });
      return r;
    });
  }

  /**
   * A second person approves: balances are recomputed and must still match what was prepared. Posts the revaluation at
   * the as-of date and its reversal the next day.
   */
  async approve(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.fxRevaluation.findUnique({ where: { id } });
      if (!r0) throw NotFound('Revaluation', id);
      assertScope(user, Permission.FX_APPROVE, r0.companyId);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'fx-reval:' + r0.companyId}))`;
      const r = await tx.fxRevaluation.findUniqueOrThrow({ where: { id }, include: { lines: true } });
      if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Revaluation is ${r.status}`, 409);
      if (r.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who prepared the revaluation cannot approve it', 403);
      const asOf = iso(r.asOfDate);
      await this.assertNoLaterPosted(tx, r.companyId, asOf);
      const now = await this.compute(tx, r.companyId, asOf);
      if (!sameLines(r.lines, now)) {
        throw new DomainError('STALE_REVALUATION', `Balances or rates at ${asOf} changed after ${r.revaluationNo} was prepared. Reject it and prepare it again.`, 409);
      }
      const company = await tx.company.findUniqueOrThrow({ where: { id: r.companyId }, select: { baseCurrency: true } });
      const map = await tx.accountMapping.findFirst({ where: { companyId: r.companyId, mappingKey: 'FX_UNREALISED' } });
      if (!map) throw new DomainError('MAPPING_MISSING', 'Map FX_UNREALISED to the unrealised exchange gains and losses account first', 422);
      const lines: LineInput[] = [];
      for (const l of r.lines) {
        const diff = d(l.difference.toString());
        if (diff.isZero()) continue;
        const up = diff.gt(0);
        const dims = { fx_revaluation: r.revaluationNo, revalued_currency: l.currency, rate: l.rate.toString() };
        lines.push({ accountId: l.accountId, currency: l.currency, debit: '0', credit: '0', baseDebit: up ? s4(diff) : '0', baseCredit: up ? '0' : s4(diff.abs()), description: `Revaluation ${l.currency} at ${d(l.rate.toString()).toFixed()}`, dimensions: dims });
        lines.push({ accountId: map.accountId, currency: company.baseCurrency, debit: '0', credit: '0', baseDebit: up ? '0' : s4(diff.abs()), baseCredit: up ? s4(diff) : '0', description: `Unrealised exchange ${up ? 'gain' : 'loss'} ${l.currency}`, dimensions: dims });
      }
      let journalId: string | null = null;
      let reversalJournalId: string | null = null;
      if (lines.length) {
        const { journal } = await this.journals.postSystemJournal(tx, user.id, {
          companyId: r.companyId,
          journalDate: asOf,
          description: `Foreign currency revaluation ${r.revaluationNo} at ${asOf}`,
          idempotencyKey: `FX_REVAL:${r.id}`,
          source: 'FINTRACK',
          sourceEntityType: 'fx_revaluation',
          sourceEntityId: r.id,
          lines,
        });
        const rev = await this.journals.reverseInTx(tx, journal, user.id, `automatic reversal of ${r.revaluationNo}`, iso(r.reversalDate));
        journalId = journal.id;
        reversalJournalId = rev.id;
      }
      const out = await tx.fxRevaluation.update({ where: { id }, data: { status: 'POSTED', decidedBy: user.id, decidedAt: new Date(), journalId, reversalJournalId } });
      await this.audit.record(tx, { actorId: user.id, action: 'FX_REVALUATION_POSTED', entityType: 'fx_revaluation', entityId: id, companyId: r.companyId, data: { revaluationNo: r.revaluationNo, net: r.netDifference.toString(), journalId, reversalJournalId } });
      return out;
    });
  }

  async reject(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.fxRevaluation.findUnique({ where: { id } });
      if (!r0) throw NotFound('Revaluation', id);
      const byMaker = r0.createdBy === user.id;
      assertScope(user, byMaker ? Permission.FX_MANAGE : Permission.FX_APPROVE, r0.companyId);
      await tx.$queryRaw`SELECT id FROM fx_revaluations WHERE id = ${id}::uuid FOR UPDATE`;
      const r = await tx.fxRevaluation.findUniqueOrThrow({ where: { id } });
      if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Revaluation is ${r.status}`, 409);
      const out = await tx.fxRevaluation.update({ where: { id }, data: { status: byMaker ? 'CANCELLED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: byMaker ? 'FX_REVALUATION_CANCELLED' : 'FX_REVALUATION_REJECTED', entityType: 'fx_revaluation', entityId: id, companyId: r.companyId, data: { reason } });
      return out;
    });
  }

  // ───────────── internals ─────────────

  /** Foreign-currency monetary balances at a date, restated at the closing rate. */
  private async compute(tx: Tx | PrismaService, companyId: string, asOf: string, opts: { allowMissingRates?: boolean } = {}): Promise<ExposureLine[]> {
    const company = await tx.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    const rows = await tx.$queryRaw<{ account_id: string; code: string; name: string; control_type: string; currency: string; foreign: string; book: string }[]>`
      SELECT jl.account_id, a.code, a.name, a.control_type::text AS control_type, jl.currency,
             sum(jl.debit - jl.credit)::text AS foreign, sum(jl.base_debit - jl.base_credit)::text AS book
        FROM journal_lines jl
        JOIN journals j ON j.id = jl.journal_id
        JOIN accounts a ON a.id = jl.account_id
       WHERE j.company_id = ${companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${asOf}::date
         AND jl.currency <> ${company.baseCurrency}
         AND (a.control_type NOT IN ('NONE', 'AR_ALLOWANCE', 'FX_CLEARING') OR (a.currency IS NOT NULL AND a.currency <> ${company.baseCurrency}))
       GROUP BY jl.account_id, a.code, a.name, a.control_type, jl.currency
      HAVING sum(jl.debit - jl.credit) <> 0 OR sum(jl.base_debit - jl.base_credit) <> 0
       ORDER BY a.code, jl.currency`;
    const rates = new Map<string, { rate: Decimal; rateDate: string | null } | null>();
    for (const ccy of new Set(rows.map((r) => r.currency))) {
      try {
        rates.set(ccy, await this.fx.rateOn(tx, companyId, ccy, asOf));
      } catch (e) {
        if (!opts.allowMissingRates) throw e;
        rates.set(ccy, null);
      }
    }
    return rows.map((r) => {
      const rate = rates.get(r.currency);
      const base = { accountId: r.account_id, accountCode: r.code, accountName: r.name, controlType: r.control_type, currency: r.currency, foreignBalance: d(r.foreign).toFixed(4), bookBase: d(r.book).toFixed(4) };
      if (!rate) return { ...base, rate: '', rateDate: '', revaluedBase: '', difference: '' };
      const { revalued, difference } = revaluationDifference(r.foreign, r.book, rate.rate);
      return { ...base, rate: rate.rate.toFixed(10), rateDate: rate.rateDate ?? asOf, revaluedBase: revalued.toFixed(4), difference: difference.toFixed(4) };
    });
  }

  private async assertNoLaterPosted(tx: Tx, companyId: string, asOf: string) {
    const later = await tx.fxRevaluation.findFirst({ where: { companyId, status: 'POSTED', asOfDate: { gt: new Date(asOf) } }, orderBy: { asOfDate: 'desc' } });
    if (later) throw new DomainError('LATER_REVALUATION', `Revaluation ${later.revaluationNo} at ${iso(later.asOfDate)} is already posted`, 409);
  }

  private async nextNumber(tx: Tx, companyId: string): Promise<string> {
    await tx.documentSequence.upsert({ where: { companyId_docType: { companyId, docType: 'FX_REVALUATION' } }, update: {}, create: { companyId, docType: 'FX_REVALUATION', prefix: 'FXR' } });
    const rows = await tx.$queryRaw<{ n: number; prefix: string }[]>`
      UPDATE document_sequences SET next_value = next_value + 1
       WHERE company_id = ${companyId}::uuid AND doc_type = 'FX_REVALUATION'
       RETURNING next_value - 1 AS n, prefix`;
    return `${rows[0].prefix}-${String(rows[0].n).padStart(6, '0')}`;
  }
}

function sameLines(saved: FxRevaluationLine[], now: ExposureLine[]): boolean {
  if (saved.length !== now.length) return false;
  const key = (a: string, c: string) => `${a}|${c}`;
  const m = new Map(now.map((l) => [key(l.accountId, l.currency), l]));
  return saved.every((s) => {
    const n = m.get(key(s.accountId, s.currency));
    return !!n && d(n.foreignBalance).eq(d(s.foreignBalance.toString())) && d(n.bookBase).eq(d(s.bookBase.toString())) && d(n.rate).eq(d(s.rate.toString()));
  });
}

export type FxRevaluationWithLines = FxRevaluation & { lines: FxRevaluationLine[] };
