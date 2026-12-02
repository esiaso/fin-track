import { Injectable } from '@nestjs/common';
import { FiscalPeriod, GlReconAccount, GlReconciliation, GlReconItem, ReconFrequency } from '@prisma/client';
import { bankReconItems, d, Decimal, Permission, ReconState, reconDue, reconUnexplained } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { Conflict, DomainError, Forbidden, NotFound } from '../common/errors';
import { ReceivablesService } from '../ar/receivables.service';
import { ApService } from '../ap/ap.service';
import { PayrollRemittancesService } from '../payroll/remittances.service';
import { DoctorReportsService } from '../doctors/reports.service';

const iso = (x: Date) => x.toISOString().slice(0, 10);
const s4 = (v: Decimal) => v.toFixed(4);
const dec = (v: { toString(): string } | null | undefined) => d(v ? v.toString() : 0);

export interface ReconRow {
  registerId: string | null;
  accountId: string;
  code: string;
  name: string;
  type: string;
  frequency: ReconFrequency | null;
  due: boolean;
  preparer: { id: string; name: string | null } | null;
  reviewer: { id: string; name: string | null } | null;
  ledgerBalance: string;
  state: ReconState | 'NOT_IN_REGISTER' | 'NOT_DUE';
  reconciliationId: string | null;
  unexplained: string | null;
}

/**
 * Balance sheet reconciliation register (increment 24, C4). Every balance sheet account has a preparer, a reviewer
 * (never the same person) and a frequency. Each period's reconciliation records the ledger balance at the period end,
 * the supporting balance and the items that explain the difference; the preparer submits it with nothing unexplained
 * and the reviewer signs it off. A reviewed reconciliation is frozen; if the ledger then moves it is shown as stale
 * and no longer counts. Control accounts and bank accounts fill in their support from the existing sub-ledger checks
 * and approved bank reconciliations (A-GOV-02, A-GOV-03).
 */
