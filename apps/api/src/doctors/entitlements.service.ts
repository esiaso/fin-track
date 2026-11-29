import { Injectable } from '@nestjs/common';
import { DoctorContract, DoctorContractRate, DoctorFeeLine, DoctorFeeLineStatus, Prisma } from '@prisma/client';
import { d, Decimal, guaranteeRecovery, lineTargets, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { JournalsService, LineInput } from '../ledger/journals.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DOCTOR_ADVANCES, DOCTOR_FEE_EXPENSE, DOCTOR_FUND, dec, iso, lockDoctorLedger, periodRange, resolveAccounts, s4 } from './doctors-common';

type ContractWithRates = DoctorContract & { rates: DoctorContractRate[] };

/** Signed postings collected during a sync and turned into one balanced journal. */
class PostingBook {
  private rows = new Map<string, { key: string; doctor: string; facilityId: string | null; amount: Decimal }>();
  /** amount > 0 = debit for EXPENSE / ADVANCES, credit for FUND. */
  add(key: string, doctor: string, facilityId: string | null, amount: Decimal) {
    if (amount.isZero()) return;
    const k = `${key}|${doctor}|${facilityId ?? ''}`;
    const r = this.rows.get(k) ?? { key, doctor, facilityId, amount: d(0) };
    r.amount = r.amount.plus(amount);
    this.rows.set(k, r);
  }
  /** Accrual delta x: DR expense / CR fund. */
  accrue(doctor: string, fac: string | null, x: Decimal) {
    this.add(DOCTOR_FEE_EXPENSE, doctor, fac, x);
    this.add(DOCTOR_FUND, doctor, fac, x);
  }
  /** Recovery delta y: DR fund / CR advances. */
  recover(doctor: string, fac: string | null, y: Decimal) {
    this.add(DOCTOR_FUND, doctor, fac, y.negated());
    this.add(DOCTOR_ADVANCES, doctor, fac, y.negated());
  }
  /** Guarantee release z: DR expense / CR advances. */
  release(doctor: string, fac: string | null, z: Decimal) {
    this.add(DOCTOR_FEE_EXPENSE, doctor, fac, z);
    this.add(DOCTOR_ADVANCES, doctor, fac, z.negated());
  }
  lines(acct: Map<string, string>, currency: string, syncNo: string): LineInput[] {
    const out: LineInput[] = [];
    const label: Record<string, string> = { [DOCTOR_FEE_EXPENSE]: 'Doctor fee share of collections', [DOCTOR_FUND]: 'Doctor fund', [DOCTOR_ADVANCES]: 'Advance / guarantee recovery' };
    for (const r of [...this.rows.values()].sort((a, b) => `${a.doctor}${a.key}`.localeCompare(`${b.doctor}${b.key}`))) {
      const amt = r.amount.toDecimalPlaces(4);
      if (amt.isZero()) continue;
      const debitSide = r.key === DOCTOR_FUND ? amt.lt(0) : amt.gt(0);
      const v = s4(amt.abs());
      out.push({ accountId: acct.get(r.key)!, currency, debit: debitSide ? v : '0', credit: debitSide ? '0' : v, facilityId: r.facilityId, description: `${label[r.key]} ${r.doctor}`, dimensions: { doctor_ref: r.doctor, doctor_fee_sync: syncNo } });
    }
    return out;
  }
  get empty() {
    return [...this.rows.values()].every((r) => r.amount.toDecimalPlaces(4).isZero());
  }
}

export interface SyncResult {
  id: string;
  linesCreated: number;
  linesChanged: number;
  accrued: string;
  recovered: string;
  journalId: string | null;
}

/**
 * Entitlement engine. Pulls doctor fee lines from the receivables sub-ledger (CliniTrack invoice lines with a
 * doctor_ref), applies the doctor's effective-dated contract and recognises the doctor's share of the cash actually
 * matched to each line. Every change since the last sync posts as one journal:
 *   accrual delta   DR 5100 Doctors' fees  / CR 2200 Doctor fund
 *   recovery delta  DR 2200 Doctor fund    / CR 1310 Doctor advances
 *   guarantee loss  DR 5100 Doctors' fees  / CR 1310 Doctor advances
 * Deltas are signed, so a reversed allocation or credit note reduces the accrual in the next sync.
 */
@Injectable()
export class DoctorEntitlementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
  ) {}

  async sync(user: AuthUser, companyId: string, journalDate?: string): Promise<SyncResult> {
    assertScope(user, Permission.DOCTORS_MANAGE, companyId);
    return this.prisma.tx((tx) => this.syncInTx(tx, user.id, companyId, journalDate));
  }

  /** Worker / internal entry point (no user scope check). */
  async syncInternal(actorId: string, companyId: string, journalDate?: string) {
    return this.prisma.tx((tx) => this.syncInTx(tx, actorId, companyId, journalDate));
  }

  async syncInTx(tx: Tx, actorId: string, companyId: string, journalDate?: string): Promise<SyncResult> {
    await lockDoctorLedger(tx, companyId);
    const company = await tx.company.findUniqueOrThrow({ where: { id: companyId } });

    // 1) New fee lines from AR.
    const fresh = await tx.$queryRaw<{ id: string; invoice_id: string; service_line: string; amount: Prisma.Decimal; doctor_ref: string; facility_id: string; invoice_number: string; invoice_date: Date }[]>`
      SELECT l.id, l.invoice_id, l.service_line, l.amount, l.doctor_ref, i.facility_id, i.invoice_number, i.invoice_date
        FROM ar_invoice_lines l
        JOIN ar_invoices i ON i.id = l.invoice_id
        LEFT JOIN dr_fee_lines f ON f.ar_line_id = l.id
       WHERE i.company_id = ${companyId}::uuid AND l.doctor_ref IS NOT NULL AND f.id IS NULL`;
    if (fresh.length) {
      await tx.doctorFeeLine.createMany({
        data: fresh.map((r) => ({ companyId, facilityId: r.facility_id, doctorRef: r.doctor_ref, arLineId: r.id, invoiceId: r.invoice_id, invoiceNumber: r.invoice_number, serviceLine: r.service_line, invoiceDate: r.invoice_date, gross: r.amount, billed: r.amount, status: 'UNCONTRACTED' as DoctorFeeLineStatus })),
        skipDuplicates: true,
      });
    }

    // 2) Reference data.
    const doctors = await tx.doctor.findMany({ where: { companyId } });
    const byCode = new Map(doctors.map((x) => [x.code, x]));
    const codeById = new Map(doctors.map((x) => [x.id, x.code]));
    const contracts = await tx.doctorContract.findMany({ where: { companyId, status: 'APPROVED' }, include: { rates: true } });
    const contractById = new Map<string, ContractWithRates>(contracts.map((c) => [c.id, c]));
    const covering = (doctorId: string, date: Date) =>
      contracts.find((c) => c.doctorId === doctorId && c.effectiveFrom <= date && (!c.effectiveTo || c.effectiveTo >= date));

    // 3) Lines that can still move.
    const lines = await tx.doctorFeeLine.findMany({
      where: { companyId, OR: [{ status: { not: 'REVERSED' } }, { accrued: { not: 0 } }, { advanceAllocated: { not: 0 } }] },
    });
    const ar = new Map<string, { settled: Decimal; credited: Decimal; writtenOff: Decimal; open: Decimal; reversed: boolean; amount: Decimal }>();
    if (lines.length) {
      const ids = lines.map((l) => l.arLineId);
      const rows = await tx.$queryRaw<{ line_id: string; amount: Prisma.Decimal; settled: Prisma.Decimal | null; credited: Prisma.Decimal | null; written_off: Prisma.Decimal | null; open: Prisma.Decimal | null; reversed: boolean }[]>`
        SELECT l.id AS line_id, l.amount,
               SUM(it.amount_settled) AS settled, SUM(it.amount_credited) AS credited, SUM(it.amount_written_off) AS written_off,
               SUM(it.amount - it.amount_settled - it.amount_credited - it.amount_written_off - it.amount_transferred) AS open,
               (i.status = 'REVERSED') AS reversed
          FROM ar_invoice_lines l
          JOIN ar_invoices i ON i.id = l.invoice_id
          LEFT JOIN ar_items it ON it.line_id = l.id AND it.status <> 'REVERSED'
         WHERE l.id = ANY(${ids}::uuid[])
         GROUP BY l.id, l.amount, i.status`;
      for (const r of rows) ar.set(r.line_id, { amount: dec(r.amount), settled: dec(r.settled), credited: dec(r.credited), writtenOff: dec(r.written_off), open: dec(r.open), reversed: r.reversed });
    }

    const syncRow = await tx.doctorFeeSync.create({ data: { companyId, linesCreated: fresh.length, linesChanged: 0, accrued: '0', recovered: '0', createdBy: actorId } });
    const book = new PostingBook();
    const movements: { doctorId: string; feeLineId?: string; sourceId?: string; kind: 'ACCRUAL' | 'RECOVERY'; amount: Decimal }[] = [];
    let changed = 0;
    let totalAcc = d(0);
    let totalRec = d(0);
    const after = new Map<string, DoctorFeeLine>();

    for (const line of lines) {
      const a = ar.get(line.arLineId);
      if (!a) continue;
      const data: Prisma.DoctorFeeLineUpdateInput = {};
      let { doctorId, contractId, sharePct, advancePct } = line;
      if (!doctorId) {
        const doc = byCode.get(line.doctorRef);
        if (doc) doctorId = doc.id;
      }
      if (doctorId && !contractId) {
        const c = covering(doctorId, line.invoiceDate);
        if (c) {
          contractId = c.id;
          const rate = c.rates.find((r) => r.serviceLine === line.serviceLine);
          sharePct = rate ? rate.sharePct : c.sharePct;
          advancePct = c.advancePct;
          Object.assign(data, { contractId, sharePct, advancePct });
        }
      }
      if (doctorId !== line.doctorId && doctorId) data.doctor = { connect: { id: doctorId } };
      const billed = a.amount.minus(a.credited);
      const closed = a.reversed || a.open.lte(0);
      let status: DoctorFeeLineStatus = a.reversed ? 'REVERSED' : !contractId ? 'UNCONTRACTED' : closed ? 'CLOSED' : 'OPEN';
      let accrued = dec(line.accrued);
      let recovered = dec(line.recovered);
      if (contractId && doctorId) {
        const t = lineTargets({ sharePct: dec(sharePct), advancePct: dec(advancePct), billed, collected: a.settled, writtenOff: a.writtenOff, allocated: dec(line.advanceAllocated), recoveryBase: dec(line.recoveryBase), closed });
        const dAcc = t.accrued.minus(accrued);
        const dRec = t.recovered.minus(recovered);
        const doctor = codeById.get(doctorId)!;
        if (!dAcc.isZero()) {
          book.accrue(doctor, line.facilityId, dAcc);
          movements.push({ doctorId, feeLineId: line.id, kind: 'ACCRUAL', amount: dAcc });
          totalAcc = totalAcc.plus(dAcc);
        }
        if (!dRec.isZero()) {
          book.recover(doctor, line.facilityId, dRec);
          movements.push({ doctorId, feeLineId: line.id, kind: 'RECOVERY', amount: dRec.negated() });
          totalRec = totalRec.plus(dRec);
        }
        accrued = t.accrued;
        recovered = t.recovered;
      } else if (a.reversed) status = 'REVERSED';
      const next = { billed, collected: a.settled, writtenOff: a.writtenOff, accrued, recovered, status };
      const diff =
        !dec(line.billed).eq(billed) || !dec(line.collected).eq(a.settled) || !dec(line.writtenOff).eq(a.writtenOff) || !dec(line.accrued).eq(accrued) || !dec(line.recovered).eq(recovered) || line.status !== status || Object.keys(data).length > 0;
      if (diff) {
        changed++;
        const u = await tx.doctorFeeLine.update({ where: { id: line.id }, data: { ...data, billed: s4(billed), collected: s4(a.settled), writtenOff: s4(a.writtenOff), accrued: s4(accrued), recovered: s4(recovered), status: next.status } });
        after.set(u.id, u);
      } else after.set(line.id, line);
    }

    // 4) Guarantee top-ups: recovered from the period's later collections; released to expense once all lines close.
    const guarantees = await tx.doctorAdvance.findMany({ where: { companyId, kind: 'GUARANTEE', status: 'PAID' } });
    for (const g of guarantees) {
      if (dec(g.amount).minus(dec(g.recovered)).minus(dec(g.released)).isZero() && dec(g.recovered).isZero()) continue;
      const { from, to } = periodRange(g.periodCode!);
      const periodLines = await this.guaranteeLines(tx, g.doctorId, from, to, contractById);
      const periodAccrued = periodLines.reduce((s, l) => s.plus(dec((after.get(l.id) ?? l).accrued)), d(0));
      const allClosed = periodLines.every((l) => ['CLOSED', 'REVERSED'].includes((after.get(l.id) ?? l).status));
      const r = guaranteeRecovery({ amount: dec(g.amount), released: dec(g.released), baseAccrued: dec(g.baseAccrued), periodAccrued, allClosed });
      const dRec = r.recovered.minus(dec(g.recovered));
      const dRel = r.released.minus(dec(g.released));
      if (dRec.isZero() && dRel.isZero()) continue;
      const doctor = codeById.get(g.doctorId)!;
      const fac = periodLines[0]?.facilityId ?? null;
      if (!dRec.isZero()) {
        book.recover(doctor, fac, dRec);
        movements.push({ doctorId: g.doctorId, sourceId: g.id, kind: 'RECOVERY', amount: dRec.negated() });
        totalRec = totalRec.plus(dRec);
      }
      if (!dRel.isZero()) book.release(doctor, fac, dRel);
      await tx.doctorAdvance.update({ where: { id: g.id }, data: { recovered: s4(r.recovered), released: s4(r.released) } });
    }

    // 5) One journal for the sync.
    let journalId: string | null = null;
    const syncNo = syncRow.id.slice(0, 8);
    if (!book.empty) {
      const acct = await resolveAccounts(tx, companyId, [DOCTOR_FUND, DOCTOR_ADVANCES, DOCTOR_FEE_EXPENSE]);
      const { journal } = await this.journals.postSystemJournal(tx, actorId, {
        companyId,
        journalDate: journalDate ?? iso(new Date()),
        description: `Doctor fee entitlements from matched collections (sync ${syncNo})`,
        idempotencyKey: `DOCFEE_SYNC:${syncRow.id}`,
        source: 'FINTRACK',
        sourceEntityType: 'dr_fee_sync',
        sourceEntityId: syncRow.id,
        lines: book.lines(acct, company.baseCurrency, syncNo),
      });
      journalId = journal.id;
      await tx.doctorFundMovement.createMany({
        data: movements.filter((m) => !m.amount.isZero()).map((m) => ({ companyId, doctorId: m.doctorId, feeLineId: m.feeLineId ?? null, sourceId: m.sourceId ?? null, kind: m.kind, amount: s4(m.amount), syncId: syncRow.id, journalId: journal.id })),
      });
    }
    await tx.doctorFeeSync.update({ where: { id: syncRow.id }, data: { linesChanged: changed, accrued: s4(totalAcc), recovered: s4(totalRec), journalId } });
    if (journalId) await this.audit.record(tx, { actorId, action: 'DOCTOR_FEES_SYNCED', entityType: 'dr_fee_sync', entityId: syncRow.id, companyId, data: { linesCreated: fresh.length, linesChanged: changed, accrued: s4(totalAcc), recovered: s4(totalRec) } });
    return { id: syncRow.id, linesCreated: fresh.length, linesChanged: changed, accrued: s4(totalAcc), recovered: s4(totalRec), journalId };
  }

  /** Fee lines of one doctor in a period that fall under a guaranteed-minimum contract. */
  async guaranteeLines(tx: Tx | PrismaService, doctorId: string, from: Date, to: Date, contracts?: Map<string, DoctorContract>) {
    const lines = await tx.doctorFeeLine.findMany({ where: { doctorId, invoiceDate: { gte: from, lt: to }, contractId: { not: null }, status: { notIn: ['UNCONTRACTED'] } }, orderBy: [{ invoiceDate: 'asc' }, { createdAt: 'asc' }] });
    const ids = [...new Set(lines.map((l) => l.contractId!))];
    const cs = contracts ?? new Map((await tx.doctorContract.findMany({ where: { id: { in: ids } } })).map((c) => [c.id, c]));
    return lines.filter((l) => cs.get(l.contractId!)?.model === 'GUARANTEED_MINIMUM');
  }
}
