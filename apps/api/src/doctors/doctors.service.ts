import { Injectable } from '@nestjs/common';
import { DoctorFeeModel, GuaranteeUnit, PaymentMethod } from '@prisma/client';
import { normaliseTerms, Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { decryptPii, encryptPii, last4, mask } from '../common/pii';
import { s4 } from './doctors-common';
import { d } from '@fintrack/shared';
import { logAccess } from '../privacy/access-log';

export interface DoctorInput {
  companyId: string;
  code: string;
  name: string;
  specialty?: string;
  withholdingRate?: string;
  payeeMethod?: PaymentMethod;
  payeeAccount?: string;
  active?: boolean;
}

export interface ContractInput {
  doctorId: string;
  model: DoctorFeeModel;
  effectiveFrom: string;
  effectiveTo?: string;
  sharePct?: string;
  retentionPct?: string;
  advancePct?: string;
  guaranteeUnit?: GuaranteeUnit;
  guaranteeRate?: string;
  rates?: { serviceLine: string; sharePct: string }[];
  notes?: string;
}

const publicDoctor = <T extends { payeeCipher: string | null; payeeLast4: string | null }>(x: T) => {
  const { payeeCipher: _c, ...rest } = x;
  return { ...rest, payeeAccountMasked: x.payeeLast4 ? mask(x.payeeLast4) : null };
};

/** Doctor master data and effective-dated contracts (maker-checker; approved contracts never overlap). */
@Injectable()
export class DoctorsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.DOCTORS_READ, companyId);
    const rows = await this.prisma.doctor.findMany({ where: { companyId }, orderBy: { code: 'asc' }, include: { contracts: { where: { status: { in: ['DRAFT', 'APPROVED'] } }, orderBy: { effectiveFrom: 'desc' }, include: { rates: true } } } });
    return rows.map(publicDoctor);
  }

  async get(user: AuthUser, id: string) {
    const x = await this.prisma.doctor.findUnique({ where: { id }, include: { contracts: { orderBy: { effectiveFrom: 'desc' }, include: { rates: true } } } });
    if (!x) throw NotFound('Doctor', id);
    assertScope(user, Permission.DOCTORS_READ, x.companyId);
    return publicDoctor(x);
  }

  async upsert(user: AuthUser, input: DoctorInput) {
    assertScope(user, Permission.DOCTORS_MANAGE, input.companyId);
    if (input.withholdingRate && (d(input.withholdingRate).lt(0) || d(input.withholdingRate).gte(1))) throw new DomainError('VALIDATION', 'withholdingRate must be in [0, 1)', 422);
    const payee = input.payeeAccount ? { payeeCipher: encryptPii(input.payeeAccount), payeeLast4: last4(input.payeeAccount) } : {};
    try {
      return await this.prisma.tx(async (tx) => {
        const existing = await tx.doctor.findUnique({ where: { companyId_code: { companyId: input.companyId, code: input.code } } });
        const data = {
          name: input.name,
          specialty: input.specialty ?? null,
          ...(input.withholdingRate !== undefined ? { withholdingRate: input.withholdingRate } : {}),
          ...(input.payeeMethod ? { payeeMethod: input.payeeMethod } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
          ...payee,
        };
        const x = existing ? await tx.doctor.update({ where: { id: existing.id }, data }) : await tx.doctor.create({ data: { companyId: input.companyId, code: input.code, ...data } });
        await this.audit.record(tx, { actorId: user.id, action: existing ? 'DOCTOR_UPDATED' : 'DOCTOR_CREATED', entityType: 'dr_doctor', entityId: x.id, companyId: input.companyId, data: { code: x.code, advanceLimit: x.advanceLimit.toString(), withholdingRate: x.withholdingRate.toString(), payeeChanged: !!input.payeeAccount } });
        return publicDoctor(x);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('DUPLICATE_DOCTOR', `Doctor ${input.code} already exists`, 409);
      throw e;
    }
  }

  /** The advance limit caps hospital exposure to a doctor; setting it is a checker decision (doctors:approve). */
  async setAdvanceLimit(user: AuthUser, id: string, limit: string, reason: string) {
    const x = await this.prisma.doctor.findUnique({ where: { id } });
    if (!x) throw NotFound('Doctor', id);
    assertScope(user, Permission.DOCTORS_APPROVE, x.companyId);
    return this.prisma.tx(async (tx) => {
      const out = await tx.doctor.update({ where: { id }, data: { advanceLimit: s4(d(limit)) } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_ADVANCE_LIMIT_SET', entityType: 'dr_doctor', entityId: id, companyId: x.companyId, data: { from: x.advanceLimit.toString(), to: s4(d(limit)), reason } });
      return publicDoctor(out);
    });
  }

  /** Payee account in clear, for payment-file preparation only (pay-execute); access is audit-logged without the value. */
  async revealPayee(user: AuthUser, id: string) {
    const x = await this.prisma.doctor.findUnique({ where: { id } });
    if (!x) throw NotFound('Doctor', id);
    assertScope(user, Permission.DOCTORS_PAY_EXECUTE, x.companyId);
    if (!x.payeeCipher) throw new DomainError('NO_PAYEE', `Doctor ${x.code} has no payee account`, 409);
    await this.prisma.tx(async (tx) => {
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_PAYEE_REVEALED', entityType: 'dr_doctor', entityId: id, companyId: x.companyId });
      await logAccess(tx, user, { companyId: x.companyId, action: 'DECRYPT', subjectType: 'DOCTOR', subjectRef: x.code, resource: `doctors.payee:${id}`, purpose: 'Doctor payment' });
    });
    return { method: x.payeeMethod, account: decryptPii(x.payeeCipher) };
  }

  // ── contracts ──
  async createContract(user: AuthUser, input: ContractInput) {
    const doc = await this.prisma.doctor.findUnique({ where: { id: input.doctorId } });
    if (!doc) throw NotFound('Doctor', input.doctorId);
    assertScope(user, Permission.DOCTORS_MANAGE, doc.companyId);
    const { terms, errors } = normaliseTerms(input);
    if (!terms) throw new DomainError('INVALID_TERMS', errors.join('; '), 422, { errors });
    if (input.effectiveTo && input.effectiveTo < input.effectiveFrom) throw new DomainError('INVALID_TERMS', 'effectiveTo is before effectiveFrom', 422);
    if (input.rates?.length && input.model === 'FULL_COLLECTED') throw new DomainError('INVALID_TERMS', 'FULL_COLLECTED pays 100% on every service line; a fee schedule does not apply', 422);
    for (const r of input.rates ?? []) if (d(r.sharePct).lt(0) || d(r.sharePct).gt(1)) throw new DomainError('INVALID_TERMS', `Share for ${r.serviceLine} must be between 0 and 1`, 422);
    return this.prisma.tx(async (tx) => {
      const c = await tx.doctorContract.create({
        data: {
          companyId: doc.companyId,
          doctorId: doc.id,
          model: input.model,
          effectiveFrom: new Date(input.effectiveFrom),
          effectiveTo: input.effectiveTo ? new Date(input.effectiveTo) : null,
          sharePct: terms.sharePct.toString(),
          retentionPct: terms.retentionPct?.toString() ?? null,
          advancePct: terms.advancePct.toString(),
          guaranteeUnit: terms.guaranteeUnit,
          guaranteeRate: terms.guaranteeRate ? s4(terms.guaranteeRate) : null,
          notes: input.notes ?? null,
          createdBy: user.id,
          rates: input.rates?.length ? { create: input.rates.map((r) => ({ serviceLine: r.serviceLine, sharePct: r.sharePct })) } : undefined,
        },
        include: { rates: true },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_CONTRACT_CREATED', entityType: 'dr_contract', entityId: c.id, companyId: doc.companyId, data: { doctor: doc.code, model: c.model, effectiveFrom: input.effectiveFrom } });
      return c;
    });
  }

  async approveContract(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const c = await tx.doctorContract.findUnique({ where: { id } });
      if (!c) throw NotFound('Contract', id);
      assertScope(user, Permission.DOCTORS_APPROVE, c.companyId);
      // Serialise approvals for one doctor so two overlapping contracts can never both be approved.
      await tx.$queryRaw`SELECT id FROM dr_doctors WHERE id = ${c.doctorId}::uuid FOR UPDATE`;
      const fresh = await tx.doctorContract.findUniqueOrThrow({ where: { id } });
      if (fresh.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Contract is ${fresh.status}`, 409);
      if (fresh.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The preparer cannot approve their own contract', 403);
      const overlap = await tx.doctorContract.findFirst({
        where: {
          doctorId: c.doctorId,
          status: 'APPROVED',
          id: { not: id },
          effectiveFrom: fresh.effectiveTo ? { lte: fresh.effectiveTo } : undefined,
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: fresh.effectiveFrom } }],
        },
      });
      if (overlap) throw new DomainError('CONTRACT_OVERLAP', `Overlaps approved contract from ${overlap.effectiveFrom.toISOString().slice(0, 10)}; end it first`, 409, { contractId: overlap.id });
      const out = await tx.doctorContract.update({ where: { id }, data: { status: 'APPROVED', approvedBy: user.id, approvedAt: new Date() }, include: { rates: true } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_CONTRACT_APPROVED', entityType: 'dr_contract', entityId: id, companyId: c.companyId });
      return out;
    });
  }

  /** End an approved contract (sets effectiveTo). Lines already assigned keep their terms. */
  async endContract(user: AuthUser, id: string, effectiveTo: string) {
    return this.prisma.tx(async (tx) => {
      const c = await tx.doctorContract.findUnique({ where: { id } });
      if (!c) throw NotFound('Contract', id);
      assertScope(user, Permission.DOCTORS_APPROVE, c.companyId);
      if (c.status !== 'APPROVED') throw new DomainError('INVALID_STATUS', `Contract is ${c.status}`, 409);
      if (effectiveTo < c.effectiveFrom.toISOString().slice(0, 10)) throw new DomainError('INVALID_TERMS', 'effectiveTo is before effectiveFrom', 422);
      if (c.effectiveTo && effectiveTo > c.effectiveTo.toISOString().slice(0, 10)) throw new DomainError('INVALID_TERMS', 'A contract can only be shortened; create a new contract to extend', 422);
      const used = await tx.doctorFeeLine.findFirst({ where: { contractId: id, invoiceDate: { gt: new Date(effectiveTo) } } });
      if (used) throw new DomainError('CONTRACT_IN_USE', `Fee line ${used.invoiceNumber} dated after ${effectiveTo} is already under this contract`, 409);
      const out = await tx.doctorContract.update({ where: { id }, data: { effectiveTo: new Date(effectiveTo) }, include: { rates: true } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_CONTRACT_ENDED', entityType: 'dr_contract', entityId: id, companyId: c.companyId, data: { effectiveTo } });
      return out;
    });
  }

  async cancelContract(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const c = await tx.doctorContract.findUnique({ where: { id } });
      if (!c) throw NotFound('Contract', id);
      assertScope(user, Permission.DOCTORS_MANAGE, c.companyId);
      if (c.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Only a draft contract can be cancelled (contract is ${c.status})`, 409);
      const out = await tx.doctorContract.update({ where: { id }, data: { status: 'CANCELLED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_CONTRACT_CANCELLED', entityType: 'dr_contract', entityId: id, companyId: c.companyId });
      return out;
    });
  }
}
