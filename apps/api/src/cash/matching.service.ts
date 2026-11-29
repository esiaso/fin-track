import { Injectable } from '@nestjs/common';
import { BankAccount, CbMatchKind, CbMatchStatus } from '@prisma/client';
import { d, MatchRuleConfig, Permission, proposeMatches } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { addDays, asSide, bankAccountFor, DEFAULT_RULES, firstStatementFrom, glItems, iso, lastApprovedAsOf, lockBankAccount, s4, statementText, sumOf } from './cash-common';

export interface NewMatch {
  bank: BankAccount;
  kind: CbMatchKind;
  status: CbMatchStatus;
  statementLineIds: string[];
  glLineIds: string[];
  ruleId?: string | null;
  matchKey?: string | null;
  note?: string | null;
  actorId: string;
  /** Only for a bank entry awaiting approval: the GL side does not exist yet. */
  allowUnbalanced?: boolean;
  /** Bank entries clear no earlier than their posting date. */
  minClearedOn?: string;
}

const ALREADY = () => new DomainError('ALREADY_MATCHED', 'One of the items is already in a match; refresh and try again', 409);

/**
 * Statement lines against GL bank lines. Auto-matching proposes and confirms by rule; people match the rest by hand.
 * An item is in at most one live match (partial unique indexes), totals on both sides are equal, and nothing that
 * clears on or before an approved reconciliation can be matched or unmatched again.
 */
