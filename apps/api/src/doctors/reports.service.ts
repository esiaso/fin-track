import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { NotFound } from '../common/errors';
import { DOCTOR_ADVANCES, DOCTOR_FUND, dec, iso, s4, sumDec } from './doctors-common';
import { DoctorAdvancesService } from './advances.service';
import { logAccess } from '../privacy/access-log';

/**
 * Read models. Every figure keeps the five notions apart:
 *   earned      doctor share of what was billed (memo, not recognised)
 *   payable     fund balance: share of matched collections + top-ups - recoveries - disbursements (account 2200)
 *   eligible    what may be paid now: positive fund balance, plus advance headroom under an approved limit
 *   disbursed   cash actually paid (net) and tax withheld
 *   exposure    advances and guarantee top-ups not yet recovered from collections (account 1310)
 */
@Injectable()
export class DoctorReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly advances: DoctorAdvancesService,
  ) {}

  async positions(user: AuthUser, companyId: string) {
    assertScope(user, Permission.DOCTORS_READ, companyId);
    const doctors = await this.prisma.doctor.findMany({ where: { companyId }, orderBy: { code: 'asc' }, include: { contracts: { where: { status: 'APPROVED' }, orderBy: { effectiveFrom: 'desc' }, take: 1 } } });
    const lines = await this.prisma.doctorFeeLine.groupBy({ by: ['doctorId'], where: { companyId, doctorId: { not: null }, status: { notIn: ['UNCONTRACTED', 'REVERSED'] } }, _sum: { billed: true, collected: true, accrued: true, advanceAllocated: true, recovered: true }, _count: { _all: true } });
    const earnedRows = await this.prisma.$queryRaw<{ doctor_id: string; earned: Prisma.Decimal }[]>`
      SELECT doctor_id, SUM(ROUND(share_pct * billed, 4)) AS earned FROM dr_fee_lines
       WHERE company_id = ${companyId}::uuid AND doctor_id IS NOT NULL AND status NOT IN ('UNCONTRACTED', 'REVERSED') GROUP BY doctor_id`;
    const earned = new Map(earnedRows.map((r) => [r.doctor_id, dec(r.earned)]));
    const fund = await this.prisma.doctorFundMovement.groupBy({ by: ['doctorId', 'kind'], where: { companyId }, _sum: { amount: true } });
    const guarantees = await this.prisma.doctorAdvance.findMany({ where: { companyId, kind: 'GUARANTEE', status: 'PAID' }, select: { doctorId: true, amount: true, recovered: true, released: true } });
    const paid = await this.prisma.doctorSettlementLine.groupBy({ by: ['doctorId'], where: { status: 'PAID', run: { companyId } }, _sum: { net: true, withholding: true } });
    const advPaid = await this.prisma.doctorAdvance.groupBy({ by: ['doctorId'], where: { companyId, kind: 'ADVANCE', status: 'PAID' }, _sum: { amount: true, withholding: true } });
    const uncontracted = await this.prisma.doctorFeeLine.groupBy({ by: ['doctorRef'], where: { companyId, status: 'UNCONTRACTED' }, _count: { _all: true } });
    const out = [];
    for (const doc of doctors) {
      const l = lines.find((x) => x.doctorId === doc.id);
      const mv = (k: string) => dec(fund.find((f) => f.doctorId === doc.id && f.kind === k)?._sum.amount);
      const balance = ['ACCRUAL', 'TOP_UP', 'RECOVERY', 'DISBURSEMENT'].reduce((s, k) => s.plus(mv(k)), d(0));
      const advExposure = dec(l?._sum.advanceAllocated).minus(dec(l?._sum.recovered));
      const gExposure = sumDec(guarantees.filter((g) => g.doctorId === doc.id), (g) => dec(g.amount).minus(dec(g.recovered)).minus(dec(g.released)));
      const p = paid.find((x) => x.doctorId === doc.id);
      const a = advPaid.find((x) => x.doctorId === doc.id);
      const elig = await this.advances.eligibilityIn(this.prisma as never, doc.id);
      out.push({
        doctorId: doc.id,
        code: doc.code,
        name: doc.name,
        specialty: doc.specialty,
        model: doc.contracts[0]?.model ?? null,
        active: doc.active,
        feeLines: l?._count._all ?? 0,
        billed: s4(dec(l?._sum.billed)),
        collected: s4(dec(l?._sum.collected)),
        earned: s4(earned.get(doc.id) ?? d(0)),
        accrued: s4(mv('ACCRUAL')),
        topUps: s4(mv('TOP_UP')),
        recovered: s4(mv('RECOVERY').negated()),
        payable: s4(balance),
        eligibleSettlement: s4(Decimal.max(0, balance)),
        eligibleAdvance: elig.eligible,
        advanceLimit: s4(dec(doc.advanceLimit)),
        disbursedNet: s4(dec(p?._sum.net).plus(dec(a?._sum.amount)).minus(dec(a?._sum.withholding))),
        withholding: s4(dec(p?._sum.withholding).plus(dec(a?._sum.withholding))),
        exposureAdvances: s4(advExposure),
        exposureGuarantee: s4(gExposure),
        exposure: s4(advExposure.plus(gExposure)),
        overpaid: balance.lt(0),
      });
    }
    return { doctors: out, uncontracted: uncontracted.map((u) => ({ doctorRef: u.doctorRef, lines: u._count._all, knownDoctor: doctors.some((x) => x.code === u.doctorRef) })) };
  }

  async summary(user: AuthUser, companyId: string) {
    const [{ doctors, uncontracted }, recon, lastSync, runs, advances, contracts] = await Promise.all([
      this.positions(user, companyId),
      this.reconciliation(user, companyId),
      this.prisma.doctorFeeSync.findFirst({ where: { companyId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.doctorSettlementRun.count({ where: { companyId, status: { in: ['DRAFT', 'APPROVED'] } } }),
      this.prisma.doctorAdvance.count({ where: { companyId, kind: 'ADVANCE', status: { in: ['DRAFT', 'APPROVED'] } } }),
      this.prisma.doctorContract.count({ where: { companyId, status: 'DRAFT' } }),
    ]);
    const sum = (k: keyof (typeof doctors)[number]) => s4(sumDec(doctors, (x) => d(String(x[k]))));
    return {
      doctors: doctors.length,
      earned: sum('earned'),
      collected: sum('collected'),
      accrued: sum('accrued'),
      payable: sum('payable'),
      eligibleSettlement: sum('eligibleSettlement'),
      eligibleAdvance: sum('eligibleAdvance'),
      disbursedNet: sum('disbursedNet'),
      withholding: sum('withholding'),
      exposure: sum('exposure'),
      exposureAdvances: sum('exposureAdvances'),
      exposureGuarantee: sum('exposureGuarantee'),
      overpaidDoctors: doctors.filter((x) => x.overpaid).length,
      uncontractedLines: uncontracted.reduce((a, u) => a + u.lines, 0),
      activeRuns: runs,
      pendingAdvances: advances,
      draftContracts: contracts,
      lastSyncAt: lastSync?.createdAt ?? null,
      reconciliationDifferences: recon.filter((r) => !d(r.difference).isZero()).length,
      byModel: Object.entries(
        doctors.reduce<Record<string, { doctors: number; payable: Decimal; exposure: Decimal; earned: Decimal }>>((m, x) => {
          const k = x.model ?? 'NO_CONTRACT';
          m[k] ??= { doctors: 0, payable: d(0), exposure: d(0), earned: d(0) };
          m[k].doctors++;
          m[k].payable = m[k].payable.plus(x.payable);
          m[k].exposure = m[k].exposure.plus(x.exposure);
          m[k].earned = m[k].earned.plus(x.earned);
          return m;
        }, {}),
      ).map(([model, v]) => ({ model, doctors: v.doctors, payable: s4(v.payable), exposure: s4(v.exposure), earned: s4(v.earned) })),
    };
  }

  /** 2200 Doctor fund vs fund movements; 1310 Doctor advances vs unrecovered advances and top-ups. */
  async reconciliation(user: AuthUser, companyId: string) {
    assertScope(user, Permission.DOCTORS_READ, companyId);
    return this.reconcile(companyId);
  }

  /** Same as reconciliation(), without the access check: used by the period close checklist. */
  async reconcile(companyId: string) {
    const maps = await this.prisma.accountMapping.findMany({ where: { companyId, mappingKey: { in: [DOCTOR_FUND, DOCTOR_ADVANCES] } }, include: { account: true } });
    const gl = await this.prisma.journalLine.groupBy({ by: ['accountId'], where: { accountId: { in: maps.map((m) => m.accountId) }, journal: { companyId, status: { in: ['POSTED', 'REVERSED'] } } }, _sum: { debit: true, credit: true } });
    const fund = await this.prisma.doctorFundMovement.aggregate({ where: { companyId }, _sum: { amount: true } });
    const lines = await this.prisma.doctorFeeLine.aggregate({ where: { companyId }, _sum: { advanceAllocated: true, recovered: true } });
    const gs = await this.prisma.doctorAdvance.aggregate({ where: { companyId, kind: 'GUARANTEE', status: 'PAID' }, _sum: { amount: true, recovered: true, released: true } });
    return maps
      .map((m) => {
        const g = gl.find((x) => x.accountId === m.accountId);
        const isFund = m.mappingKey === DOCTOR_FUND;
        const glBal = isFund ? dec(g?._sum.credit).minus(dec(g?._sum.debit)) : dec(g?._sum.debit).minus(dec(g?._sum.credit));
        const sub = isFund ? dec(fund._sum.amount) : dec(lines._sum.advanceAllocated).minus(dec(lines._sum.recovered)).plus(dec(gs._sum.amount)).minus(dec(gs._sum.recovered)).minus(dec(gs._sum.released));
        return { accountId: m.accountId, code: m.account.code, name: m.account.name, mappingKey: m.mappingKey, glBalance: s4(glBal), subledgerBalance: s4(sub), difference: s4(glBal.minus(sub)) };
      })
      .sort((a, b) => a.code.localeCompare(b.code));
  }

  async statement(user: AuthUser, doctorId: string, from: string, to: string) {
    const doc = await this.prisma.doctor.findUnique({ where: { id: doctorId } });
    if (!doc) throw NotFound('Doctor', doctorId);
    assertScope(user, Permission.DOCTORS_READ, doc.companyId);
    await logAccess(this.prisma, user, { companyId: doc.companyId, action: 'VIEW', subjectType: 'DOCTOR', subjectRef: doc.code, resource: 'doctors.statement' });
    const start = new Date(`${from}T00:00:00.000Z`);
    const end = new Date(new Date(`${to}T00:00:00.000Z`).getTime() + 86_400_000);
    // Movements are dated by the journal that posted them (value date), not by when the sync ran.
    const all = await this.prisma.doctorFundMovement.findMany({ where: { doctorId }, include: { feeLine: { select: { invoiceNumber: true, serviceLine: true, invoiceDate: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const jd = new Map((await this.prisma.journal.findMany({ where: { id: { in: [...new Set(all.map((m) => m.journalId))] } }, select: { id: true, journalDate: true } })).map((j) => [j.id, j.journalDate]));
    const dated = all.map((m) => ({ m, date: jd.get(m.journalId) ?? m.createdAt })).sort((a, b) => a.date.getTime() - b.date.getTime() || a.m.createdAt.getTime() - b.m.createdAt.getTime());
    const openingAmt = sumDec(dated.filter((x) => x.date < start), (x) => dec(x.m.amount));
    const mv = dated.filter((x) => x.date >= start && x.date < end).map((x) => x.m);
    let run = openingAmt;
    const rows = dated
      .filter((x) => x.date >= start && x.date < end)
      .map(({ m, date }) => {
        run = run.plus(dec(m.amount));
        return { id: m.id, date: iso(date), kind: m.kind, amount: s4(dec(m.amount)), balance: s4(run), invoiceNumber: m.feeLine?.invoiceNumber ?? null, serviceLine: m.feeLine?.serviceLine ?? null, invoiceDate: m.feeLine ? iso(m.feeLine.invoiceDate) : null, journalId: m.journalId };
      });
    const by = (k: string) => s4(sumDec(mv.filter((m) => m.kind === k), (m) => dec(m.amount)));
    const pays = await this.prisma.doctorSettlementLine.findMany({ where: { doctorId, status: 'PAID', run: { payDate: { gte: start, lt: end } } }, include: { run: { select: { runNo: true, payDate: true, periodCode: true } } } });
    const advs = await this.prisma.doctorAdvance.findMany({ where: { doctorId, kind: 'ADVANCE', status: 'PAID', paidAt: { gte: start, lt: end } } });
    const linesInPeriod = await this.prisma.doctorFeeLine.findMany({ where: { doctorId, invoiceDate: { gte: start, lt: end } }, orderBy: { invoiceDate: 'asc' } });
    return {
      doctor: { id: doc.id, code: doc.code, name: doc.name, specialty: doc.specialty, withholdingRate: doc.withholdingRate.toString() },
      from,
      to,
      opening: s4(openingAmt),
      closing: s4(run),
      totals: { accrued: by('ACCRUAL'), topUps: by('TOP_UP'), recovered: by('RECOVERY'), disbursed: by('DISBURSEMENT') },
      movements: rows,
      payments: [
        ...pays.map((p) => ({ kind: 'SETTLEMENT', date: iso(p.run.payDate), reference: p.reference ?? p.run.runNo, gross: p.gross.toString(), withholding: p.withholding.toString(), net: p.net.toString() })),
        ...advs.map((a) => ({ kind: a.kind, date: a.paidAt ? iso(a.paidAt) : null, reference: a.reference ?? a.id.slice(0, 8), gross: a.amount.toString(), withholding: a.withholding.toString(), net: s4(dec(a.amount).minus(dec(a.withholding))) })),
      ],
      feeLines: linesInPeriod.map((l) => ({ id: l.id, invoiceNumber: l.invoiceNumber, invoiceDate: iso(l.invoiceDate), serviceLine: l.serviceLine, status: l.status, billed: l.billed.toString(), sharePct: l.sharePct.toString(), earned: s4(dec(l.sharePct).times(dec(l.billed))), collected: l.collected.toString(), accrued: l.accrued.toString(), advanceAllocated: l.advanceAllocated.toString(), recovered: l.recovered.toString() })),
    };
  }

  async feeLines(user: AuthUser, companyId: string, filter: { doctorId?: string; status?: string; take?: number }) {
    assertScope(user, Permission.DOCTORS_READ, companyId);
    const rows = await this.prisma.doctorFeeLine.findMany({
      where: { companyId, ...(filter.doctorId ? { doctorId: filter.doctorId } : {}), ...(filter.status ? { status: filter.status as never } : {}) },
      include: { doctor: { select: { code: true, name: true } } },
      orderBy: [{ invoiceDate: 'desc' }, { createdAt: 'desc' }],
      take: Math.min(filter.take ?? 300, 1000),
    });
    return rows.map((l) => ({ ...l, earned: s4(dec(l.sharePct).times(dec(l.billed))), exposure: s4(dec(l.advanceAllocated).minus(dec(l.recovered))) }));
  }

  async syncs(user: AuthUser, companyId: string) {
    assertScope(user, Permission.DOCTORS_READ, companyId);
    return this.prisma.doctorFeeSync.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' }, take: 50 });
  }
}
