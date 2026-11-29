import { Injectable } from '@nestjs/common';
import { d, Decimal, lineTargets, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { JournalsService } from '../ledger/journals.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { DoctorEntitlementsService } from './entitlements.service';
import { DOCTOR_ADVANCES, WHT_PAYABLE, assertApprovalLimit, bankKeyFor, dec, iso, lockDoctorLedger, resolveAccounts, s4, sumDec } from './doctors-common';

export interface Eligibility {
  doctorId: string;
  /** Sum of what the doctor's open advance-model lines can still support (advancePct x collectible share - received). */
  lineCapacity: string;
  advanceLimit: string;
  /** Outstanding pre-collection advances (paid - recovered). */
  outstanding: string;
  /** min(lineCapacity, advanceLimit - outstanding - approved-but-unpaid). */
  eligible: string;
  pendingApproved: string;
  lines: { id: string; invoiceNumber: string; invoiceDate: string; capacity: string }[];
}

/**
 * Pre-collection advances (RETENTION_ADVANCE / HYBRID_ADVANCE contracts only). An advance needs an approved limit on
 * the doctor, is capped by what the doctor's uncollected fee lines can support, and is allocated to those lines FIFO
 * when paid, so it is recovered from the first collections on them. DRAFT -> APPROVED (checker) -> PAID (pay-execute).
 */
@Injectable()
export class DoctorAdvancesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
    private readonly entitlements: DoctorEntitlementsService,
  ) {}

  async eligibility(user: AuthUser, doctorId: string): Promise<Eligibility> {
    const doc = await this.prisma.doctor.findUnique({ where: { id: doctorId } });
    if (!doc) throw NotFound('Doctor', doctorId);
    assertScope(user, Permission.DOCTORS_READ, doc.companyId);
    return this.eligibilityIn(this.prisma as unknown as Tx, doctorId);
  }

  async eligibilityIn(tx: Tx, doctorId: string, excludeAdvanceId?: string): Promise<Eligibility> {
    const doc = await tx.doctor.findUniqueOrThrow({ where: { id: doctorId } });
    const lines = await tx.doctorFeeLine.findMany({ where: { doctorId, status: 'OPEN', advancePct: { gt: 0 } }, orderBy: [{ invoiceDate: 'asc' }, { createdAt: 'asc' }] });
    const caps = lines.map((l) => ({
      l,
      cap: lineTargets({ sharePct: dec(l.sharePct), advancePct: dec(l.advancePct), billed: dec(l.billed), collected: dec(l.collected), writtenOff: dec(l.writtenOff), allocated: dec(l.advanceAllocated), recoveryBase: dec(l.recoveryBase), closed: false }).advanceCapacity,
    }));
    const all = await tx.doctorFeeLine.aggregate({ where: { doctorId }, _sum: { advanceAllocated: true, recovered: true } });
    const outstanding = dec(all._sum.advanceAllocated).minus(dec(all._sum.recovered));
    const pending = await tx.doctorAdvance.aggregate({ where: { doctorId, kind: 'ADVANCE', status: 'APPROVED', ...(excludeAdvanceId ? { id: { not: excludeAdvanceId } } : {}) }, _sum: { amount: true } });
    const pendingApproved = dec(pending._sum.amount);
    const lineCapacity = sumDec(caps, (c) => c.cap);
    const room = Decimal.max(0, dec(doc.advanceLimit).minus(outstanding).minus(pendingApproved));
    const eligible = Decimal.max(0, Decimal.min(lineCapacity.minus(pendingApproved), room));
    return {
      doctorId,
      lineCapacity: s4(lineCapacity),
      advanceLimit: s4(dec(doc.advanceLimit)),
      outstanding: s4(outstanding),
      pendingApproved: s4(pendingApproved),
      eligible: s4(eligible),
      lines: caps.filter((c) => c.cap.gt(0)).map((c) => ({ id: c.l.id, invoiceNumber: c.l.invoiceNumber, invoiceDate: iso(c.l.invoiceDate), capacity: s4(c.cap) })),
    };
  }

  private assertEligible(e: Eligibility, amount: Decimal, code: string) {
    if (d(e.advanceLimit).lte(0)) throw new DomainError('NO_ADVANCE_LIMIT', `Doctor ${code} has no approved advance limit`, 409);
    if (amount.gt(d(e.eligible))) {
      throw new DomainError('OVER_ALLOCATION', `Advance ${amount.toFixed(2)} exceeds what ${code} is eligible for (${d(e.eligible).toFixed(2)}: line capacity ${d(e.lineCapacity).toFixed(2)}, limit ${d(e.advanceLimit).toFixed(2)}, outstanding ${d(e.outstanding).toFixed(2)})`, 409, e);
    }
  }

  async list(user: AuthUser, companyId: string, filter: { doctorId?: string; status?: string; kind?: string }) {
    assertScope(user, Permission.DOCTORS_READ, companyId);
    return this.prisma.doctorAdvance.findMany({
      where: { companyId, ...(filter.doctorId ? { doctorId: filter.doctorId } : {}), ...(filter.status ? { status: filter.status as never } : {}), ...(filter.kind ? { kind: filter.kind as never } : {}) },
      include: { doctor: { select: { code: true, name: true } }, allocations: { select: { feeLineId: true, amount: true } } },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
  }

  async create(user: AuthUser, input: { doctorId: string; amount: string; reason: string }) {
    const doc = await this.prisma.doctor.findUnique({ where: { id: input.doctorId } });
    if (!doc) throw NotFound('Doctor', input.doctorId);
    assertScope(user, Permission.DOCTORS_MANAGE, doc.companyId);
    const amount = d(input.amount);
    if (amount.lte(0)) throw new DomainError('VALIDATION', 'Amount must be positive', 422);
    return this.prisma.tx(async (tx) => {
      await lockDoctorLedger(tx, doc.companyId);
      this.assertEligible(await this.eligibilityIn(tx, doc.id), amount, doc.code);
      const a = await tx.doctorAdvance.create({ data: { companyId: doc.companyId, doctorId: doc.id, kind: 'ADVANCE', amount: s4(amount), reason: input.reason, createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_ADVANCE_REQUESTED', entityType: 'dr_advance', entityId: a.id, companyId: doc.companyId, data: { doctor: doc.code, amount: s4(amount) } });
      return a;
    });
  }

  private async lockAdvance(tx: Tx, id: string) {
    const a = await tx.doctorAdvance.findUnique({ where: { id }, include: { doctor: true } });
    if (!a) throw NotFound('Advance', id);
    return a;
  }

  async approve(user: AuthUser, id: string) {
    const head = await this.prisma.doctorAdvance.findUnique({ where: { id } });
    if (!head) throw NotFound('Advance', id);
    assertScope(user, Permission.DOCTORS_APPROVE, head.companyId);
    return this.prisma.tx(async (tx) => {
      await lockDoctorLedger(tx, head.companyId);
      const a = await this.lockAdvance(tx, id);
      if (a.kind !== 'ADVANCE' || a.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Advance is ${a.status}`, 409);
      if (a.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The requester cannot approve their own advance', 403);
      await assertApprovalLimit(tx, user, a.companyId, 'DOCTOR_ADVANCE', dec(a.amount));
      this.assertEligible(await this.eligibilityIn(tx, a.doctorId, a.id), dec(a.amount), a.doctor.code);
      const out = await tx.doctorAdvance.update({ where: { id }, data: { status: 'APPROVED', approvedBy: user.id, approvedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_ADVANCE_APPROVED', entityType: 'dr_advance', entityId: id, companyId: a.companyId });
      return out;
    });
  }

  async cancel(user: AuthUser, id: string, reason: string) {
    const head = await this.prisma.doctorAdvance.findUnique({ where: { id } });
    if (!head) throw NotFound('Advance', id);
    assertScope(user, Permission.DOCTORS_MANAGE, head.companyId);
    return this.prisma.tx(async (tx) => {
      await lockDoctorLedger(tx, head.companyId);
      const a = await this.lockAdvance(tx, id);
      if (a.kind !== 'ADVANCE' || !['DRAFT', 'APPROVED'].includes(a.status)) throw new DomainError('INVALID_STATUS', `Advance is ${a.status}`, 409);
      const out = await tx.doctorAdvance.update({ where: { id }, data: { status: 'CANCELLED', reason: `${a.reason ?? ''} | cancelled: ${reason}`.slice(0, 500) } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_ADVANCE_CANCELLED', entityType: 'dr_advance', entityId: id, companyId: a.companyId, data: { reason } });
      return out;
    });
  }

  /**
   * Record the bank payment of an approved advance: refresh entitlements, re-check eligibility under the company lock,
   * allocate FIFO to the doctor's uncollected lines and post DR 1310 advances (gross) / CR bank (net) / CR WHT.
   */
  async pay(user: AuthUser, id: string, input: { reference: string; valueDate?: string }) {
    const head = await this.prisma.doctorAdvance.findUnique({ where: { id } });
    if (!head) throw NotFound('Advance', id);
    assertScope(user, Permission.DOCTORS_PAY_EXECUTE, head.companyId);
    return this.prisma.tx(async (tx) => {
      await lockDoctorLedger(tx, head.companyId);
      const a = await this.lockAdvance(tx, id);
      if (a.status === 'PAID') return a; // idempotent repeat
      if (a.kind !== 'ADVANCE' || a.status !== 'APPROVED') throw new DomainError('INVALID_STATUS', `Advance is ${a.status}`, 409);
      if (a.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The requester cannot pay their own advance', 403);
      const valueDate = input.valueDate ?? iso(new Date());
      await this.entitlements.syncInTx(tx, user.id, a.companyId, valueDate);
      const elig = await this.eligibilityIn(tx, a.doctorId, a.id);
      const amount = dec(a.amount);
      this.assertEligible(elig, amount, a.doctor.code);

      // FIFO allocation to uncollected lines; the recovery base moves so the advance comes back from the next collections.
      let left = amount;
      const allocs: { feeLineId: string; amount: Decimal; facilityId: string }[] = [];
      for (const c of elig.lines) {
        if (left.lte(0)) break;
        const x = Decimal.min(left, d(c.capacity));
        const l = await tx.doctorFeeLine.findUniqueOrThrow({ where: { id: c.id } });
        await tx.doctorFeeLine.update({ where: { id: l.id }, data: { advanceAllocated: s4(dec(l.advanceAllocated).plus(x)), recoveryBase: s4(dec(l.accrued).minus(dec(l.recovered))) } });
        allocs.push({ feeLineId: l.id, amount: x, facilityId: l.facilityId });
        left = left.minus(x);
      }
      if (left.gt(0)) throw new DomainError('OVER_ALLOCATION', 'Advance could not be fully allocated to uncollected fee lines', 409);
      await tx.doctorAdvanceAllocation.createMany({ data: allocs.map((x) => ({ advanceId: a.id, feeLineId: x.feeLineId, amount: s4(x.amount) })) });

      const wht = amount.times(dec(a.doctor.withholdingRate)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const net = amount.minus(wht);
      const bankKey = bankKeyFor(a.doctor.payeeMethod);
      const acct = await resolveAccounts(tx, a.companyId, [DOCTOR_ADVANCES, WHT_PAYABLE, bankKey]);
      const company = await tx.company.findUniqueOrThrow({ where: { id: a.companyId } });
      const dims = { doctor_ref: a.doctor.code, advance_id: a.id, bank_reference: input.reference };
      const lines = [
        ...allocs.map((x) => ({ accountId: acct.get(DOCTOR_ADVANCES)!, currency: company.baseCurrency, debit: s4(x.amount), credit: '0', facilityId: x.facilityId, description: `Pre-collection advance ${a.doctor.code}`, dimensions: dims })),
        { accountId: acct.get(bankKey)!, currency: company.baseCurrency, debit: '0', credit: s4(net), description: `Advance to ${a.doctor.name} ${input.reference}`, dimensions: dims },
      ];
      if (wht.gt(0)) lines.push({ accountId: acct.get(WHT_PAYABLE)!, currency: company.baseCurrency, debit: '0', credit: s4(wht), description: `Withholding tax on advance ${a.doctor.code}`, dimensions: dims });
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: a.companyId,
        journalDate: valueDate,
        description: `Doctor advance ${a.doctor.code} ${input.reference}`,
        idempotencyKey: `DOCFEE_ADVANCE:${a.id}`,
        source: 'FINTRACK',
        sourceEntityType: 'dr_advance',
        sourceEntityId: a.id,
        lines,
      });
      const out = await tx.doctorAdvance.update({ where: { id }, data: { status: 'PAID', paidAt: new Date(), reference: input.reference, withholding: s4(wht), journalId: journal.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_ADVANCE_PAID', entityType: 'dr_advance', entityId: id, companyId: a.companyId, data: { gross: s4(amount), withholding: s4(wht), net: s4(net), lines: allocs.length } });
      return out;
    });
  }
}
