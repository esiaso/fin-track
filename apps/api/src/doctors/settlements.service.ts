import { Injectable } from '@nestjs/common';
import { Doctor } from '@prisma/client';
import { d, Decimal, guaranteeTopUp, guaranteeUnits, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { JournalsService, LineInput } from '../ledger/journals.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { DoctorEntitlementsService } from './entitlements.service';
import { DOCTOR_ADVANCES, DOCTOR_FEE_EXPENSE, DOCTOR_FUND, WHT_PAYABLE, assertApprovalLimit, bankKeyFor, dec, iso, lockDoctorLedger, nextDocNo, periodRange, resolveAccounts, s4, sumDec } from './doctors-common';

interface Computed {
  doctor: Doctor;
  balance: Decimal;
  topUp: Decimal;
  topUpRecoverable: Decimal;
  units: number;
  periodAccrued: Decimal;
  gross: Decimal;
  withholding: Decimal;
  net: Decimal;
}

/**
 * Settlement runs pay doctors what their fund holds (collection-backed entitlements less recoveries), plus any
 * guaranteed-minimum top-up for the period. DRAFT -> APPROVED (checker; top-ups post) -> per-doctor PAID / FAILED
 * (pay-execute; DR 2200 fund / CR bank net / CR WHT) -> COMPLETED. One run in preparation per company.
 */
@Injectable()
export class DoctorSettlementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
    private readonly entitlements: DoctorEntitlementsService,
  ) {}

  /** Fund balance per doctor = sum of fund movements (accruals + top-ups - recoveries - disbursements). */
  async balances(tx: Tx | PrismaService, companyId: string) {
    const rows = await tx.doctorFundMovement.groupBy({ by: ['doctorId'], where: { companyId }, _sum: { amount: true } });
    return new Map(rows.map((r) => [r.doctorId, dec(r._sum.amount)]));
  }

  private async compute(tx: Tx, companyId: string, periodCode: string, excludeRunId?: string): Promise<Computed[]> {
    const { from, to } = periodRange(periodCode);
    const doctors = await tx.doctor.findMany({ where: { companyId, active: true }, orderBy: { code: 'asc' } });
    const bal = await this.balances(tx, companyId);
    const out: Computed[] = [];
    for (const doctor of doctors) {
      const balance = bal.get(doctor.id) ?? d(0);
      // Guaranteed minimum for the period (once per doctor and period).
      let topUp = d(0);
      let recoverable = d(0);
      let units = 0;
      let periodAccrued = d(0);
      const gl = await this.entitlements.guaranteeLines(tx, doctor.id, from, to);
      if (gl.length) {
        const prior = await tx.doctorSettlementLine.aggregate({ where: { doctorId: doctor.id, topUp: { gt: 0 }, run: { periodCode, status: { in: ['APPROVED', 'COMPLETED'] }, ...(excludeRunId ? { id: { not: excludeRunId } } : {}) } }, _sum: { topUp: true } });
        const contracts = new Map((await tx.doctorContract.findMany({ where: { id: { in: [...new Set(gl.map((l) => l.contractId!))] } } })).map((c) => [c.id, c]));
        let guarantee = d(0);
        for (const [cid, c] of contracts) {
          const ls = gl.filter((l) => l.contractId === cid && l.status !== 'REVERSED');
          const u = guaranteeUnits(c.guaranteeUnit!, ls.map((l) => ({ invoiceDate: iso(l.invoiceDate) })));
          units += u;
          guarantee = guarantee.plus(dec(c.guaranteeRate).times(u));
        }
        periodAccrued = sumDec(gl, (l) => dec(l.accrued));
        if (dec(prior._sum.topUp).isZero()) {
          topUp = guaranteeTopUp(guarantee, periodAccrued, d(0));
          const uncollected = sumDec(gl.filter((l) => l.status === 'OPEN'), (l) => Decimal.max(0, dec(l.sharePct).times(dec(l.billed).minus(dec(l.writtenOff))).toDecimalPlaces(4).minus(dec(l.accrued))));
          recoverable = Decimal.min(topUp, uncollected);
        }
      }
      const gross = balance.plus(topUp);
      if (gross.lte(0)) continue;
      const withholding = gross.times(dec(doctor.withholdingRate)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      out.push({ doctor, balance, topUp, topUpRecoverable: recoverable, units, periodAccrued, gross, withholding, net: gross.minus(withholding) });
    }
    return out;
  }

  private lineData(c: Computed) {
    return { doctorId: c.doctor.id, balance: s4(c.balance), topUp: s4(c.topUp), topUpRecoverable: s4(c.topUpRecoverable), guaranteeUnits: c.units, gross: s4(c.gross), withholding: s4(c.withholding), net: s4(c.net) };
  }

  async create(user: AuthUser, input: { companyId: string; periodCode: string; payDate: string }) {
    assertScope(user, Permission.DOCTORS_MANAGE, input.companyId);
    try {
      return await this.prisma.tx(async (tx) => {
        await lockDoctorLedger(tx, input.companyId);
        const active = await tx.doctorSettlementRun.findFirst({ where: { companyId: input.companyId, status: { in: ['DRAFT', 'APPROVED'] } } });
        if (active) throw new DomainError('RUN_IN_PROGRESS', `Settlement run ${active.runNo} is still ${active.status}; complete or cancel it first`, 409);
        await this.entitlements.syncInTx(tx, user.id, input.companyId, input.payDate);
        const computed = await this.compute(tx, input.companyId, input.periodCode);
        if (!computed.length) throw new DomainError('NOTHING_TO_SETTLE', 'No doctor has a positive fund balance or guarantee top-up', 409);
        const runNo = await nextDocNo(tx, input.companyId, 'DOCTOR_SETTLEMENT', 'DFR');
        const run = await tx.doctorSettlementRun.create({ data: { companyId: input.companyId, runNo, periodCode: input.periodCode, payDate: new Date(input.payDate), createdBy: user.id, lines: { create: computed.map((c) => this.lineData(c)) } } });
        await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_SETTLEMENT_CREATED', entityType: 'dr_settlement_run', entityId: run.id, companyId: input.companyId, data: { runNo, doctors: computed.length, gross: s4(sumDec(computed, (c) => c.gross)) } });
        return this.load(tx, run.id);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('RUN_IN_PROGRESS', 'Another settlement run is in preparation', 409);
      throw e;
    }
  }

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.DOCTORS_READ, companyId);
    const runs = await this.prisma.doctorSettlementRun.findMany({ where: { companyId }, include: { lines: true }, orderBy: { createdAt: 'desc' }, take: 200 });
    return runs.map((r) => ({ ...r, lines: undefined, doctors: r.lines.length, gross: s4(sumDec(r.lines, (l) => dec(l.gross))), withholding: s4(sumDec(r.lines, (l) => dec(l.withholding))), net: s4(sumDec(r.lines, (l) => dec(l.net))), topUps: s4(sumDec(r.lines, (l) => dec(l.topUp))), paid: r.lines.filter((l) => l.status === 'PAID').length, failed: r.lines.filter((l) => l.status === 'FAILED').length }));
  }

  async get(user: AuthUser, id: string) {
    const r = await this.prisma.doctorSettlementRun.findUnique({ where: { id } });
    if (!r) throw NotFound('Settlement run', id);
    assertScope(user, Permission.DOCTORS_READ, r.companyId);
    return this.load(this.prisma as unknown as Tx, id);
  }

  private async load(tx: Tx, id: string) {
    const r = await tx.doctorSettlementRun.findUniqueOrThrow({ where: { id }, include: { lines: true } });
    const doctors = new Map((await tx.doctor.findMany({ where: { id: { in: r.lines.map((l) => l.doctorId) } }, select: { id: true, code: true, name: true, payeeMethod: true, payeeLast4: true } })).map((x) => [x.id, x]));
    const lines = r.lines.map((l) => ({ ...l, doctor: doctors.get(l.doctorId) })).sort((a, b) => (a.doctor?.code ?? '').localeCompare(b.doctor?.code ?? ''));
    return { ...r, lines, totals: { gross: s4(sumDec(r.lines, (l) => dec(l.gross))), withholding: s4(sumDec(r.lines, (l) => dec(l.withholding))), net: s4(sumDec(r.lines, (l) => dec(l.net))), topUps: s4(sumDec(r.lines, (l) => dec(l.topUp))) } };
  }

  /** Checker approval: refreshes the figures to the current fund balances, enforces limits and posts guarantee top-ups. */
  async approve(user: AuthUser, id: string) {
    const head = await this.prisma.doctorSettlementRun.findUnique({ where: { id } });
    if (!head) throw NotFound('Settlement run', id);
    assertScope(user, Permission.DOCTORS_APPROVE, head.companyId);
    return this.prisma.tx(async (tx) => {
      await lockDoctorLedger(tx, head.companyId);
      const run = await tx.doctorSettlementRun.findUniqueOrThrow({ where: { id }, include: { lines: true } });
      if (run.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Run is ${run.status}`, 409);
      if (run.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The preparer cannot approve their own settlement run', 403);
      await this.entitlements.syncInTx(tx, user.id, run.companyId, iso(run.payDate));
      const inRun = new Set(run.lines.map((l) => l.doctorId));
      const computed = (await this.compute(tx, run.companyId, run.periodCode, run.id)).filter((c) => inRun.has(c.doctor.id));
      if (!computed.length) throw new DomainError('NOTHING_TO_SETTLE', 'Fund balances changed: nothing is payable any more; cancel the run', 409);
      await assertApprovalLimit(tx, user, run.companyId, 'DOCTOR_SETTLEMENT', sumDec(computed, (c) => c.gross));
      await tx.doctorSettlementLine.deleteMany({ where: { runId: id } });
      await tx.doctorSettlementLine.createMany({ data: computed.map((c) => ({ runId: id, ...this.lineData(c) })) });

      const tops = computed.filter((c) => c.topUp.gt(0));
      if (tops.length) {
        const company = await tx.company.findUniqueOrThrow({ where: { id: run.companyId } });
        const acct = await resolveAccounts(tx, run.companyId, [DOCTOR_FUND, DOCTOR_ADVANCES, DOCTOR_FEE_EXPENSE]);
        const lines: LineInput[] = [];
        for (const c of tops) {
          const dims = { doctor_ref: c.doctor.code, settlement_run: run.runNo, period: run.periodCode, guarantee_units: c.units };
          if (c.topUpRecoverable.gt(0)) lines.push({ accountId: acct.get(DOCTOR_ADVANCES)!, currency: company.baseCurrency, debit: s4(c.topUpRecoverable), credit: '0', description: `Guarantee top-up recoverable from later collections ${c.doctor.code}`, dimensions: dims });
          const expensed = c.topUp.minus(c.topUpRecoverable);
          if (expensed.gt(0)) lines.push({ accountId: acct.get(DOCTOR_FEE_EXPENSE)!, currency: company.baseCurrency, debit: s4(expensed), credit: '0', description: `Guaranteed minimum shortfall ${c.doctor.code}`, dimensions: dims });
          lines.push({ accountId: acct.get(DOCTOR_FUND)!, currency: company.baseCurrency, debit: '0', credit: s4(c.topUp), description: `Guaranteed minimum top-up ${c.doctor.code} ${run.periodCode}`, dimensions: dims });
        }
        const { journal } = await this.journals.postSystemJournal(tx, user.id, {
          companyId: run.companyId,
          journalDate: iso(run.payDate),
          description: `Guaranteed minimum top-ups ${run.periodCode} (${run.runNo})`,
          idempotencyKey: `DOCFEE_TOPUP:${run.id}`,
          source: 'FINTRACK',
          sourceEntityType: 'dr_settlement_run',
          sourceEntityId: run.id,
          lines,
        });
        for (const c of tops) {
          let sourceId: string | null = null;
          if (c.topUpRecoverable.gt(0)) {
            const g = await tx.doctorAdvance.create({ data: { companyId: run.companyId, doctorId: c.doctor.id, kind: 'GUARANTEE', periodCode: run.periodCode, amount: s4(c.topUpRecoverable), baseAccrued: s4(c.periodAccrued), status: 'PAID', reason: `Guaranteed minimum ${run.periodCode}: ${c.units} unit(s)`, runId: run.id, journalId: journal.id, createdBy: run.createdBy, approvedBy: user.id, approvedAt: new Date(), paidAt: new Date() } });
            sourceId = g.id;
          }
          await tx.doctorFundMovement.create({ data: { companyId: run.companyId, doctorId: c.doctor.id, kind: 'TOP_UP', amount: s4(c.topUp), sourceId: sourceId ?? run.id, journalId: journal.id } });
        }
      }
      await tx.doctorSettlementRun.update({ where: { id }, data: { status: 'APPROVED', approvedBy: user.id, approvedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_SETTLEMENT_APPROVED', entityType: 'dr_settlement_run', entityId: id, companyId: run.companyId, data: { doctors: computed.length, gross: s4(sumDec(computed, (c) => c.gross)), topUps: s4(sumDec(tops, (c) => c.topUp)) } });
      return this.load(tx, id);
    });
  }

  async cancel(user: AuthUser, id: string) {
    const head = await this.prisma.doctorSettlementRun.findUnique({ where: { id } });
    if (!head) throw NotFound('Settlement run', id);
    assertScope(user, Permission.DOCTORS_MANAGE, head.companyId);
    return this.prisma.tx(async (tx) => {
      const run = await tx.doctorSettlementRun.findUniqueOrThrow({ where: { id } });
      if (run.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Only a draft run can be cancelled (run is ${run.status})`, 409);
      await tx.doctorSettlementRun.update({ where: { id }, data: { status: 'CANCELLED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'DOCTOR_SETTLEMENT_CANCELLED', entityType: 'dr_settlement_run', entityId: id, companyId: run.companyId });
      return this.load(tx, id);
    });
  }

  /**
   * Bank results per doctor. PENDING -> PAID posts DR fund (gross) / CR bank (net) / CR WHT; PENDING -> FAILED keeps
   * the balance in the fund for the next run; PAID -> FAILED (returned payment) reverses the disbursement journal.
   */
  async recordResults(user: AuthUser, id: string, input: { valueDate?: string; results: { doctorId: string; status: 'PAID' | 'FAILED'; reference?: string; reason?: string }[] }) {
    const head = await this.prisma.doctorSettlementRun.findUnique({ where: { id } });
    if (!head) throw NotFound('Settlement run', id);
    assertScope(user, Permission.DOCTORS_PAY_EXECUTE, head.companyId);
    return this.prisma.tx(async (tx) => {
      await lockDoctorLedger(tx, head.companyId);
      const run = await tx.doctorSettlementRun.findUniqueOrThrow({ where: { id }, include: { lines: true } });
      if (!['APPROVED', 'COMPLETED'].includes(run.status)) throw new DomainError('INVALID_STATUS', `Run is ${run.status}`, 409);
      if (run.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The preparer cannot execute their own settlement run', 403);
      const company = await tx.company.findUniqueOrThrow({ where: { id: run.companyId } });
      const valueDate = input.valueDate ?? iso(run.payDate);
      for (const res of input.results) {
        const line = run.lines.find((l) => l.doctorId === res.doctorId);
        if (!line) throw new DomainError('NOT_FOUND', `Doctor ${res.doctorId} is not in run ${run.runNo}`, 404);
        if (line.status === res.status) continue;
        const doctor = await tx.doctor.findUniqueOrThrow({ where: { id: line.doctorId } });
        if (line.status === 'PENDING' && res.status === 'PAID') {
          const bankKey = bankKeyFor(doctor.payeeMethod);
          const acct = await resolveAccounts(tx, run.companyId, [DOCTOR_FUND, WHT_PAYABLE, bankKey]);
          const dims = { doctor_ref: doctor.code, settlement_run: run.runNo, bank_reference: res.reference ?? null };
          const lines: LineInput[] = [
            { accountId: acct.get(DOCTOR_FUND)!, currency: company.baseCurrency, debit: s4(dec(line.gross)), credit: '0', description: `Doctor fee settlement ${doctor.code} ${run.periodCode}`, dimensions: dims },
            { accountId: acct.get(bankKey)!, currency: company.baseCurrency, debit: '0', credit: s4(dec(line.net)), description: `Payment to ${doctor.name} ${res.reference ?? ''}`.trim(), dimensions: dims },
          ];
          if (dec(line.withholding).gt(0)) lines.push({ accountId: acct.get(WHT_PAYABLE)!, currency: company.baseCurrency, debit: '0', credit: s4(dec(line.withholding)), description: `Withholding tax on professional fees ${doctor.code}`, dimensions: dims });
          const { journal } = await this.journals.postSystemJournal(tx, user.id, { companyId: run.companyId, journalDate: valueDate, description: `Doctor fee settlement ${run.runNo} ${doctor.code}`, idempotencyKey: `DOCFEE_PAY:${line.id}`, source: 'FINTRACK', sourceEntityType: 'dr_settlement_line', sourceEntityId: line.id, lines });
          await tx.doctorFundMovement.create({ data: { companyId: run.companyId, doctorId: doctor.id, kind: 'DISBURSEMENT', amount: s4(dec(line.gross).negated()), sourceId: line.id, journalId: journal.id } });
          await tx.doctorSettlementLine.update({ where: { id: line.id }, data: { status: 'PAID', reference: res.reference ?? null, journalId: journal.id } });
        } else if (line.status === 'PENDING' && res.status === 'FAILED') {
          await tx.doctorSettlementLine.update({ where: { id: line.id }, data: { status: 'FAILED', failureReason: res.reason ?? null } });
        } else if (line.status === 'PAID' && res.status === 'FAILED') {
          const j = await tx.journal.findUniqueOrThrow({ where: { id: line.journalId! }, include: { lines: true } });
          const rev = await this.journals.reverseInTx(tx, j, user.id, `Returned payment ${doctor.code}: ${res.reason ?? 'bank return'}`, valueDate);
          await tx.doctorFundMovement.create({ data: { companyId: run.companyId, doctorId: doctor.id, kind: 'DISBURSEMENT', amount: s4(dec(line.gross)), sourceId: line.id, journalId: rev.id } });
          await tx.doctorSettlementLine.update({ where: { id: line.id }, data: { status: 'FAILED', failureReason: res.reason ?? 'Returned' } });
        } else {
          throw new DomainError('INVALID_STATUS', `Payment to ${doctor.code} is ${line.status}; it cannot become ${res.status}`, 409);
        }
        await this.audit.record(tx, { actorId: user.id, action: `DOCTOR_SETTLEMENT_${res.status}`, entityType: 'dr_settlement_line', entityId: line.id, companyId: run.companyId, data: { doctor: doctor.code, gross: line.gross.toString(), reference: res.reference ?? null } });
      }
      const left = await tx.doctorSettlementLine.count({ where: { runId: id, status: 'PENDING' } });
      if (left === 0 && run.status !== 'COMPLETED') await tx.doctorSettlementRun.update({ where: { id }, data: { status: 'COMPLETED' } });
      return this.load(tx, id);
    });
  }
}
