import { Injectable } from '@nestjs/common';
import { FxRate, Prisma } from '@prisma/client';
import { CURRENCY_PATTERN, d, Decimal, parseRatesCsv, Permission, RATE_PATTERN } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { lockBudgets } from '../budgets/budgets-common';
import { convertWaitingCommitments, flagCommitmentExceptions } from '../budgets/commitment-rates';

const iso = (x: Date) => x.toISOString().slice(0, 10);

/** How old the latest approved rate may be when a posting needs one (weekends and public holidays). */
const maxAgeDays = () => Number(process.env.FX_RATE_MAX_AGE_DAYS ?? 7);

export interface RateUsed {
  rate: Decimal;
  rateDate: string | null;
}

/**
 * Exchange-rate register (A-FX-01). One approved rate per company, currency and day, entered or imported by one
 * person and approved by another. Postings in a foreign currency take the latest approved rate on or before their
 * date, no older than FX_RATE_MAX_AGE_DAYS; without one, the posting is refused (FX_RATE_MISSING).
 */
@Injectable()
export class FxRatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Rate for converting `currency` to the company's base currency on `date`. Base currency -> 1. */
  rateOn(tx: Tx | PrismaService, companyId: string, currency: string, date: string): Promise<RateUsed> {
    return approvedRateOn(tx, companyId, currency, date);
  }

  async lookup(user: AuthUser, companyId: string, currency: string, date: string) {
    assertScope(user, Permission.LEDGER_READ, companyId);
    const r = await this.rateOn(this.prisma, companyId, currency, date);
    return { currency: currency.toUpperCase(), date, rate: r.rate.toFixed(10), rateDate: r.rateDate };
  }

  async list(user: AuthUser, q: { companyId: string; currency?: string; status?: string; from?: string; to?: string }) {
    assertScope(user, Permission.LEDGER_READ, q.companyId);
    const where: Prisma.FxRateWhereInput = {
      companyId: q.companyId,
      ...(q.currency ? { currency: q.currency.toUpperCase() } : {}),
      ...(q.status ? { status: q.status as FxRate['status'] } : {}),
      ...(q.from || q.to ? { rateDate: { gte: q.from ? new Date(q.from) : undefined, lte: q.to ? new Date(q.to) : undefined } } : {}),
    };
    return this.prisma.fxRate.findMany({ where, orderBy: [{ rateDate: 'desc' }, { currency: 'asc' }, { createdAt: 'desc' }], take: 1000 });
  }

  /** Latest approved rate per currency, with its age. */
  async latest(user: AuthUser, companyId: string) {
    assertScope(user, Permission.LEDGER_READ, companyId);
    const rows = await this.prisma.$queryRaw<{ currency: string; rate_date: Date; rate: string }[]>`
      SELECT DISTINCT ON (currency) currency, rate_date, rate::text
        FROM fx_rates WHERE company_id = ${companyId}::uuid AND status = 'APPROVED'
       ORDER BY currency, rate_date DESC`;
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    return { baseCurrency: company.baseCurrency, maxAgeDays: maxAgeDays(), rates: rows.map((r) => ({ currency: r.currency, rateDate: iso(r.rate_date), rate: r.rate })) };
  }

  async create(user: AuthUser, input: { companyId: string; currency: string; rateDate: string; rate: string }) {
    assertScope(user, Permission.FX_MANAGE, input.companyId);
    return this.prisma.tx(async (tx) => {
      const r = await this.draft(tx, user, input.companyId, { currency: input.currency, rateDate: input.rateDate, rate: input.rate }, 'MANUAL');
      if (!r) throw new DomainError('UNCHANGED', `${input.currency.toUpperCase()} ${input.rateDate} is already approved at ${input.rate}`, 409);
      return r;
    });
  }

  /** Import a daily-rates file. All rows must be readable; rows equal to an approved rate are skipped. */
  async importCsv(user: AuthUser, input: { companyId: string; csv: string }) {
    assertScope(user, Permission.FX_MANAGE, input.companyId);
    const { rows, errors } = parseRatesCsv(input.csv);
    if (errors.length) throw new DomainError('INVALID_FILE', `${errors.length} row(s) could not be read`, 422, { errors });
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: input.companyId }, select: { baseCurrency: true } });
    const wanted = rows.filter((r) => r.currency !== company.baseCurrency);
    const seen = new Set<string>();
    for (const r of wanted) {
      const k = `${r.currency}|${r.rateDate}`;
      if (seen.has(k)) throw new DomainError('INVALID_FILE', `Line ${r.line}: ${r.currency} ${r.rateDate} appears twice`, 422);
      seen.add(k);
    }
    return this.prisma.tx(async (tx) => {
      const created: FxRate[] = [];
      let skipped = 0;
      for (const r of wanted) {
        const out = await this.draft(tx, user, input.companyId, r, 'IMPORT');
        if (out) created.push(out);
        else skipped++;
      }
      await this.audit.record(tx, { actorId: user.id, action: 'FX_RATES_IMPORTED', entityType: 'company', entityId: input.companyId, companyId: input.companyId, data: { rows: rows.length, created: created.length, skipped } });
      return { created: created.length, skipped, ignoredBaseCurrency: rows.length - wanted.length, rates: created };
    });
  }

  /** Approve pending rates (a different person from whoever entered each). An approved rate for the same day is superseded. */
  async approve(user: AuthUser, companyId: string, ids: string[]) {
    assertScope(user, Permission.FX_APPROVE, companyId);
    if (!ids.length) throw new DomainError('VALIDATION', 'Nothing to approve', 422);
    return this.prisma.tx(async (tx) => {
      const out: FxRate[] = [];
      for (const id of [...new Set(ids)].sort()) {
        await tx.$queryRaw`SELECT id FROM fx_rates WHERE id = ${id}::uuid FOR UPDATE`;
        const r = await tx.fxRate.findUnique({ where: { id } });
        if (!r || r.companyId !== companyId) throw NotFound('Exchange rate', id);
        if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `${r.currency} ${iso(r.rateDate)} is ${r.status}`, 409);
        if (r.createdBy === user.id) throw new DomainError('SOD_VIOLATION', `You entered the ${r.currency} rate for ${iso(r.rateDate)}; another person must approve it`, 403);
        const old = await tx.fxRate.findFirst({ where: { companyId, currency: r.currency, rateDate: r.rateDate, status: 'APPROVED' } });
        if (old) await tx.fxRate.update({ where: { id: old.id }, data: { status: 'SUPERSEDED' } });
        const a = await tx.fxRate.update({ where: { id }, data: { status: 'APPROVED', decidedBy: user.id, decidedAt: new Date() } });
        await this.audit.record(tx, { actorId: user.id, action: 'FX_RATE_APPROVED', entityType: 'fx_rate', entityId: id, companyId, data: { currency: r.currency, rateDate: iso(r.rateDate), rate: r.rate.toString(), supersedes: old ? { id: old.id, rate: old.rate.toString() } : null } });
        out.push(a);
      }
      // Budget commitments in these currencies that were waiting for a rate now count in budget figures (A-BUD-12).
      for (const ccy of [...new Set(out.map((r) => r.currency))]) {
        const waiting = await tx.commitment.count({ where: { companyId, currency: ccy, fxRate: null, status: 'OPEN' } });
        if (!waiting) continue;
        await lockBudgets(tx, companyId);
        await flagCommitmentExceptions(tx, this.audit, companyId, await convertWaitingCommitments(tx, companyId, ccy));
      }
      return out;
    });
  }

  /** The approver rejects, or the person who entered it withdraws, a pending rate. */
  async reject(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.fxRate.findUnique({ where: { id } });
      if (!r0) throw NotFound('Exchange rate', id);
      assertScope(user, r0.createdBy === user.id ? Permission.FX_MANAGE : Permission.FX_APPROVE, r0.companyId);
      await tx.$queryRaw`SELECT id FROM fx_rates WHERE id = ${id}::uuid FOR UPDATE`;
      const r = await tx.fxRate.findUniqueOrThrow({ where: { id } });
      if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Rate is ${r.status}`, 409);
      const out = await tx.fxRate.update({ where: { id }, data: { status: 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: 'FX_RATE_REJECTED', entityType: 'fx_rate', entityId: id, companyId: r.companyId, data: { reason } });
      return out;
    });
  }

  /** Create a pending rate, or return null when the same rate is already approved for that day. */
  private async draft(tx: Tx, user: AuthUser, companyId: string, r: { currency: string; rateDate: string; rate: string }, source: 'MANUAL' | 'IMPORT') {
    const currency = r.currency.toUpperCase();
    if (!CURRENCY_PATTERN.test(currency)) throw new DomainError('VALIDATION', `Currency ${r.currency} is not an ISO code`, 422);
    if (!RATE_PATTERN.test(r.rate) || d(r.rate).lte(0)) throw new DomainError('VALIDATION', `Rate ${r.rate} must be a positive number`, 422);
    const company = await tx.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    if (currency === company.baseCurrency) throw new DomainError('VALIDATION', `${currency} is the base currency`, 422);
    const rateDate = new Date(r.rateDate);
    const approved = await tx.fxRate.findFirst({ where: { companyId, currency, rateDate, status: 'APPROVED' } });
    if (approved && d(approved.rate.toString()).eq(d(r.rate))) return null;
    try {
      const out = await tx.fxRate.create({ data: { companyId, currency, rateDate, rate: d(r.rate).toFixed(10), source, createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'FX_RATE_ENTERED', entityType: 'fx_rate', entityId: out.id, companyId, data: { currency, rateDate: r.rateDate, rate: r.rate, source, replaces: approved?.rate.toString() ?? null } });
      return out;
    } catch (e) {
      if (isUniqueViolation(e) || /fx_rates_one_draft/.test(String(e))) throw new DomainError('DUPLICATE', `A ${currency} rate for ${r.rateDate} is already waiting for approval`, 409);
      throw e;
    }
  }
}

/** Latest approved rate on or before `date` (within FX_RATE_MAX_AGE_DAYS). Base currency -> 1. Throws FX_RATE_MISSING. */
export async function approvedRateOn(tx: Tx | PrismaService, companyId: string, currency: string, date: string): Promise<RateUsed> {
    const company = await tx.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    const ccy = currency.toUpperCase();
    if (ccy === company.baseCurrency) return { rate: d(1), rateDate: null };
    const day = new Date(date);
    const oldest = new Date(day.getTime() - maxAgeDays() * 86_400_000);
    const r = await tx.fxRate.findFirst({
      where: { companyId, currency: ccy, status: 'APPROVED', rateDate: { lte: day, gte: oldest } },
      orderBy: { rateDate: 'desc' },
    });
    if (!r) throw new DomainError('FX_RATE_MISSING', `No approved ${ccy} rate on or in the ${maxAgeDays()} days before ${date}. Enter and approve one under Exchange rates.`, 422, { currency: ccy, date });
    return { rate: d(r.rate.toString()), rateDate: iso(r.rateDate) };
}