@Injectable()
export class ReconService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly ar: ReceivablesService,
    private readonly ap: ApService,
    private readonly payroll: PayrollRemittancesService,
    private readonly doctors: DoctorReportsService,
  ) {}

  // ───────────── register ─────────────

  async register(user: AuthUser, companyId: string) {
    assertScope(user, Permission.LEDGER_READ, companyId);
    const [rows, accounts] = await Promise.all([
      this.prisma.glReconAccount.findMany({ where: { companyId } }),
      this.prisma.account.findMany({ where: { companyId, type: { in: ['ASSET', 'LIABILITY', 'EQUITY'] }, isPostable: true }, orderBy: { code: 'asc' }, select: { id: true, code: true, name: true, type: true, controlType: true, active: true } }),
    ]);
    const names = await this.names(rows.flatMap((r) => [r.preparerId, r.reviewerId]));
    const byAccount = new Map(rows.map((r) => [r.accountId, r]));
    const bal = await this.balances(this.prisma, companyId, iso(new Date()));
    return {
      canManage: hasScopedPermission(user, Permission.PERIOD_MANAGE, companyId),
      accounts: accounts.map((a) => {
        const r = byAccount.get(a.id);
        return {
          accountId: a.id, code: a.code, name: a.name, type: a.type, controlType: a.controlType, accountActive: a.active, balance: s4(bal.get(a.id) ?? d(0)),
          entry: r ? { id: r.id, frequency: r.frequency, active: r.active, note: r.note, preparer: { id: r.preparerId, name: names.get(r.preparerId) ?? null }, reviewer: { id: r.reviewerId, name: names.get(r.reviewerId) ?? null } } : null,
        };
      }),
      people: await this.people(companyId),
    };
  }

  /** Active users who can read the ledger for the company: the people who can be named preparer or reviewer. */
  async people(companyId: string) {
    const users = await this.prisma.user.findMany({ where: { active: true, roles: { some: {} } }, select: { id: true, displayName: true, roles: { select: { role: true, companyId: true, facilityId: true } } }, orderBy: { displayName: 'asc' } });
    return users
      .filter((u) => hasScopedPermission({ id: u.id, roles: u.roles } as unknown as AuthUser, Permission.LEDGER_READ, companyId))
      .map((u) => ({ id: u.id, name: u.displayName }));
  }

  async setEntry(user: AuthUser, x: { companyId: string; accountId: string; frequency: ReconFrequency; preparerId: string; reviewerId: string; active?: boolean; note?: string | null }) {
    assertScope(user, Permission.PERIOD_MANAGE, x.companyId);
    if (x.preparerId === x.reviewerId) throw new DomainError('SOD_VIOLATION', 'The reviewer must be a different person from the preparer', 422);
    const a = await this.prisma.account.findUnique({ where: { id: x.accountId } });
    if (!a || a.companyId !== x.companyId) throw NotFound('Account', x.accountId);
    if (!['ASSET', 'LIABILITY', 'EQUITY'].includes(a.type)) throw new DomainError('VALIDATION', `${a.code} is not a balance sheet account`, 422);
    const people = new Set((await this.people(x.companyId)).map((p) => p.id));
    for (const [role, id] of [['preparer', x.preparerId], ['reviewer', x.reviewerId]] as const) if (!people.has(id)) throw new DomainError('VALIDATION', `The ${role} must be an active user who can read this company's ledger`, 422);
    return this.prisma.tx(async (tx) => {
      const prev = await tx.glReconAccount.findUnique({ where: { companyId_accountId: { companyId: x.companyId, accountId: x.accountId } } });
      const data = { frequency: x.frequency, preparerId: x.preparerId, reviewerId: x.reviewerId, active: x.active ?? true, note: x.note ?? null };
      const out = prev ? await tx.glReconAccount.update({ where: { id: prev.id }, data }) : await tx.glReconAccount.create({ data: { ...data, companyId: x.companyId, accountId: x.accountId, createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: prev ? 'RECON_REGISTER_CHANGED' : 'RECON_REGISTER_ADDED', entityType: 'gl_recon_account', entityId: out.id, companyId: x.companyId, data: { account: a.code, ...data, before: prev ? { frequency: prev.frequency, preparerId: prev.preparerId, reviewerId: prev.reviewerId, active: prev.active } : null } });
      return out;
    });
  }

  // ───────────── a period ─────────────

  /** Every balance sheet account for a period: due or not, its reconciliation state and the ledger balance at the period end. */
  async periodRows(db: Tx | PrismaService, p: FiscalPeriod): Promise<ReconRow[]> {
    const end = iso(p.endDate);
    const [register, recs, accounts, bal] = await Promise.all([
      db.glReconAccount.findMany({ where: { companyId: p.companyId } }),
      db.glReconciliation.findMany({ where: { periodId: p.id }, include: { items: true } }),
      db.account.findMany({ where: { companyId: p.companyId, type: { in: ['ASSET', 'LIABILITY', 'EQUITY'] } }, orderBy: { code: 'asc' }, select: { id: true, code: true, name: true, type: true } }),
      this.balances(db, p.companyId, end),
    ]);
    const names = await this.names(register.flatMap((r) => [r.preparerId, r.reviewerId]));
    const reg = new Map(register.map((r) => [r.accountId, r]));
    const rec = new Map(recs.map((r) => [r.registerId, r]));
    const out: ReconRow[] = [];
    for (const a of accounts) {
      const r = reg.get(a.id);
      const ledger = bal.get(a.id) ?? d(0);
      if (!r || !r.active) {
        if (ledger.isZero()) continue;
        out.push({ registerId: r?.id ?? null, accountId: a.id, code: a.code, name: a.name, type: a.type, frequency: r?.frequency ?? null, due: true, preparer: null, reviewer: null, ledgerBalance: s4(ledger), state: 'NOT_IN_REGISTER', reconciliationId: null, unexplained: null });
        continue;
      }
      const due = reconDue(r.frequency, end);
      const x = rec.get(r.id);
      out.push({
        registerId: r.id, accountId: a.id, code: a.code, name: a.name, type: a.type, frequency: r.frequency, due,
        preparer: { id: r.preparerId, name: names.get(r.preparerId) ?? null }, reviewer: { id: r.reviewerId, name: names.get(r.reviewerId) ?? null },
        ledgerBalance: s4(ledger),
        state: x ? this.state(x, ledger) : due ? 'NOT_STARTED' : 'NOT_DUE',
        reconciliationId: x?.id ?? null,
        unexplained: x && x.supportingBalance !== null ? s4(reconUnexplained(x.status === 'DRAFT' ? ledger : dec(x.ledgerBalance), dec(x.supportingBalance), x.items.map((i) => dec(i.amount)))) : null,
      });
    }
    return out;
  }

  async period(user: AuthUser, periodId: string) {
    const p = await this.prisma.fiscalPeriod.findUnique({ where: { id: periodId } });
    if (!p) throw NotFound('Period', periodId);
    assertScope(user, Permission.LEDGER_READ, p.companyId);
    const rows = await this.periodRows(this.prisma, p);
    const due = rows.filter((r) => r.due && r.state !== 'NOT_DUE');
    return {
      period: { id: p.id, code: p.code, endDate: iso(p.endDate), status: p.status },
      summary: { due: due.length, reviewed: due.filter((r) => r.state === 'REVIEWED').length, waiting: due.filter((r) => r.state === 'PREPARED').length, notInRegister: rows.filter((r) => r.state === 'NOT_IN_REGISTER').length },
      rows,
    };
  }

  /** KPI 5.2: accounts due in the period whose reconciliation is reviewed and still matches the ledger. */
  async reviewedShare(companyId: string, periodIds: string[]) {
    let due = 0;
    let reviewed = 0;
    for (const id of periodIds) {
      const p = await this.prisma.fiscalPeriod.findUnique({ where: { id } });
      if (!p || p.companyId !== companyId) continue;
      const rows = (await this.periodRows(this.prisma, p)).filter((r) => r.due && r.state !== 'NOT_DUE');
      due += rows.length;
      reviewed += rows.filter((r) => r.state === 'REVIEWED').length;
    }
    return { due, reviewed };
  }

  // ───────────── one reconciliation ─────────────

  /** The preparer starts the period's reconciliation; control and bank accounts get their support filled in. */
  async start(user: AuthUser, periodId: string, registerId: string) {
    const p = await this.prisma.fiscalPeriod.findUnique({ where: { id: periodId } });
    if (!p) throw NotFound('Period', periodId);
    const r = await this.prisma.glReconAccount.findUnique({ where: { id: registerId } });
    if (!r || r.companyId !== p.companyId) throw NotFound('Register entry', registerId);
    assertScope(user, Permission.LEDGER_READ, p.companyId);
    if (r.preparerId !== user.id) throw Forbidden('Only the named preparer can start this reconciliation');
    if (!r.active) throw new DomainError('INVALID_STATUS', 'This account is no longer in the register', 409);
    if (p.status === 'LOCKED') throw new DomainError('INVALID_STATUS', `Period ${p.code} is locked`, 409);
    const auto = await this.autoSupport(p, r.accountId);
    return this.prisma.tx(async (tx) => {
      const exists = await tx.glReconciliation.findUnique({ where: { registerId_periodId: { registerId, periodId } } });
      if (exists) throw Conflict('ALREADY_STARTED', 'This reconciliation is already started');
      const ledger = (await this.balances(tx, p.companyId, iso(p.endDate), [r.accountId])).get(r.accountId) ?? d(0);
      const rec = await tx.glReconciliation.create({
        data: { companyId: p.companyId, registerId, accountId: r.accountId, periodId, asOf: p.endDate, ledgerBalance: s4(ledger), supportingBalance: auto ? s4(auto.supporting) : null, supportingSource: auto?.source ?? null },
      });
      if (auto?.items.length) await tx.glReconItem.createMany({ data: auto.items.map((i) => ({ reconciliationId: rec.id, description: i.description, reference: i.reference ?? null, amount: s4(i.amount), auto: true, createdBy: user.id })) });
      await this.audit.record(tx, { actorId: user.id, action: 'RECONCILIATION_STARTED', entityType: 'gl_reconciliation', entityId: rec.id, companyId: p.companyId, data: { period: p.code, ledger: s4(ledger), auto: auto?.source ?? null } });
      return rec;
    });
  }

  async get(user: AuthUser, id: string) {
    const x = await this.load(id);
    assertScope(user, Permission.LEDGER_READ, x.companyId);
    const [p, a, live, docs] = await Promise.all([
      this.prisma.fiscalPeriod.findUniqueOrThrow({ where: { id: x.periodId } }),
      this.prisma.account.findUniqueOrThrow({ where: { id: x.accountId }, select: { code: true, name: true, type: true, controlType: true } }),
      this.balances(this.prisma, x.companyId, iso(x.asOf), [x.accountId]).then((m) => m.get(x.accountId) ?? d(0)),
      this.prisma.docFile.count({ where: { entityType: 'RECONCILIATION', entityId: id, removedAt: null } }),
    ]);
    const names = await this.names([x.register.preparerId, x.register.reviewerId, x.preparedBy, x.reviewedBy, ...x.items.map((i) => i.createdBy)]);
    const ledger = x.status === 'DRAFT' ? live : dec(x.ledgerBalance);
    return {
      id: x.id, companyId: x.companyId, status: x.status, state: this.state(x, live),
      period: { id: p.id, code: p.code, endDate: iso(p.endDate), status: p.status },
      account: { id: x.accountId, ...a },
      asOf: iso(x.asOf),
      ledgerBalance: s4(ledger), liveLedgerBalance: s4(live),
      supportingBalance: x.supportingBalance === null ? null : s4(dec(x.supportingBalance)), supportingSource: x.supportingSource,
      unexplained: x.supportingBalance === null ? null : s4(reconUnexplained(ledger, dec(x.supportingBalance), x.items.map((i) => dec(i.amount)))),
      items: x.items.map((i) => ({ id: i.id, description: i.description, reference: i.reference, amount: s4(dec(i.amount)), itemDate: i.itemDate ? iso(i.itemDate) : null, auto: i.auto, createdBy: names.get(i.createdBy) ?? null })),
      preparer: { id: x.register.preparerId, name: names.get(x.register.preparerId) ?? null }, reviewer: { id: x.register.reviewerId, name: names.get(x.register.reviewerId) ?? null },
      preparedBy: x.preparedBy ? names.get(x.preparedBy) ?? null : null, preparedAt: x.preparedAt, reviewedBy: x.reviewedBy ? names.get(x.reviewedBy) ?? null : null, reviewedAt: x.reviewedAt,
      reviewNote: x.reviewNote, returnNote: x.returnNote, documents: docs,
      can: {
        edit: x.status === 'DRAFT' && user.id === x.register.preparerId,
        review: x.status === 'PREPARED' && user.id === x.register.reviewerId && x.preparedBy !== user.id,
        reopen: x.status === 'REVIEWED' && p.status !== 'LOCKED' && (user.id === x.register.preparerId || hasScopedPermission(user, Permission.PERIOD_MANAGE, x.companyId)),
      },
    };
  }

  async setSupport(user: AuthUser, id: string, x: { supportingBalance: string; supportingSource: string }) {
    return this.draftEdit(user, id, async (tx, rec) => {
      await tx.glReconciliation.update({ where: { id }, data: { supportingBalance: s4(d(x.supportingBalance)), supportingSource: x.supportingSource.trim() } });
      return { action: 'RECONCILIATION_SUPPORT_SET', data: { before: rec.supportingBalance?.toString() ?? null, after: x.supportingBalance, source: x.supportingSource } };
    });
  }

  async addItem(user: AuthUser, id: string, x: { description: string; reference?: string | null; amount: string; itemDate?: string | null }) {
    if (d(x.amount).isZero()) throw new DomainError('VALIDATION', 'An explaining item needs an amount', 422);
    return this.draftEdit(user, id, async (tx) => {
      const it = await tx.glReconItem.create({ data: { reconciliationId: id, description: x.description.trim(), reference: x.reference?.trim() || null, amount: s4(d(x.amount)), itemDate: x.itemDate ? new Date(x.itemDate) : null, createdBy: user.id } });
      return { action: 'RECONCILIATION_ITEM_ADDED', data: { itemId: it.id, description: it.description, amount: x.amount } };
    });
  }

  async removeItem(user: AuthUser, id: string, itemId: string) {
    return this.draftEdit(user, id, async (tx) => {
      const it = await tx.glReconItem.findUnique({ where: { id: itemId } });
      if (!it || it.reconciliationId !== id) throw NotFound('Item', itemId);
      await tx.glReconItem.delete({ where: { id: itemId } });
      return { action: 'RECONCILIATION_ITEM_REMOVED', data: { description: it.description, amount: it.amount.toString(), auto: it.auto } };
    });
  }

  /** Submit for review: the ledger balance is re-read and recorded, and nothing may be left unexplained. */
  async prepare(user: AuthUser, id: string) {
    return this.mutate(id, async (tx, x, p) => {
      if (x.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', 'Only a draft can be submitted', 409);
      if (user.id !== x.register.preparerId) throw Forbidden('Only the named preparer can submit this reconciliation');
      if (x.supportingBalance === null) throw new DomainError('VALIDATION', 'Enter the supporting balance first', 422);
      const ledger = (await this.balances(tx, x.companyId, iso(x.asOf), [x.accountId])).get(x.accountId) ?? d(0);
      const left = reconUnexplained(ledger, dec(x.supportingBalance), x.items.map((i) => dec(i.amount)));
      if (!left.isZero()) throw new DomainError('UNEXPLAINED_DIFFERENCE', `${left.toFixed(2)} is still unexplained: add items that explain it`, 422, { unexplained: s4(left) });
      await tx.glReconciliation.update({ where: { id }, data: { status: 'PREPARED', ledgerBalance: s4(ledger), preparedBy: user.id, preparedAt: new Date(), returnNote: null } });
      await this.audit.record(tx, { actorId: user.id, action: 'RECONCILIATION_PREPARED', entityType: 'gl_reconciliation', entityId: id, companyId: x.companyId, data: { period: p.code, ledger: s4(ledger), supporting: x.supportingBalance!.toString() } });
    });
  }

  async review(user: AuthUser, id: string, note?: string | null) {
    return this.mutate(id, async (tx, x, p) => {
      if (x.status !== 'PREPARED') throw new DomainError('INVALID_STATUS', 'Only a submitted reconciliation can be reviewed', 409);
      if (user.id !== x.register.reviewerId) throw Forbidden('Only the named reviewer can review this reconciliation');
      if (x.preparedBy === user.id) throw new DomainError('SOD_VIOLATION', 'You prepared this reconciliation; someone else must review it', 403);
      const ledger = (await this.balances(tx, x.companyId, iso(x.asOf), [x.accountId])).get(x.accountId) ?? d(0);
      if (!ledger.eq(dec(x.ledgerBalance))) throw new DomainError('LEDGER_MOVED', `The ledger balance moved from ${dec(x.ledgerBalance).toFixed(2)} to ${ledger.toFixed(2)} after it was prepared: return it to the preparer`, 409);
      await tx.glReconciliation.update({ where: { id }, data: { status: 'REVIEWED', reviewedBy: user.id, reviewedAt: new Date(), reviewNote: note?.trim() || null } });
      await this.audit.record(tx, { actorId: user.id, action: 'RECONCILIATION_REVIEWED', entityType: 'gl_reconciliation', entityId: id, companyId: x.companyId, data: { period: p.code, ledger: s4(ledger), note: note ?? null } });
    });
  }

  async sendBack(user: AuthUser, id: string, note: string) {
    if (!note?.trim()) throw new DomainError('REASON_REQUIRED', 'Say what needs to change');
    return this.mutate(id, async (tx, x, p) => {
      if (x.status !== 'PREPARED') throw new DomainError('INVALID_STATUS', 'Only a submitted reconciliation can be returned', 409);
      if (user.id !== x.register.reviewerId) throw Forbidden('Only the named reviewer can return this reconciliation');
      await tx.glReconciliation.update({ where: { id }, data: { status: 'DRAFT', returnNote: note.trim() } });
      await this.audit.record(tx, { actorId: user.id, action: 'RECONCILIATION_RETURNED', entityType: 'gl_reconciliation', entityId: id, companyId: x.companyId, data: { period: p.code, note: note.trim() } });
    });
  }

  /** Reopen a reviewed reconciliation (the ledger moved, or support changed); it must be prepared and reviewed again. */
  async reopen(user: AuthUser, id: string, note: string) {
    if (!note?.trim()) throw new DomainError('REASON_REQUIRED', 'Say why the reconciliation is being reopened');
    return this.mutate(id, async (tx, x, p) => {
      if (x.status !== 'REVIEWED') throw new DomainError('INVALID_STATUS', 'Only a reviewed reconciliation can be reopened', 409);
      if (p.status === 'LOCKED') throw new DomainError('INVALID_STATUS', `Period ${p.code} is locked`, 409);
      if (user.id !== x.register.preparerId && !hasScopedPermission(user, Permission.PERIOD_MANAGE, x.companyId)) throw Forbidden('Only the preparer or the finance controller can reopen it');
      await tx.glReconciliation.update({ where: { id }, data: { status: 'DRAFT', reviewedBy: null, reviewedAt: null, reviewNote: null, preparedBy: null, preparedAt: null, returnNote: note.trim() } });
      await this.audit.record(tx, { actorId: user.id, action: 'RECONCILIATION_REOPENED', entityType: 'gl_reconciliation', entityId: id, companyId: x.companyId, data: { period: p.code, note: note.trim(), reviewedLedger: x.ledgerBalance.toString() } });
    });
  }

  // ───────────── helpers ─────────────

  private state(x: Pick<GlReconciliation, 'status' | 'ledgerBalance'>, liveLedger: Decimal): ReconState {
    if (x.status === 'DRAFT') return 'DRAFT';
    if (!liveLedger.eq(dec(x.ledgerBalance))) return x.status === 'REVIEWED' ? 'STALE' : 'PREPARED';
    return x.status;
  }

  /** Base-currency balances (debit positive) of balance sheet accounts at a date, from posted and reversed journals. */
  async balances(db: Tx | PrismaService, companyId: string, asOf: string, accountIds?: string[]) {
    const rows = await db.journalLine.groupBy({
      by: ['accountId'],
      where: { journal: { companyId, status: { in: ['POSTED', 'REVERSED'] }, journalDate: { lte: new Date(asOf) } }, ...(accountIds ? { accountId: { in: accountIds } } : {}) },
      _sum: { baseDebit: true, baseCredit: true },
    });
    return new Map(rows.map((r) => [r.accountId, dec(r._sum.baseDebit).minus(dec(r._sum.baseCredit))]));
  }

  /**
   * Support for control and bank accounts. A control account is posted only by its sub-ledger, so the difference the
   * sub-ledger check shows today is the difference at the period end too (A-GOV-02): support = ledger − that difference.
   * A bank account uses the approved bank reconciliation dated on the period end, with its reconciling items (A-GOV-03).
   */
  private async autoSupport(p: FiscalPeriod, accountId: string): Promise<{ supporting: Decimal; source: string; items: { description: string; reference?: string; amount: Decimal }[] } | null> {
    const a = await this.prisma.account.findUniqueOrThrow({ where: { id: accountId } });
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: p.companyId }, select: { baseCurrency: true } });
    const ledger = (await this.balances(this.prisma, p.companyId, iso(p.endDate), [accountId])).get(accountId) ?? d(0);
    const bank = await this.prisma.bankAccount.findFirst({ where: { accountId } });
    if (bank) {
      if (bank.currency !== company.baseCurrency) return null;
      const rec = await this.prisma.cbReconciliation.findFirst({ where: { bankAccountId: bank.id, status: 'APPROVED', asOfDate: p.endDate }, orderBy: { preparedAt: 'desc' } });
      if (!rec) return null;
      return {
        supporting: dec(rec.statementBalance),
        source: `Bank statement balance per the approved bank reconciliation at ${iso(rec.asOfDate)}`,
        items: bankReconItems({ depositsInTransit: dec(rec.depositsInTransit), unpresentedPayments: dec(rec.unpresentedPayments), unrecordedCredits: dec(rec.unrecordedCredits), unrecordedDebits: dec(rec.unrecordedDebits) }).map((i) => ({ ...i, reference: 'Bank reconciliation' })),
      };
    }
    const checks: [string, () => Promise<{ accountId?: string; code: string; currency?: string; glBalance: string; subledgerBalance: string }[]>][] = [
      ['Receivables sub-ledger', () => this.ar.reconcile(p.companyId)],
      ['Payables sub-ledger', () => this.ap.reconcile(p.companyId)],
      ['Payroll sub-ledger', () => this.payroll.reconcile(p.companyId)],
      ["Doctors' fund sub-ledger", () => this.doctors.reconcile(p.companyId)],
    ];
    if (a.controlType === 'NONE') return null;
    const live = (await this.balances(this.prisma, p.companyId, '9999-12-31', [accountId])).get(accountId) ?? d(0);
    for (const [source, run] of checks) {
      const rows = (await run()).filter((r) => (r.accountId ? r.accountId === accountId : r.code === a.code));
      if (!rows.length) continue;
      // Only a base-currency account can be compared in base amounts.
      if (rows.some((r) => r.currency && r.currency !== company.baseCurrency && !(d(r.glBalance).isZero() && d(r.subledgerBalance).isZero()))) return null;
      const g = rows.reduce((s, r) => s.plus(d(r.glBalance)), d(0));
      const sub = rows.reduce((s, r) => s.plus(d(r.subledgerBalance)), d(0));
      // The checks show liabilities either debit positive or credit positive; the ledger figure tells which.
      const sign = g.eq(live) && !live.isZero() ? 1 : g.eq(live.negated()) && !live.isZero() ? -1 : live.isZero() && sub.isZero() ? 1 : 0;
      if (!sign) return null;
      const difference = live.minus(sub.times(sign));
      return { supporting: ledger.minus(difference), source: `${source} (FinTrack check)`, items: [] };
    }
    return null;
  }

  private async load(id: string) {
    const x = await this.prisma.glReconciliation.findUnique({ where: { id }, include: { items: { orderBy: { createdAt: 'asc' } }, register: true } });
    if (!x) throw NotFound('Reconciliation', id);
    return x;
  }

  /** Lock the reconciliation row, then run fn and return the row as it now stands. */
  private async mutate(id: string, fn: (tx: Tx, x: GlReconciliation & { items: GlReconItem[]; register: GlReconAccount }, p: FiscalPeriod) => Promise<void>) {
    return this.prisma.tx(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM gl_reconciliations WHERE id = ${id}::uuid FOR UPDATE`;
      if (!locked.length) throw NotFound('Reconciliation', id);
      const x = await tx.glReconciliation.findUniqueOrThrow({ where: { id }, include: { items: true, register: true } });
      const p = await tx.fiscalPeriod.findUniqueOrThrow({ where: { id: x.periodId } });
      await fn(tx, x, p);
      return tx.glReconciliation.findUniqueOrThrow({ where: { id } });
    });
  }

  private async draftEdit(user: AuthUser, id: string, fn: (tx: Tx, x: GlReconciliation) => Promise<{ action: string; data: unknown }>) {
    return this.mutate(id, async (tx, x, p) => {
      assertScope(user, Permission.LEDGER_READ, x.companyId);
      if (x.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', 'Only a draft reconciliation can be changed', 409);
      if (user.id !== x.register.preparerId) throw Forbidden('Only the named preparer can change this reconciliation');
      if (p.status === 'LOCKED') throw new DomainError('INVALID_STATUS', `Period ${p.code} is locked`, 409);
      const { action, data } = await fn(tx, x);
      await this.audit.record(tx, { actorId: user.id, action, entityType: 'gl_reconciliation', entityId: id, companyId: x.companyId, data: data as Record<string, unknown> });
    });
  }

  private async names(ids: (string | null)[]) {
    const list = [...new Set(ids.filter((x): x is string => !!x))];
    return new Map((await this.prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
  }
}