@Injectable()
export class MatchingService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async createMatch(tx: Tx, m: NewMatch) {
    const sIds = [...new Set(m.statementLineIds)];
    const gIds = [...new Set(m.glLineIds)];
    if (!sIds.length && !gIds.length) throw new DomainError('VALIDATION', 'Select at least one statement line or GL line', 422);
    const sl = sIds.length ? await tx.bankStatementLine.findMany({ where: { id: { in: sIds }, bankAccountId: m.bank.id } }) : [];
    if (sl.length !== sIds.length) throw NotFound('Statement line', sIds.find((x) => !sl.some((l) => l.id === x)) ?? '');
    if (sl.some((l) => l.status !== 'UNMATCHED')) throw ALREADY();
    const gl = gIds.length ? await glItems(tx, m.bank, { lineIds: gIds, onlyOpen: true }) : [];
    if (gl.length !== gIds.length) {
      const all = await glItems(tx, m.bank, { lineIds: gIds });
      if (all.length !== gIds.length) throw new DomainError('NOT_FOUND', 'A selected GL line is not a posted line on this bank account', 404);
      throw ALREADY();
    }
    const sTotal = sumOf(sl);
    const gTotal = sumOf(gl);
    if (!m.allowUnbalanced && m.kind !== 'OPENING' && !sTotal.eq(gTotal)) {
      throw new DomainError('TOTALS_DIFFER', `Statement lines total ${sTotal.toFixed(2)} but GL lines total ${gTotal.toFixed(2)}`, 422, { statementTotal: s4(sTotal), glTotal: s4(gTotal) });
    }
    let clearedOn = [...sl.map((l) => iso(l.txnDate)), ...gl.map((g) => g.date), m.minClearedOn ?? ''].sort().pop()!;
    const approved = await lastApprovedAsOf(tx, m.bank.id);
    if (m.kind === 'OPENING') {
      const first = await firstStatementFrom(tx, m.bank.id);
      if (!first) throw new DomainError('NO_STATEMENT', 'Import the first statement before clearing opening items', 422);
      if (approved) throw new DomainError('PERIOD_RECONCILED', 'Opening items can be cleared only before the first reconciliation is approved', 409);
      if (sl.length) throw new DomainError('VALIDATION', 'Opening clearance takes GL lines only', 422);
      if (gl.some((g) => g.date >= iso(first))) throw new DomainError('VALIDATION', `Only GL lines dated before the first statement (${iso(first)}) can be cleared as opening items`, 422);
      clearedOn = iso(addDays(first, -1));
    } else if (approved && clearedOn <= iso(approved)) {
      throw new DomainError('PERIOD_RECONCILED', `This match would clear on ${clearedOn}, on or before the approved reconciliation of ${iso(approved)}`, 409);
    }
    const confirmed = m.status === 'CONFIRMED';
    try {
      const match = await tx.cbMatch.create({
        data: {
          companyId: m.bank.companyId,
          bankAccountId: m.bank.id,
          kind: m.kind,
          status: m.status,
          ruleId: m.ruleId ?? null,
          matchKey: m.matchKey ?? null,
          clearedOn: new Date(clearedOn),
          statementTotal: s4(sTotal),
          glTotal: s4(gTotal),
          note: m.note ?? null,
          createdBy: m.actorId,
          confirmedBy: confirmed ? m.actorId : null,
          confirmedAt: confirmed ? new Date() : null,
          items: {
            create: [
              ...sl.map((l) => ({ statementLineId: l.id, amount: s4(d(l.amount.toString())) })),
              ...gl.map((g) => ({ journalLineId: g.id, amount: s4(g.amount) })),
            ],
          },
        },
      });
      if (sl.length) {
        const upd = await tx.bankStatementLine.updateMany({ where: { id: { in: sIds }, status: 'UNMATCHED' }, data: { status: confirmed ? 'MATCHED' : 'PROPOSED' } });
        if (upd.count !== sIds.length) throw ALREADY();
      }
      return match;
    } catch (e) {
      if (isUniqueViolation(e) || (e as { code?: string }).code === 'P2010') throw ALREADY();
      throw e;
    }
  }

  /** Run the matching rules over everything still open on the account. Safe to rerun: matched items are skipped. */
  async autoMatch(user: AuthUser, bankAccountId: string) {
    const bank0 = await this.prisma.bankAccount.findUnique({ where: { id: bankAccountId } });
    if (!bank0) throw NotFound('Bank account', bankAccountId);
    assertScope(user, Permission.CASH_MANAGE, bank0.companyId, bank0.facilityId);
    return this.prisma.tx(async (tx) => {
      await lockBankAccount(tx, bankAccountId);
      const bank = await tx.bankAccount.findUniqueOrThrow({ where: { id: bankAccountId } });
      const configured = await tx.cbMatchRule.findMany({ where: { companyId: bank.companyId, active: true, kind: { not: 'BANK_CHARGE' }, OR: [{ bankAccountId: null }, { bankAccountId }] }, orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }] });
      const rules: MatchRuleConfig[] = configured.length ? configured.map((r) => ({ id: r.id, kind: r.kind as MatchRuleConfig['kind'], dateWindowDays: r.dateWindowDays, autoConfirm: r.autoConfirm })) : DEFAULT_RULES;
      const sl = await tx.bankStatementLine.findMany({ where: { bankAccountId, status: 'UNMATCHED' } });
      const first = await firstStatementFrom(tx, bankAccountId);
      const maxWindow = Math.max(0, ...rules.map((r) => r.dateWindowDays));
      const gl = (await glItems(tx, bank, { onlyOpen: true })).filter((g) => !first || g.date >= iso(addDays(first, -maxWindow)));
      const proposals = proposeMatches(
        sl.map((l) => asSide({ id: l.id, date: iso(l.txnDate), amount: d(l.amount.toString()), text: statementText(l) })),
        gl.map(asSide),
        rules,
      );
      const approved = await lastApprovedAsOf(tx, bankAccountId);
      const dates = new Map<string, string>([...sl.map((l) => [l.id, iso(l.txnDate)] as const), ...gl.map((g) => [g.id, g.date] as const)]);
      let confirmed = 0;
      let proposed = 0;
      let skipped = 0;
      for (const p of proposals) {
        const clears = [...p.statementIds, ...p.glIds].map((x) => dates.get(x)!).sort().pop()!;
        if (approved && clears <= iso(approved)) { skipped++; continue; }
        await this.createMatch(tx, { bank, kind: 'AUTO', status: p.confirmed ? 'CONFIRMED' : 'PROPOSED', statementLineIds: p.statementIds, glLineIds: p.glIds, ruleId: p.ruleId ?? null, matchKey: p.key ?? null, actorId: user.id });
        if (p.confirmed) confirmed++;
        else proposed++;
      }
      await this.audit.record(tx, { actorId: user.id, action: 'CASH_AUTO_MATCH', entityType: 'cb_bank_account', entityId: bankAccountId, companyId: bank.companyId, data: { confirmed, proposed, skipped, rules: configured.length ? 'configured' : 'default' } });
      return { confirmed, proposed, skipped, openStatementLines: sl.length - proposals.reduce((a, p) => a + p.statementIds.length, 0) };
    }, { timeout: 60000 });
  }

  async manualMatch(user: AuthUser, bankAccountId: string, input: { statementLineIds: string[]; glLineIds: string[]; note?: string }) {
    return this.prisma.tx(async (tx) => {
      const bank0 = await bankAccountFor(tx, user, bankAccountId, Permission.CASH_MANAGE);
      await lockBankAccount(tx, bank0.id);
      const m = await this.createMatch(tx, { bank: bank0, kind: 'MANUAL', status: 'CONFIRMED', statementLineIds: input.statementLineIds, glLineIds: input.glLineIds, note: input.note, actorId: user.id });
      await this.audit.record(tx, { actorId: user.id, action: 'CASH_MATCHED', entityType: 'cb_match', entityId: m.id, companyId: m.companyId, data: { statementLines: input.statementLineIds.length, glLines: input.glLineIds.length, total: m.statementTotal.toString() } });
      return m;
    });
  }

  /**
   * GL lines that were already through the bank before the first imported statement: they are in its opening balance.
   * With `all`, every open GL line dated before the first statement is cleared.
   */
  async clearOpening(user: AuthUser, bankAccountId: string, input: { glLineIds?: string[]; all?: boolean; note?: string }) {
    return this.prisma.tx(async (tx) => {
      const bank = await bankAccountFor(tx, user, bankAccountId, Permission.CASH_MANAGE);
      await lockBankAccount(tx, bank.id);
      const first = await firstStatementFrom(tx, bank.id);
      if (!first) throw new DomainError('NO_STATEMENT', 'Import the first statement before clearing opening items', 422);
      const ids = input.all ? (await glItems(tx, bank, { onlyOpen: true, to: iso(addDays(first, -1)) })).map((g) => g.id) : input.glLineIds ?? [];
      if (!ids.length) throw new DomainError('VALIDATION', 'No open GL lines before the first statement', 422);
      const m = await this.createMatch(tx, { bank, kind: 'OPENING', status: 'CONFIRMED', statementLineIds: [], glLineIds: ids, note: input.note ?? 'In the opening balance of the first statement', actorId: user.id });
      await this.audit.record(tx, { actorId: user.id, action: 'CASH_OPENING_CLEARED', entityType: 'cb_match', entityId: m.id, companyId: m.companyId, data: { glLines: ids.length, total: m.glTotal.toString() } });
      return m;
    });
  }

  private async liveMatch(tx: Tx, user: AuthUser, matchId: string) {
    const m0 = await tx.cbMatch.findUnique({ where: { id: matchId } });
    if (!m0) throw NotFound('Match', matchId);
    const bank = await bankAccountFor(tx, user, m0.bankAccountId, Permission.CASH_MANAGE);
    await lockBankAccount(tx, bank.id);
    const m = await tx.cbMatch.findUniqueOrThrow({ where: { id: matchId }, include: { items: true } });
    return { m, bank };
  }

  async confirm(user: AuthUser, matchId: string) {
    return this.prisma.tx(async (tx) => {
      const { m } = await this.liveMatch(tx, user, matchId);
      if (m.status !== 'PROPOSED') throw new DomainError('INVALID_STATUS', `Match is ${m.status}`, 409);
      if (m.kind === 'BANK_ENTRY') throw new DomainError('INVALID_STATUS', 'A bank entry is confirmed by approving the entry', 409);
      const approved = await lastApprovedAsOf(tx, m.bankAccountId);
      if (approved && m.clearedOn <= approved) throw new DomainError('PERIOD_RECONCILED', 'This match clears inside an approved reconciliation; reject it instead', 409);
      const out = await tx.cbMatch.update({ where: { id: matchId }, data: { status: 'CONFIRMED', confirmedBy: user.id, confirmedAt: new Date() } });
      await tx.bankStatementLine.updateMany({ where: { id: { in: m.items.filter((i) => i.statementLineId).map((i) => i.statementLineId!) } }, data: { status: 'MATCHED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'CASH_MATCH_CONFIRMED', entityType: 'cb_match', entityId: matchId, companyId: m.companyId, data: {} });
      return out;
    });
  }

  /** Release the items of a match: a proposal is rejected, a confirmed match is undone. */
  async release(tx: Tx, m: { id: string; items: { id: string; statementLineId: string | null }[] }, status: 'REJECTED' | 'UNMATCHED', actorId: string, reason: string) {
    await tx.cbMatchItem.updateMany({ where: { matchId: m.id }, data: { active: false } });
    const sIds = m.items.filter((i) => i.statementLineId).map((i) => i.statementLineId!);
    if (sIds.length) await tx.bankStatementLine.updateMany({ where: { id: { in: sIds } }, data: { status: 'UNMATCHED' } });
    return tx.cbMatch.update({ where: { id: m.id }, data: { status, closedBy: actorId, closedAt: new Date(), closeReason: reason } });
  }

  async reject(user: AuthUser, matchId: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const { m } = await this.liveMatch(tx, user, matchId);
      if (m.status !== 'PROPOSED') throw new DomainError('INVALID_STATUS', `Match is ${m.status}`, 409);
      if (m.kind === 'BANK_ENTRY') throw new DomainError('INVALID_STATUS', 'Reject the bank entry instead', 409);
      const out = await this.release(tx, m, 'REJECTED', user.id, reason);
      await this.audit.record(tx, { actorId: user.id, action: 'CASH_MATCH_REJECTED', entityType: 'cb_match', entityId: matchId, companyId: m.companyId, data: { reason } });
      return out;
    });
  }

  async unmatch(user: AuthUser, matchId: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const { m } = await this.liveMatch(tx, user, matchId);
      if (m.status !== 'CONFIRMED') throw new DomainError('INVALID_STATUS', `Match is ${m.status}`, 409);
      const approved = await lastApprovedAsOf(tx, m.bankAccountId);
      if (approved && m.clearedOn <= approved) throw new DomainError('PERIOD_RECONCILED', `This match is part of the reconciliation approved at ${iso(approved)} and cannot be undone`, 409);
      const out = await this.release(tx, m, 'UNMATCHED', user.id, reason);
      await this.audit.record(tx, { actorId: user.id, action: 'CASH_UNMATCHED', entityType: 'cb_match', entityId: matchId, companyId: m.companyId, data: { reason, kind: m.kind } });
      return out;
    });
  }

  /** Everything a person needs to reconcile one account: open statement lines, open GL lines and proposals. */
  async workbench(user: AuthUser, bankAccountId: string) {
    return this.prisma.tx(async (tx) => {
      const bank = await bankAccountFor(tx, user, bankAccountId, Permission.CASH_READ);
      const [statementLines, gl, proposals, first, approved] = await Promise.all([
        tx.bankStatementLine.findMany({ where: { bankAccountId, status: 'UNMATCHED' }, orderBy: [{ txnDate: 'asc' }, { lineNo: 'asc' }], take: 1000 }),
        glItems(tx, bank, { onlyOpen: true, limit: 1000 }),
        tx.cbMatch.findMany({ where: { bankAccountId, status: 'PROPOSED', kind: { not: 'BANK_ENTRY' } }, include: { items: true }, orderBy: { clearedOn: 'asc' }, take: 300 }),
        firstStatementFrom(tx, bankAccountId),
        lastApprovedAsOf(tx, bankAccountId),
      ]);
      const pIds = proposals.flatMap((p) => p.items);
      const [pLines, pGl] = await Promise.all([
        tx.bankStatementLine.findMany({ where: { id: { in: pIds.filter((i) => i.statementLineId).map((i) => i.statementLineId!) } } }),
        glItems(tx, bank, { lineIds: pIds.filter((i) => i.journalLineId).map((i) => i.journalLineId!) }),
      ]);
      const pl = new Map(pLines.map((l) => [l.id, l]));
      const pg = new Map(pGl.map((g) => [g.id, g]));
      const firstIso = first ? iso(first) : null;
      return {
        bankAccount: bank,
        firstStatementFrom: firstIso,
        lastApprovedAsOf: approved ? iso(approved) : null,
        statementLines: statementLines.map((l) => ({ ...l, txnDate: iso(l.txnDate), amount: s4(d(l.amount.toString())) })),
        glLines: gl.map((g) => ({ id: g.id, journalId: g.journalId, journalNo: g.journalNo, date: g.date, amount: s4(g.amount), description: g.description, sourceEntityType: g.sourceEntityType, beforeStatements: !!firstIso && g.date < firstIso })),
        proposals: proposals.map((p) => ({
          id: p.id,
          kind: p.kind,
          matchKey: p.matchKey,
          clearedOn: iso(p.clearedOn),
          total: s4(d(p.statementTotal.toString())),
          statementLines: p.items.filter((i) => i.statementLineId).map((i) => { const l = pl.get(i.statementLineId!)!; return { id: l.id, txnDate: iso(l.txnDate), amount: s4(d(l.amount.toString())), reference: l.reference, description: l.description }; }),
          glLines: p.items.filter((i) => i.journalLineId).map((i) => { const g = pg.get(i.journalLineId!)!; return { id: g.id, date: g.date, amount: s4(g.amount), journalNo: g.journalNo, description: g.description }; }),
        })),
      };
    });
  }

  async listMatches(user: AuthUser, bankAccountId: string, q: { status?: CbMatchStatus; take?: number }) {
    return this.prisma.tx(async (tx) => {
      const bank = await bankAccountFor(tx, user, bankAccountId, Permission.CASH_READ);
      const rows = await tx.cbMatch.findMany({ where: { bankAccountId, ...(q.status ? { status: q.status } : {}) }, include: { items: true }, orderBy: { createdAt: 'desc' }, take: Math.min(q.take ?? 200, 500) });
      const lineIds = rows.flatMap((r) => r.items.filter((i) => i.statementLineId).map((i) => i.statementLineId!));
      const glIds = rows.flatMap((r) => r.items.filter((i) => i.journalLineId).map((i) => i.journalLineId!));
      const [lines, gl] = await Promise.all([tx.bankStatementLine.findMany({ where: { id: { in: lineIds } } }), glItems(tx, bank, { lineIds: glIds })]);
      const lm = new Map(lines.map((l) => [l.id, l]));
      const gm = new Map(gl.map((g) => [g.id, g]));
      return rows.map((r) => ({
        ...r,
        clearedOn: iso(r.clearedOn),
        statementLines: r.items.filter((i) => i.statementLineId).map((i) => { const l = lm.get(i.statementLineId!)!; return { id: l.id, txnDate: iso(l.txnDate), amount: s4(d(l.amount.toString())), reference: l.reference, description: l.description }; }),
        glLines: r.items.filter((i) => i.journalLineId).map((i) => { const g = gm.get(i.journalLineId!); return g ? { id: g.id, date: g.date, amount: s4(g.amount), journalNo: g.journalNo, description: g.description } : null; }).filter(Boolean),
        items: undefined,
      }));
    });
  }
}
