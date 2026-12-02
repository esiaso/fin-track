import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { d, paymentPlanState, Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { Conflict, DomainError, NotFound } from '../common/errors';
import { assertApprovalLimit, dec, iso, itemOpen, s4, sumDec } from '../ar/ar-common';
import { nextDocNo } from '../payroll/payroll-common';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { RulesService } from '../treasury/rules.service';

const today = () => new Date().toISOString().slice(0, 10);

export interface PlanInput {
  companyId: string;
  party: 'PAYER' | 'PATIENT';
  payerId?: string;
  patientRef?: string;
  currency?: string;
  note?: string;
  instalments: { dueDate: string; amount: string }[];
}

/**
 * Payment plans (Increment 22): instalments agreed with a debtor for their open balance. One person proposes, another
 * approves within their approval limit (document type AR_PAYMENT_PLAN, so larger plans need a more senior approver).
 * An active plan pauses dunning letters for that payer. Kept or broken is worked out from cash allocated to the
 * debtor after approval, like promises to pay.
 */
@Injectable()
export class PlansService {
  private readonly log = new Logger(PlansService.name);
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly rules: RulesService) {}

  private debtorWhere(p: { party: 'PAYER' | 'PATIENT'; payerId?: string | null; patientRef?: string | null }): Prisma.ArItemWhereInput {
    return p.party === 'PAYER' ? { party: 'PAYER', payerId: p.payerId! } : { party: 'PATIENT', patientRef: p.patientRef! };
  }

  async propose(user: AuthUser, x: PlanInput) {
    assertScope(user, Permission.AR_MANAGE, x.companyId);
    if ((x.party === 'PAYER') !== !!x.payerId || (x.party === 'PATIENT') !== !!x.patientRef) throw new DomainError('VALIDATION', 'Give a payer for a payer plan or a patient reference for a patient plan', 422);
    const maxInstalments = (await this.rules.value(this.prisma, x.companyId, 'PLAN_MAX_INSTALMENTS')).toNumber();
    if (!x.instalments.length || x.instalments.length > maxInstalments) throw new DomainError('VALIDATION', `A plan has 1 to ${maxInstalments} instalments`, 422);
    const dates = x.instalments.map((i) => i.dueDate);
    if (dates.some((dt, i) => i && dt <= dates[i - 1])) throw new DomainError('VALIDATION', 'Instalment dates must be in order, one per date', 422);
    if (dates[0] < today()) throw new DomainError('VALIDATION', 'The first instalment cannot be in the past', 422);
    if (x.instalments.some((i) => d(i.amount).lte(0))) throw new DomainError('VALIDATION', 'Every instalment must be more than zero', 422);
    if (x.payerId) {
      const p = await this.prisma.payer.findUnique({ where: { id: x.payerId } });
      if (!p || p.companyId !== x.companyId) throw NotFound('Payer', x.payerId);
    }
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: x.companyId } });
    const currency = x.currency ?? company.baseCurrency;
    const items = await this.prisma.arItem.findMany({ where: { companyId: x.companyId, currency, status: { in: ['POSTED', 'PARTIALLY_SETTLED'] }, ...this.debtorWhere(x) } });
    const open = sumDec(items, (i) => itemOpen(i));
    const total = x.instalments.reduce((a, i) => a.plus(d(i.amount)), d(0));
    if (total.gt(open)) throw new DomainError('OVER_BALANCE', `The plan (${total.toFixed(2)}) is more than the open balance (${open.toFixed(2)} ${currency})`, 422);
    const live = await this.prisma.paymentPlan.count({ where: { companyId: x.companyId, status: { in: ['DRAFT', 'ACTIVE'] }, party: x.party, payerId: x.payerId ?? null, patientRef: x.patientRef ?? null } });
    if (live) throw Conflict('PLAN_EXISTS', 'This debtor already has a plan awaiting approval or active');
    return this.prisma.tx(async (tx) => {
      const planNo = await nextDocNo(tx, x.companyId, 'AR_PAYMENT_PLAN', 'PPL');
      const plan = await tx.paymentPlan.create({
        data: {
          companyId: x.companyId, planNo, party: x.party, payerId: x.payerId ?? null, patientRef: x.patientRef ?? null, currency, total: s4(total), note: x.note, proposedBy: user.id,
          instalments: { create: x.instalments.map((i, n) => ({ seq: n + 1, dueDate: new Date(i.dueDate), amount: i.amount })) },
        },
        include: { instalments: true },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PAYMENT_PLAN_PROPOSED', entityType: 'ar_payment_plan', entityId: plan.id, companyId: x.companyId, data: { planNo, total: s4(total), instalments: x.instalments.length } });
      return plan;
    });
  }

  async decide(user: AuthUser, id: string, approve: boolean, note?: string) {
    return this.prisma.tx(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM ar_payment_plans WHERE id = ${id}::uuid FOR UPDATE`;
      if (!row) throw NotFound('Payment plan', id);
      const p = await tx.paymentPlan.findUniqueOrThrow({ where: { id } });
      assertScope(user, Permission.AR_APPROVE, p.companyId);
      if (p.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `This plan is ${p.status.toLowerCase()}`);
      if (p.proposedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who proposed a plan cannot approve or reject it', 403);
      if (!approve && (!note || note.trim().length < 3)) throw new DomainError('VALIDATION', 'Give a reason for rejecting', 422);
      if (approve) await assertApprovalLimit(tx, user, p.companyId, 'AR_PAYMENT_PLAN', dec(p.total), { currency: p.currency, date: today() });
      const out = await tx.paymentPlan.update({ where: { id }, data: { status: approve ? 'ACTIVE' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), decisionNote: note } });
      await this.audit.record(tx, { actorId: user.id, action: approve ? 'AR_PAYMENT_PLAN_APPROVED' : 'AR_PAYMENT_PLAN_REJECTED', entityType: 'ar_payment_plan', entityId: id, companyId: p.companyId, data: { planNo: p.planNo, total: p.total.toString(), note: note ?? null } });
      return out;
    });
  }

  async cancel(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const p = await tx.paymentPlan.findUnique({ where: { id } });
      if (!p) throw NotFound('Payment plan', id);
      assertScope(user, Permission.AR_MANAGE, p.companyId);
      if (!['DRAFT', 'ACTIVE'].includes(p.status)) throw Conflict('INVALID_STATUS', `This plan is ${p.status.toLowerCase()}`);
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PAYMENT_PLAN_CANCELLED', entityType: 'ar_payment_plan', entityId: id, companyId: p.companyId, data: { planNo: p.planNo, reason } });
      return tx.paymentPlan.update({ where: { id }, data: { status: 'CANCELLED', decisionNote: reason } });
    });
  }

  async list(user: AuthUser, companyId: string, status?: string) {
    assertScope(user, Permission.AR_READ, companyId);
    await this.evaluateCompany(companyId);
    const rows = await this.prisma.paymentPlan.findMany({ where: { companyId, status: status as never }, include: { instalments: { orderBy: { seq: 'asc' } } }, orderBy: { proposedAt: 'desc' }, take: 300 });
    const payers = new Map((await this.prisma.payer.findMany({ where: { companyId }, select: { id: true, code: true, name: true } })).map((p) => [p.id, p]));
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.flatMap((r) => [r.proposedBy, r.decidedBy]).filter((x): x is string => !!x))] } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    return rows.map((r) => ({
      ...r, payer: r.payerId ? payers.get(r.payerId) ?? null : null, proposedByName: users.get(r.proposedBy) ?? null, decidedByName: r.decidedBy ? users.get(r.decidedBy) ?? null : null,
      nextDue: r.instalments.find((i) => iso(i.dueDate) >= today()) ?? null,
    }));
  }

  /** Re-check active plans: completed once collections reach the total, broken when a date passes short. */
  async evaluateCompany(companyId: string, asOf = today()) {
    const plans = await this.prisma.paymentPlan.findMany({ where: { companyId, status: 'ACTIVE' }, include: { instalments: true } });
    for (const p of plans) {
      const allocs = await this.prisma.arAllocation.findMany({ where: { reversedAt: null, createdAt: { gte: p.decidedAt ?? p.proposedAt }, item: { companyId, currency: p.currency, ...this.debtorWhere({ party: p.party, payerId: p.payerId, patientRef: p.patientRef }) } } });
      const collected = sumDec(allocs, (a) => dec(a.amount));
      const st = paymentPlanState(p.instalments.map((i) => ({ dueDate: iso(i.dueDate), amount: dec(i.amount) })), collected, asOf);
      const status = st.state === 'ACTIVE' ? 'ACTIVE' : st.state;
      if (status !== p.status || !collected.eq(dec(p.collected)) || !st.shortBy.eq(dec(p.shortBy))) {
        await this.prisma.tx(async (tx) => {
          await tx.paymentPlan.update({ where: { id: p.id }, data: { status, collected: s4(collected), shortBy: s4(st.shortBy), evaluatedAt: new Date() } });
          if (status !== p.status) {
            await this.audit.record(tx, { actorId: SYSTEM_ACTOR_ID, action: status === 'BROKEN' ? 'AR_PAYMENT_PLAN_BROKEN' : 'AR_PAYMENT_PLAN_COMPLETED', entityType: 'ar_payment_plan', entityId: p.id, companyId, data: { planNo: p.planNo, collected: s4(collected), shortBy: s4(st.shortBy) } });
          }
        });
      }
    }
  }

  async evaluateAll() {
    for (const c of await this.prisma.company.findMany({ where: { active: true }, select: { id: true } })) {
      try {
        await this.evaluateCompany(c.id);
      } catch (err) {
        this.log.error(err);
      }
    }
  }
}
