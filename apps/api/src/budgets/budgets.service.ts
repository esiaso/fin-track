import { Injectable } from '@nestjs/common';
import { BudgetRevisionKind } from '@prisma/client';
import { d, Decimal, Permission, positionFigures } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { CommitmentsService } from './commitments.service';
import { assertApprovalLimit, dec, lockBudgets, s4, voteHeadFigures } from './budgets-common';

export interface BudgetLineInput {
  voteHeadId: string;
  amount: string;
  notes?: string;
}

export interface BudgetInput {
  companyId: string;
  fiscalYear: number;
  name: string;
  startDate?: string;
  endDate?: string;
  notes?: string;
  lines: BudgetLineInput[];
}

export interface RevisionInput {
  kind: BudgetRevisionKind;
  reason: string;
  effectiveDate: string;
  lines: { voteHeadId: string; amount: string }[];
}

const SOD = (what: string) => new DomainError('SOD_VIOLATION', `The person who prepared the ${what} cannot approve it`, 403);

/**
 * Appropriations. A budget is prepared (DRAFT) and approved by a different person within their approval limit;
 * after approval it changes only through revisions (supplementary, virement that nets to zero, reduction), each
 * maker-checker. Current appropriation = original + approved revisions.
 */
@Injectable()
export class BudgetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly commitments: CommitmentsService,
  ) {}

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.BUDGET_READ, companyId);
    const rows = await this.prisma.budget.findMany({ where: { companyId }, orderBy: [{ fiscalYear: 'desc' }, { createdAt: 'desc' }], include: { lines: true, _count: { select: { revisions: true } } } });
    return rows.map((b) => ({ ...b, lines: undefined, lineCount: b.lines.length, original: s4(b.lines.reduce((a, l) => a.plus(dec(l.original)), d(0))), current: s4(b.lines.reduce((a, l) => a.plus(dec(l.original)).plus(dec(l.revised)), d(0))) }));
  }

  async get(user: AuthUser, id: string) {
    const b = await this.prisma.budget.findUnique({
      where: { id },
      include: { lines: { include: { voteHead: { select: { code: true, name: true } } } }, revisions: { orderBy: { createdAt: 'desc' }, include: { lines: true } } },
    });
    if (!b) throw NotFound('Budget', id);
    assertScope(user, Permission.BUDGET_READ, b.companyId);
    b.lines.sort((x, y) => x.voteHead.code.localeCompare(y.voteHead.code));
    return { ...b, lines: b.lines.map((l) => ({ ...l, current: s4(dec(l.original).plus(dec(l.revised))) })) };
  }

  async create(user: AuthUser, input: BudgetInput) {
    assertScope(user, Permission.BUDGET_MANAGE, input.companyId);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: input.companyId } });
    const startDate = input.startDate ?? `${input.fiscalYear}-01-01`;
    const endDate = input.endDate ?? `${input.fiscalYear}-12-31`;
    if (endDate < startDate) throw new DomainError('VALIDATION', 'endDate is before startDate', 422);
    try {
      return await this.prisma.tx(async (tx) => {
        await this.assertLines(tx, input.companyId, input.lines);
        const b = await tx.budget.create({
          data: { companyId: input.companyId, fiscalYear: input.fiscalYear, name: input.name, startDate: new Date(startDate), endDate: new Date(endDate), currency: company.baseCurrency, notes: input.notes, createdBy: user.id },
        });
        await tx.budgetLine.createMany({ data: input.lines.map((l) => ({ budgetId: b.id, voteHeadId: l.voteHeadId, original: s4(d(l.amount)), notes: l.notes })) });
        await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_CREATED', entityType: 'bg_budget', entityId: b.id, companyId: input.companyId, data: { fiscalYear: input.fiscalYear, lines: input.lines.length, total: s4(this.total(input.lines)) } });
        return b;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('BUDGET_EXISTS', `A draft or approved budget for ${input.fiscalYear} already exists`, 409);
      throw e;
    }
  }

  async replaceLines(user: AuthUser, id: string, lines: BudgetLineInput[]) {
    return this.prisma.tx(async (tx) => {
      const b = await this.lockDraft(tx, user, id, Permission.BUDGET_MANAGE);
      await this.assertLines(tx, b.companyId, lines);
      await tx.budgetLine.deleteMany({ where: { budgetId: id } });
      await tx.budgetLine.createMany({ data: lines.map((l) => ({ budgetId: id, voteHeadId: l.voteHeadId, original: s4(d(l.amount)), notes: l.notes })) });
      await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_LINES_REPLACED', entityType: 'bg_budget', entityId: id, companyId: b.companyId, data: { lines: lines.length, total: s4(this.total(lines)) } });
      return tx.budget.findUniqueOrThrow({ where: { id }, include: { lines: true } });
    });
  }

  async approve(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const b = await this.lockDraft(tx, user, id, Permission.BUDGET_APPROVE);
      if (b.createdBy === user.id) throw SOD('budget');
      const lines = await tx.budgetLine.findMany({ where: { budgetId: id } });
      if (!lines.length) throw new DomainError('EMPTY_BUDGET', 'A budget needs at least one vote-head appropriation', 422);
      const total = lines.reduce((a, l) => a.plus(dec(l.original)), d(0));
      await assertApprovalLimit(tx, user, b.companyId, 'BUDGET', total);
      const out = await tx.budget.update({ where: { id }, data: { status: 'APPROVED', approvedBy: user.id, approvedAt: new Date() } });
      // Commitments raised before the budget existed are re-checked against it.
      const waiting = await tx.commitment.findMany({ where: { companyId: b.companyId, exception: 'NO_BUDGET', commitDate: { gte: b.startDate, lte: b.endDate } }, select: { id: true } });
      await this.commitments.flagExceptions(tx, b.companyId, waiting.map((w) => w.id));
      await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_APPROVED', entityType: 'bg_budget', entityId: id, companyId: b.companyId, data: { fiscalYear: b.fiscalYear, total: s4(total) } });
      return out;
    });
  }

  async cancel(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const b = await this.lockDraft(tx, user, id, Permission.BUDGET_MANAGE);
      const out = await tx.budget.update({ where: { id }, data: { status: 'CANCELLED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_CANCELLED', entityType: 'bg_budget', entityId: id, companyId: b.companyId, data: { reason } });
      return out;
    });
  }

  /** Year-end: an approved budget stops accepting revisions. */
  async close(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const b = await tx.budget.findUnique({ where: { id } });
      if (!b) throw NotFound('Budget', id);
      assertScope(user, Permission.BUDGET_APPROVE, b.companyId);
      await lockBudgets(tx, b.companyId);
      if (b.status !== 'APPROVED') throw new DomainError('INVALID_STATUS', `Budget is ${b.status}`, 409);
      const out = await tx.budget.update({ where: { id }, data: { status: 'CLOSED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_CLOSED', entityType: 'bg_budget', entityId: id, companyId: b.companyId, data: { reason } });
      return out;
    });
  }

  // ───────────── revisions ─────────────

  async createRevision(user: AuthUser, budgetId: string, input: RevisionInput) {
    return this.prisma.tx(async (tx) => {
      const b = await tx.budget.findUnique({ where: { id: budgetId } });
      if (!b) throw NotFound('Budget', budgetId);
      assertScope(user, Permission.BUDGET_MANAGE, b.companyId);
      await lockBudgets(tx, b.companyId);
      if (b.status !== 'APPROVED') throw new DomainError('INVALID_STATUS', 'Only an approved budget can be revised', 409);
      const eff = new Date(input.effectiveDate);
      if (eff < b.startDate || eff > b.endDate) throw new DomainError('VALIDATION', 'effectiveDate is outside the budget year', 422);
      this.assertRevisionShape(input);
      await this.assertVoteHeads(tx, b.companyId, input.lines.map((l) => l.voteHeadId));
      const n = await tx.budgetRevision.count({ where: { budgetId } });
      const rev = await tx.budgetRevision.create({ data: { budgetId, revNo: `REV-${String(n + 1).padStart(3, '0')}`, kind: input.kind, reason: input.reason, effectiveDate: eff, createdBy: user.id } });
      await tx.budgetRevisionLine.createMany({ data: input.lines.map((l) => ({ revisionId: rev.id, voteHeadId: l.voteHeadId, amount: s4(d(l.amount)) })) });
      await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_REVISION_CREATED', entityType: 'bg_revision', entityId: rev.id, companyId: b.companyId, data: { budgetId, kind: input.kind, lines: input.lines } });
      return tx.budgetRevision.findUniqueOrThrow({ where: { id: rev.id }, include: { lines: true } });
    });
  }

  /**
   * Approve a revision (different person, within the BUDGET_REVISION limit on the gross amount moved). A reduction or
   * virement may not take a vote head below what is already pre-committed, committed, received or spent.
   */
  async approveRevision(user: AuthUser, revisionId: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.budgetRevision.findUnique({ where: { id: revisionId }, include: { budget: true } });
      if (!r0) throw NotFound('Budget revision', revisionId);
      assertScope(user, Permission.BUDGET_APPROVE, r0.budget.companyId);
      await lockBudgets(tx, r0.budget.companyId);
      const r = await tx.budgetRevision.findUniqueOrThrow({ where: { id: revisionId }, include: { lines: true, budget: true } });
      if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Revision is ${r.status}`, 409);
      if (r.budget.status !== 'APPROVED') throw new DomainError('INVALID_STATUS', `Budget is ${r.budget.status}`, 409);
      if (r.createdBy === user.id) throw SOD('revision');
      const gross = r.lines.reduce((a, l) => a.plus(Decimal.max(dec(l.amount), d(0))), d(0));
      const down = r.lines.reduce((a, l) => a.plus(Decimal.max(dec(l.amount).neg(), d(0))), d(0));
      await assertApprovalLimit(tx, user, r.budget.companyId, 'BUDGET_REVISION', Decimal.max(gross, down));
      const current = new Map((await tx.budgetLine.findMany({ where: { budgetId: r.budgetId } })).map((b) => [b.voteHeadId, dec(b.original).plus(dec(b.revised))]));
      for (const l of r.lines) {
        if ((current.get(l.voteHeadId) ?? d(0)).plus(dec(l.amount)).lt(0)) {
          throw new DomainError('INSUFFICIENT_AVAILABLE', 'Revision would take a vote head below zero appropriation', 409, { voteHeadId: l.voteHeadId });
        }
      }
      for (const l of r.lines) {
        // not an upsert: INSERT .. ON CONFLICT checks the insert row's CHECK constraint first
        if (current.has(l.voteHeadId)) await tx.budgetLine.update({ where: { budgetId_voteHeadId: { budgetId: r.budgetId, voteHeadId: l.voteHeadId } }, data: { revised: { increment: l.amount } } });
        else await tx.budgetLine.create({ data: { budgetId: r.budgetId, voteHeadId: l.voteHeadId, original: 0, revised: l.amount } });
      }
      const reduced = r.lines.filter((l) => dec(l.amount).lt(0)).map((l) => l.voteHeadId);
      if (reduced.length) {
        const figs = await voteHeadFigures(tx, r.budget, reduced);
        const short = figs.filter((f) => positionFigures(f).available.lt(0) || positionFigures(f).current.lt(0));
        if (short.length) {
          const heads = await tx.voteHead.findMany({ where: { id: { in: short.map((s) => s.voteHeadId) } } });
          throw new DomainError('INSUFFICIENT_AVAILABLE', `Revision would take ${heads.map((h) => h.code).join(', ')} below what is already committed or spent`, 409, {
            voteHeads: short.map((s) => ({ voteHeadId: s.voteHeadId, available: s4(positionFigures(s).available) })),
          });
        }
      }
      const out = await tx.budgetRevision.update({ where: { id: revisionId }, data: { status: 'APPROVED', approvedBy: user.id, approvedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_REVISION_APPROVED', entityType: 'bg_revision', entityId: revisionId, companyId: r.budget.companyId, data: { budgetId: r.budgetId, kind: r.kind, gross: s4(gross) } });
      return out;
    });
  }

  async rejectRevision(user: AuthUser, revisionId: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const r = await tx.budgetRevision.findUnique({ where: { id: revisionId }, include: { budget: true } });
      if (!r) throw NotFound('Budget revision', revisionId);
      assertScope(user, Permission.BUDGET_APPROVE, r.budget.companyId);
      if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Revision is ${r.status}`, 409);
      const out = await tx.budgetRevision.update({ where: { id: revisionId }, data: { status: 'REJECTED', approvedBy: user.id, approvedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_REVISION_REJECTED', entityType: 'bg_revision', entityId: revisionId, companyId: r.budget.companyId, data: { reason } });
      return out;
    });
  }

  // ───────────── helpers ─────────────

  private total(lines: { amount: string }[]) {
    return lines.reduce((a, l) => a.plus(d(l.amount)), d(0));
  }

  private assertRevisionShape(input: RevisionInput) {
    const ids = input.lines.map((l) => l.voteHeadId);
    if (new Set(ids).size !== ids.length) throw new DomainError('VALIDATION', 'Each vote head may appear once per revision', 422);
    const amts = input.lines.map((l) => d(l.amount));
    if (amts.some((a) => a.isZero())) throw new DomainError('VALIDATION', 'Revision amounts must be non-zero', 422);
    if (input.kind === 'SUPPLEMENTARY' && amts.some((a) => a.lt(0))) throw new DomainError('VALIDATION', 'A supplementary budget only adds to vote heads', 422);
    if (input.kind === 'REDUCTION' && amts.some((a) => a.gt(0))) throw new DomainError('VALIDATION', 'A reduction only takes from vote heads', 422);
    if (input.kind === 'VIREMENT') {
      if (input.lines.length < 2 || !amts.some((a) => a.gt(0)) || !amts.some((a) => a.lt(0))) throw new DomainError('VALIDATION', 'A virement moves appropriation from at least one vote head to another', 422);
      const net = amts.reduce((a, x) => a.plus(x), d(0));
      if (!net.isZero()) throw new DomainError('VIREMENT_NOT_BALANCED', `A virement must net to zero (nets to ${net.toFixed(2)})`, 422);
    }
  }

  private async assertLines(tx: Tx, companyId: string, lines: BudgetLineInput[]) {
    const ids = lines.map((l) => l.voteHeadId);
    if (new Set(ids).size !== ids.length) throw new DomainError('VALIDATION', 'Each vote head may appear once per budget', 422);
    if (lines.some((l) => d(l.amount).lt(0))) throw new DomainError('VALIDATION', 'Appropriations cannot be negative', 422);
    await this.assertVoteHeads(tx, companyId, ids);
  }

  private async assertVoteHeads(tx: Tx, companyId: string, ids: string[]) {
    if (!ids.length) return;
    const found = await tx.voteHead.findMany({ where: { id: { in: ids }, companyId, active: true } });
    if (found.length !== new Set(ids).size) throw new DomainError('VALIDATION', 'Unknown or inactive vote head', 422);
  }

  private async lockDraft(tx: Tx, user: AuthUser, id: string, perm: Permission) {
    const b0 = await tx.budget.findUnique({ where: { id } });
    if (!b0) throw NotFound('Budget', id);
    assertScope(user, perm, b0.companyId);
    await lockBudgets(tx, b0.companyId);
    const b = await tx.budget.findUniqueOrThrow({ where: { id } });
    if (b.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Budget is ${b.status}`, 409);
    return b;
  }
}
