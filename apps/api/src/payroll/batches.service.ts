import { Injectable } from '@nestjs/common';
import { InboxEvent, PayrollComponentKind } from '@prisma/client';
import { d, Decimal, PayeeUpdatedPayload, PayrollBatchApprovedPayload, Permission, payrollCanonical } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { JournalsService, LineInput } from '../ledger/journals.service';
import { DomainError, NotFound } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { sha256 } from '../common/hash';
import { encryptPii, last4, mask } from '../common/pii';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { logAccess } from '../privacy/access-log';
import {
  PAYROLL_NET,
  POSTED_STATES,
  STAFF_ADVANCES,
  assertApprovalLimit,
  dec,
  dueDateFor,
  expenseKey,
  iso,
  liabilityOpen,
  lineStatus,
  lockRows,
  refreshBatchStatus,
  resolveAccounts,
  s4,
  sumDec,
} from './payroll-common';

type Facility = { id: string; companyId: string; company: { id: string; code: string; baseCurrency: string } };

const GROSS_KINDS: PayrollComponentKind[] = ['EARNING', 'REIMBURSEMENT', 'ADVANCE'];
const LESS_KINDS: PayrollComponentKind[] = ['DEDUCTION', 'RECOVERY'];

/**
 * Payroll batches from PeopleTrack: validation of a signed, versioned batch (control totals, content hash, master
 * data, replay), finance approval that posts expense and liabilities once, period locks, payees and creditors.
 */
@Injectable()
export class PayrollBatchesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  async settings(tx: Tx | PrismaService, companyId: string) {
    return (await tx.payrollSettings.findUnique({ where: { companyId } })) ?? { companyId, allowPartialNetPay: false, statutoryDueDay: 9 };
  }

  // ═════════════ ingestion (inside the inbox transaction) ═════════════

  /**
   * peopletrack.payroll.approved -> a VALIDATED batch awaiting finance approval. Nothing is posted yet.
   * Rejected (dead-lettered) when: the period is locked, control totals or the content hash do not match, the same
   * content is already live for the period under another batch, or a second regular payroll arrives for the facility and period.
   * A higher source_version replaces the earlier one while nothing has been paid or remitted.
   */
  async ingestBatch(tx: Tx, ev: InboxEvent, f: Facility, p: PayrollBatchApprovedPayload): Promise<HandlerResult> {
    const company = f.company;
    if (p.currency !== company.baseCurrency) throw new NonRetryableError(`Payroll must be in ${company.baseCurrency}; got ${p.currency}`);
    if (p.batch_ref !== ev.sourceEntityId) throw new NonRetryableError(`batch_ref ${p.batch_ref} must equal source_entity_id ${ev.sourceEntityId}`);
    const period = await tx.payrollPeriod.findUnique({ where: { companyId_periodCode: { companyId: company.id, periodCode: p.period } } });
    if (period?.status === 'LOCKED') throw new NonRetryableError(`Payroll period ${p.period} is locked; send corrections as an ADJUSTMENT batch in an open period`);
    const adjusting = p.batch_type === 'ADJUSTMENT';
    if (adjusting && !p.adjusts_batch_ref) throw new NonRetryableError('ADJUSTMENT batches must name adjusts_batch_ref');
    if (adjusting) {
      const orig = await tx.payrollBatch.findFirst({ where: { companyId: company.id, batchRef: p.adjusts_batch_ref!, status: { in: [...POSTED_STATES] } } });
      if (!orig) throw new Error(`Adjusted batch ${p.adjusts_batch_ref} is not posted yet; will retry`);
    }

    // ── components & master data ──
    const comps = new Map(p.components.map((c) => [c.code, c]));
    if (comps.size !== p.components.length) throw new NonRetryableError('Duplicate component codes');
    const creditorCodes = new Set<string>();
    for (const c of p.components) {
      const needsExpense = c.kind === 'EARNING' || c.kind === 'REIMBURSEMENT' || c.kind === 'EMPLOYER_CONTRIBUTION';
      const needsCreditor = c.kind === 'DEDUCTION' || c.kind === 'EMPLOYER_CONTRIBUTION';
      if (needsExpense && !c.expense_key) throw new NonRetryableError(`Component ${c.code} (${c.kind}) needs expense_key`);
      if (needsCreditor && !c.creditor_code) throw new NonRetryableError(`Component ${c.code} (${c.kind}) needs creditor_code`);
      if (needsCreditor) creditorCodes.add(c.creditor_code!);
    }
    const creditors = await tx.payrollCreditor.findMany({ where: { companyId: company.id, code: { in: [...creditorCodes] }, active: true } });
    const creditorByCode = new Map(creditors.map((c) => [c.code, c]));
    const missingCred = [...creditorCodes].filter((c) => !creditorByCode.has(c));
    // Master-data gap: retry, then dead-letter until finance sets the creditor up and replays the event.
    if (missingCred.length) throw new Error(`Payroll creditor(s) not configured in FinTrack: ${missingCred.join(', ')}`);

    // ── per-employee arithmetic and control totals ──
    const refs = new Set<string>();
    let gross = d(0), less = d(0), employer = d(0), net = d(0);
    const totals = new Map<string, Decimal>(); // component|department -> amount
    for (const e of p.employees) {
      if (refs.has(e.employee_ref)) throw new NonRetryableError(`Employee ${e.employee_ref} appears twice`);
      refs.add(e.employee_ref);
      let eg = d(0), el = d(0);
      for (const l of e.lines) {
        const c = comps.get(l.component);
        if (!c) throw new NonRetryableError(`Employee ${e.employee_ref}: unknown component ${l.component}`);
        const a = d(l.amount);
        if (a.lt(0) && !adjusting) throw new NonRetryableError(`Employee ${e.employee_ref}: negative ${l.component} is only allowed in ADJUSTMENT batches`);
        if (GROSS_KINDS.includes(c.kind)) eg = eg.plus(a);
        else if (LESS_KINDS.includes(c.kind)) el = el.plus(a);
        else employer = employer.plus(a);
        const k = `${l.component}|${e.department_code ?? ''}`;
        totals.set(k, (totals.get(k) ?? d(0)).plus(a));
      }
      const en = d(e.net_pay);
      if (!eg.minus(el).eq(en)) throw new NonRetryableError(`Employee ${e.employee_ref}: net_pay ${en.toFixed(2)} != earnings ${eg.toFixed(2)} - deductions ${el.toFixed(2)}`);
      if (en.lt(0) && !adjusting) throw new NonRetryableError(`Employee ${e.employee_ref}: negative net pay`);
      gross = gross.plus(eg);
      less = less.plus(el);
      net = net.plus(en);
    }
    const c = p.control;
    const mism: string[] = [];
    if (c.employee_count !== p.employees.length) mism.push(`employee_count ${c.employee_count} vs ${p.employees.length}`);
    if (!d(c.gross_total).eq(gross)) mism.push(`gross_total ${c.gross_total} vs ${gross.toFixed(2)}`);
    if (!d(c.deductions_total).eq(less)) mism.push(`deductions_total ${c.deductions_total} vs ${less.toFixed(2)}`);
    if (!d(c.employer_total).eq(employer)) mism.push(`employer_total ${c.employer_total} vs ${employer.toFixed(2)}`);
    if (!d(c.net_total).eq(net)) mism.push(`net_total ${c.net_total} vs ${net.toFixed(2)}`);
    if (mism.length) throw new NonRetryableError(`Control totals do not match: ${mism.join('; ')}`);
    const hash = sha256(payrollCanonical(p.employees));
    if (hash !== c.content_hash) throw new NonRetryableError('content_hash does not match the employee lines (batch altered in transit or built incorrectly)');

    // ── versioning & replay protection ──
    const traces: HandlerResult['traces'] = [];
    traces.push(...(await this.supersede(tx, ev, company.id)));
    const replay = await tx.payrollBatch.findFirst({ where: { companyId: company.id, periodCode: p.period, contentHash: hash, status: { notIn: ['SUPERSEDED', 'REVERSED'] } } });
    if (replay) throw new NonRetryableError(`Replay: identical payroll content for ${p.period} is already live as batch ${replay.batchRef} v${replay.sourceVersion}`);
    if (p.batch_type === 'REGULAR') {
      const dup = await tx.payrollBatch.findFirst({ where: { companyId: company.id, facilityId: f.id, periodCode: p.period, batchType: 'REGULAR', status: { notIn: ['SUPERSEDED', 'REVERSED'] } } });
      if (dup) throw new NonRetryableError(`A regular payroll for ${p.period} is already live at this facility (batch ${dup.batchRef}); use SUPPLEMENTARY or ADJUSTMENT`);
    }

    // ── payees (encrypted) ──
    for (const e of p.employees) if (e.payee) await this.upsertPayee(tx, company.id, e.employee_ref, e.payee);
    const payees = await tx.payrollPayee.findMany({ where: { companyId: company.id, employeeRef: { in: [...refs] } } });
    const payeeByRef = new Map(payees.map((x) => [x.employeeRef, x]));
    const missingPayee = p.employees.filter((e) => d(e.net_pay).gt(0) && !payeeByRef.has(e.employee_ref)).map((e) => e.employee_ref);
    if (missingPayee.length) throw new NonRetryableError(`No payment details for employee(s): ${missingPayee.slice(0, 10).join(', ')}`);

    const deps = await tx.department.findMany({ where: { facilityId: f.id } });
    const deptByCode = new Map(deps.map((x) => [x.code, x.id]));
    const batch = await tx.payrollBatch.create({
      data: {
        companyId: company.id,
        facilityId: f.id,
        batchRef: p.batch_ref,
        sourceEntityId: ev.sourceEntityId,
        sourceVersion: ev.sourceVersion,
        sourceEventId: ev.id,
        batchType: p.batch_type,
        adjustsBatchRef: p.adjusts_batch_ref ?? null,
        periodCode: p.period,
        payDate: new Date(p.pay_date),
        salaryDate: p.salary_date ? new Date(p.salary_date) : null,
        correctionValue: p.correction_value ?? null,
        currency: p.currency,
        employeeCount: p.employees.length,
        grossTotal: s4(gross),
        deductionsTotal: s4(less),
        employerTotal: s4(employer),
        netTotal: s4(net),
        contentHash: hash,
        approvedUpstreamBy: p.approved_by_ref ?? null,
      },
    });
    await tx.payrollBatchComponent.createMany({
      data: [...totals].map(([k, amount]) => {
        const [code, dept] = k.split('|');
        const comp = comps.get(code)!;
        return {
          batchId: batch.id,
          code,
          name: comp.name,
          kind: comp.kind,
          departmentId: dept ? deptByCode.get(dept) ?? null : null,
          mappingKey: comp.expense_key ?? null,
          creditorId: comp.creditor_code ? creditorByCode.get(comp.creditor_code)!.id : null,
          amount: s4(amount),
        };
      }),
    });
    await tx.payrollLine.createMany({
      data: p.employees.map((e) => {
        const n = d(e.net_pay);
        return {
          batchId: batch.id,
          employeeRef: e.employee_ref,
          departmentId: e.department_code ? deptByCode.get(e.department_code) ?? null : null,
          method: payeeByRef.get(e.employee_ref)?.method ?? 'BANK_TRANSFER',
          netPay: s4(n),
          status: lineStatus(n, d(0)),
        };
      }),
    });
    await tx.payrollPeriod.upsert({ where: { companyId_periodCode: { companyId: company.id, periodCode: p.period } }, update: {}, create: { companyId: company.id, periodCode: p.period } });
    traces.push({ targetType: 'PAYROLL_BATCH', targetId: batch.id });
    await this.audit.record(tx, { action: 'PAYROLL_BATCH_RECEIVED', entityType: 'pr_batch', entityId: batch.id, companyId: company.id, data: { batchRef: p.batch_ref, version: ev.sourceVersion, employees: p.employees.length, net: s4(net) } });
    return { traces };
  }

  /** Replace earlier versions: unposted ones are superseded; posted ones are reversed only if nothing was paid or remitted. */
  private async supersede(tx: Tx, ev: InboxEvent, companyId: string): Promise<HandlerResult['traces']> {
    const traces: HandlerResult['traces'] = [];
    const prior = await tx.payrollBatch.findMany({ where: { companyId, sourceEntityId: ev.sourceEntityId, sourceVersion: { lt: ev.sourceVersion }, status: { notIn: ['SUPERSEDED', 'REVERSED'] } } });
    for (const old of prior) {
      if (old.status === 'VALIDATED' || old.status === 'APPROVED') {
        await tx.payrollBatch.update({ where: { id: old.id }, data: { status: 'SUPERSEDED' } });
        traces.push({ targetType: 'PAYROLL_BATCH', targetId: old.id });
        continue;
      }
      await lockRows(tx, 'pr_batches', [old.id]);
      const lines = await tx.payrollLine.findMany({ where: { batchId: old.id }, select: { id: true, paidAmount: true } });
      const scheduled = await tx.payRunItem.count({ where: { lineId: { in: lines.map((l) => l.id) }, status: { in: ['PENDING', 'PAID'] } } });
      const liabs = await tx.payrollLiability.findMany({ where: { batchId: old.id, reversedAt: null }, include: { allocations: { where: { reversedAt: null, kind: 'PAYMENT' } } } });
      const remitted = liabs.some((l) => l.allocations.length > 0);
      if (scheduled || remitted || lines.some((l) => dec(l.paidAmount).gt(0))) {
        throw new NonRetryableError(`Batch ${old.batchRef} v${old.sourceVersion} already has salary payments or remittances; send the correction as an ADJUSTMENT batch`);
      }
      await this.unwindLiabilities(tx, old.id);
      const j = await tx.journal.findUniqueOrThrow({ where: { id: old.journalId! }, include: { lines: true } });
      const rev = await this.journals.reverseInTx(tx, j, SYSTEM_ACTOR_ID, `Superseded by payroll ${ev.sourceEntityId} v${ev.sourceVersion}`);
      await tx.payrollLine.updateMany({ where: { batchId: old.id }, data: { status: 'REVERSED' } });
      await tx.payrollBatch.update({ where: { id: old.id }, data: { status: 'REVERSED' } });
      traces.push({ targetType: 'JOURNAL', targetId: rev.id }, { targetType: 'PAYROLL_BATCH', targetId: old.id });
    }
    return traces;
  }

  /** Reverse a batch's liabilities, including offsets its negative (adjustment) liabilities made against others. */
  private async unwindLiabilities(tx: Tx, batchId: string) {
    const liabs = await tx.payrollLiability.findMany({ where: { batchId, reversedAt: null } });
    const ids = liabs.map((l) => l.id);
    const offsets = await tx.liabilityAllocation.findMany({ where: { reversedAt: null, kind: 'ADJUSTMENT', OR: [{ sourceLiabilityId: { in: ids } }, { liabilityId: { in: ids } }] } });
    await lockRows(tx, 'pr_liabilities', [...ids, ...offsets.map((o) => o.liabilityId), ...offsets.map((o) => o.sourceLiabilityId!)]);
    for (const o of offsets) {
      await tx.payrollLiability.update({ where: { id: o.liabilityId }, data: { settled: { decrement: o.amount } } });
      await tx.payrollLiability.update({ where: { id: o.sourceLiabilityId! }, data: { settled: { increment: o.amount } } });
      await tx.liabilityAllocation.update({ where: { id: o.id }, data: { reversedAt: new Date() } });
    }
    await tx.payrollLiability.updateMany({ where: { id: { in: ids } }, data: { reversedAt: new Date() } });
  }

  // ═════════════ finance approval -> posting ═════════════

  /**
   * Approve a VALIDATED batch and post it (one journal per batch version):
   *   DR salaries & allowances expense (per component / department)   DR employer contribution expense
   *   DR staff advances (advances paid)                                CR staff advances (recoveries)
   *   CR net salaries payable                                          CR statutory / third-party payables (per creditor)
   * Liabilities are created per creditor with due dates; negative adjustment amounts offset open liabilities.
   */
  async approve(user: AuthUser, batchId: string) {
    return this.prisma.tx(async (tx) => {
      await lockRows(tx, 'pr_batches', [batchId]);
      const b = await tx.payrollBatch.findUnique({ where: { id: batchId }, include: { components: true } });
      if (!b) throw NotFound('Payroll batch', batchId);
      assertScope(user, Permission.PAYROLL_APPROVE, b.companyId, b.facilityId);
      if (b.status !== 'VALIDATED') throw new DomainError('INVALID_STATUS', `Batch is ${b.status}`, 409);
      const period = await tx.payrollPeriod.findUnique({ where: { companyId_periodCode: { companyId: b.companyId, periodCode: b.periodCode } } });
      if (period?.status === 'LOCKED') throw new DomainError('PERIOD_LOCKED', `Payroll period ${b.periodCode} is locked`, 409);
      await assertApprovalLimit(tx, user, b.companyId, 'PAYROLL_BATCH', dec(b.grossTotal).abs().plus(dec(b.employerTotal).abs()));

      const creditors = await tx.payrollCreditor.findMany({ where: { id: { in: b.components.filter((c) => c.creditorId).map((c) => c.creditorId!) } } });
      const credById = new Map(creditors.map((c) => [c.id, c]));
      const lines = await tx.payrollLine.findMany({ where: { batchId } });

      // Signed amounts per (posting key, department): positive = debit.
      const post = new Map<string, Decimal>();
      const add = (key: string, dept: string | null, v: Decimal) => {
        const k = `${key}|${dept ?? ''}`;
        post.set(k, (post.get(k) ?? d(0)).plus(v));
      };
      const perCreditor = new Map<string, { employee: Decimal; employer: Decimal }>();
      const bumpCred = (id: string, field: 'employee' | 'employer', v: Decimal) => {
        const cur = perCreditor.get(id) ?? { employee: d(0), employer: d(0) };
        cur[field] = cur[field].plus(v);
        perCreditor.set(id, cur);
      };
      for (const c of b.components) {
        const a = dec(c.amount);
        switch (c.kind) {
          case 'EARNING':
          case 'REIMBURSEMENT':
            add(expenseKey(c.mappingKey!), c.departmentId, a);
            break;
          case 'ADVANCE':
            add(STAFF_ADVANCES, null, a);
            break;
          case 'RECOVERY':
            add(STAFF_ADVANCES, null, a.neg());
            break;
          case 'DEDUCTION':
            add(credById.get(c.creditorId!)!.mappingKey, null, a.neg());
            bumpCred(c.creditorId!, 'employee', a);
            break;
          case 'EMPLOYER_CONTRIBUTION':
            add(expenseKey(c.mappingKey!), c.departmentId, a);
            add(credById.get(c.creditorId!)!.mappingKey, null, a.neg());
            bumpCred(c.creditorId!, 'employer', a);
            break;
        }
      }
      const netPositive = sumDec(lines.filter((l) => dec(l.netPay).gt(0)), (l) => dec(l.netPay));
      const netNegative = sumDec(lines.filter((l) => dec(l.netPay).lt(0)), (l) => dec(l.netPay));
      if (netPositive.gt(0)) add(PAYROLL_NET, null, netPositive.neg());
      if (netNegative.lt(0)) add(STAFF_ADVANCES, null, netNegative.neg()); // employee owes the hospital

      const keys = [...new Set([...post.keys()].map((k) => k.split('|')[0]))];
      const acct = await resolveAccounts(tx, b.companyId, keys);
      const dims = { payroll_batch: b.batchRef, period: b.periodCode, source_version: b.sourceVersion };
      const jl: LineInput[] = [];
      for (const [k, v] of [...post].sort(([a], [z]) => a.localeCompare(z))) {
        if (v.isZero()) continue;
        const [key, dept] = k.split('|');
        jl.push({ accountId: acct.get(key)!, currency: b.currency, debit: v.gt(0) ? s4(v) : '0', credit: v.lt(0) ? s4(v.neg()) : '0', facilityId: b.facilityId, departmentId: dept || null, description: `Payroll ${b.periodCode} ${key}`, dimensions: dims });
      }
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: b.companyId,
        facilityId: b.facilityId,
        journalDate: iso(b.payDate),
        description: `PeopleTrack payroll ${b.batchRef} v${b.sourceVersion} (${b.periodCode}, ${b.batchType.toLowerCase()})`,
        idempotencyKey: `PAYROLL:${b.sourceEntityId}:v${b.sourceVersion}`,
        source: 'PEOPLETRACK',
        sourceEntityType: 'payroll_batch',
        sourceEntityId: b.sourceEntityId,
        sourceVersion: b.sourceVersion,
        sourceEventId: b.sourceEventId,
        lines: jl,
      });

      const settings = await this.settings(tx, b.companyId);
      for (const [creditorId, v] of perCreditor) {
        const amount = v.employee.plus(v.employer);
        if (amount.isZero()) continue;
        const cred = credById.get(creditorId)!;
        const liab = await tx.payrollLiability.create({
          data: { companyId: b.companyId, batchId, creditorId, periodCode: b.periodCode, employeeAmount: s4(v.employee), employerAmount: s4(v.employer), amount: s4(amount), dueDate: dueDateFor(b.periodCode, cred.dueDay ?? settings.statutoryDueDay) },
        });
        if (amount.lt(0)) await this.offsetNegative(tx, liab.id);
      }
      await tx.payrollBatch.update({ where: { id: batchId }, data: { status: 'POSTED', approvedBy: user.id, approvedAt: new Date(), journalId: journal.id } });
      await tx.postingTrace.create({ data: { inboxEventId: b.sourceEventId, targetType: 'JOURNAL', targetId: journal.id } });
      const status = await refreshBatchStatus(tx, batchId);
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_BATCH_POSTED', entityType: 'pr_batch', entityId: batchId, companyId: b.companyId, data: { journalId: journal.id, status } });
      await this.outbox.add(tx, { aggregateType: 'pr_batch', aggregateId: batchId, eventType: 'fintrack.payroll_batch.posted', payload: { batchRef: b.batchRef, version: b.sourceVersion, journalId: journal.id } });
      return this.load(tx, batchId);
    });
  }

  /** A negative liability (over-deduction corrected by an adjustment) is set off against the creditor's oldest open amounts. */
  private async offsetNegative(tx: Tx, liabilityId: string) {
    const neg = await tx.payrollLiability.findUniqueOrThrow({ where: { id: liabilityId } });
    let remaining = liabilityOpen(neg).neg(); // positive amount still to offset
    const open = await tx.payrollLiability.findMany({ where: { companyId: neg.companyId, creditorId: neg.creditorId, reversedAt: null, amount: { gt: 0 } }, orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }] });
    await lockRows(tx, 'pr_liabilities', open.map((o) => o.id));
    for (const o of open) {
      if (remaining.lte(0)) break;
      const fresh = await tx.payrollLiability.findUniqueOrThrow({ where: { id: o.id } });
      const scheduled = await this.scheduledOn(tx, o.id);
      const avail = liabilityOpen(fresh).minus(scheduled);
      if (avail.lte(0)) continue;
      const x = Decimal.min(avail, remaining);
      await tx.liabilityAllocation.create({ data: { liabilityId: o.id, kind: 'ADJUSTMENT', sourceLiabilityId: neg.id, amount: s4(x), applied: true } });
      await tx.payrollLiability.update({ where: { id: o.id }, data: { settled: { increment: s4(x) } } });
      await tx.payrollLiability.update({ where: { id: neg.id }, data: { settled: { decrement: s4(x) } } });
      remaining = remaining.minus(x);
      await refreshBatchStatus(tx, o.batchId);
    }
  }

  async scheduledOn(tx: Tx, liabilityId: string): Promise<Decimal> {
    const a = await tx.liabilityAllocation.aggregate({ where: { liabilityId, kind: 'PAYMENT', applied: false, reversedAt: null }, _sum: { amount: true } });
    return dec(a._sum.amount);
  }

  /** Reject a VALIDATED batch (e.g. totals queried). PeopleTrack is told, and may send a corrected version. */
  async reject(user: AuthUser, batchId: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      await lockRows(tx, 'pr_batches', [batchId]);
      const b = await tx.payrollBatch.findUnique({ where: { id: batchId } });
      if (!b) throw NotFound('Payroll batch', batchId);
      assertScope(user, Permission.PAYROLL_APPROVE, b.companyId, b.facilityId);
      if (b.status !== 'VALIDATED') throw new DomainError('INVALID_STATUS', `Batch is ${b.status}; only unposted batches can be rejected`, 409);
      await tx.payrollBatch.update({ where: { id: batchId }, data: { status: 'REVERSED' } });
      await tx.payrollLine.updateMany({ where: { batchId }, data: { status: 'REVERSED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_BATCH_REJECTED', entityType: 'pr_batch', entityId: batchId, companyId: b.companyId, data: { reason } });
      await this.outbox.add(tx, { aggregateType: 'pr_batch', aggregateId: batchId, eventType: 'fintrack.payroll_batch.rejected', payload: { batchRef: b.batchRef, version: b.sourceVersion, reason } });
      return this.load(tx, batchId);
    });
  }

  // ═════════════ payees ═════════════

  async upsertPayee(tx: Tx, companyId: string, employeeRef: string, p: { payment_method: 'BANK_TRANSFER' | 'MPESA'; payee_account: string; payee_bank_code?: string }) {
    const data = { method: p.payment_method, accountCipher: encryptPii(p.payee_account.trim()), accountLast4: last4(p.payee_account), bankCode: p.payee_bank_code ?? null };
    await tx.payrollPayee.upsert({ where: { companyId_employeeRef: { companyId, employeeRef } }, update: data, create: { companyId, employeeRef, ...data } });
  }

  /** peopletrack.payee.updated -> new destination; open net pay switches to the new method for future pay runs. */
  async ingestPayee(tx: Tx, ev: InboxEvent, f: Facility, p: PayeeUpdatedPayload): Promise<HandlerResult> {
    await this.upsertPayee(tx, f.companyId, p.employee_ref, p);
    const open = await tx.payrollLine.findMany({ where: { employeeRef: p.employee_ref, batch: { companyId: f.companyId }, status: { in: ['UNPAID', 'PARTIALLY_PAID'] } }, select: { id: true } });
    if (open.length) await tx.payrollLine.updateMany({ where: { id: { in: open.map((o) => o.id) } }, data: { method: p.payment_method } });
    await this.audit.record(tx, { action: 'PAYROLL_PAYEE_UPDATED', entityType: 'pr_payee', entityId: p.employee_ref, companyId: f.companyId, data: { method: p.payment_method, openLines: open.length } });
    return { traces: [] };
  }

  // ═════════════ periods, creditors, settings ═════════════

  async lockPeriod(user: AuthUser, companyId: string, periodCode: string) {
    assertScope(user, Permission.PAYROLL_APPROVE, companyId);
    return this.prisma.tx(async (tx) => {
      const pending = await tx.payrollBatch.count({ where: { companyId, periodCode, status: 'VALIDATED' } });
      if (pending) throw new DomainError('PENDING_BATCHES', `${pending} batch(es) for ${periodCode} still await approval or rejection`, 409);
      const p = await tx.payrollPeriod.upsert({
        where: { companyId_periodCode: { companyId, periodCode } },
        update: { status: 'LOCKED', lockedBy: user.id, lockedAt: new Date() },
        create: { companyId, periodCode, status: 'LOCKED', lockedBy: user.id, lockedAt: new Date() },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_PERIOD_LOCKED', entityType: 'pr_period', entityId: p.id, companyId, data: { periodCode } });
      return p;
    });
  }

  async unlockPeriod(user: AuthUser, companyId: string, periodCode: string, reason: string) {
    assertScope(user, Permission.PERIOD_MANAGE, companyId);
    return this.prisma.tx(async (tx) => {
      const p = await tx.payrollPeriod.findUnique({ where: { companyId_periodCode: { companyId, periodCode } } });
      if (!p || p.status !== 'LOCKED') throw new DomainError('INVALID_STATUS', `Payroll period ${periodCode} is not locked`, 409);
      const u = await tx.payrollPeriod.update({ where: { id: p.id }, data: { status: 'OPEN', lockedBy: null, lockedAt: null } });
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_PERIOD_UNLOCKED', entityType: 'pr_period', entityId: p.id, companyId, data: { periodCode, reason } });
      return u;
    });
  }

  async periods(user: AuthUser, companyId: string) {
    assertScope(user, Permission.PAYROLL_READ, companyId);
    const [periods, batches] = await Promise.all([
      this.prisma.payrollPeriod.findMany({ where: { companyId }, orderBy: { periodCode: 'desc' } }),
      this.prisma.payrollBatch.groupBy({ by: ['periodCode', 'status'], where: { companyId }, _count: { _all: true }, _sum: { netTotal: true, grossTotal: true } }),
    ]);
    return periods.map((p) => {
      const rows = batches.filter((b) => b.periodCode === p.periodCode);
      const live = rows.filter((r) => !['SUPERSEDED', 'REVERSED'].includes(r.status));
      return {
        ...p,
        batches: live.reduce((a, r) => a + r._count._all, 0),
        awaitingApproval: rows.filter((r) => r.status === 'VALIDATED').reduce((a, r) => a + r._count._all, 0),
        gross: s4(sumDec(live, (r) => dec(r._sum.grossTotal))),
        net: s4(sumDec(live, (r) => dec(r._sum.netTotal))),
      };
    });
  }

  creditors(user: AuthUser, companyId: string) {
    assertScope(user, Permission.PAYROLL_READ, companyId);
    return this.prisma.payrollCreditor.findMany({ where: { companyId }, orderBy: [{ kind: 'asc' }, { code: 'asc' }] });
  }

  async upsertCreditor(user: AuthUser, dto: { companyId: string; code: string; name: string; kind: 'STATUTORY' | 'THIRD_PARTY'; mappingKey: string; dueDay?: number | null; payeeRef?: string; active?: boolean }) {
    assertScope(user, Permission.PAYROLL_APPROVE, dto.companyId);
    return this.prisma.tx(async (tx) => {
      await resolveAccounts(tx, dto.companyId, [dto.mappingKey]);
      const data = { name: dto.name, kind: dto.kind, mappingKey: dto.mappingKey, dueDay: dto.dueDay ?? null, payeeRef: dto.payeeRef ?? null, active: dto.active ?? true };
      const c = await tx.payrollCreditor.upsert({ where: { companyId_code: { companyId: dto.companyId, code: dto.code } }, update: data, create: { companyId: dto.companyId, code: dto.code, ...data } });
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_CREDITOR_SAVED', entityType: 'pr_creditor', entityId: c.id, companyId: dto.companyId, data });
      return c;
    });
  }

  async getSettings(user: AuthUser, companyId: string) {
    assertScope(user, Permission.PAYROLL_READ, companyId);
    return this.settings(this.prisma, companyId);
  }

  async updateSettings(user: AuthUser, dto: { companyId: string; allowPartialNetPay?: boolean; statutoryDueDay?: number }) {
    assertScope(user, Permission.PAYROLL_APPROVE, dto.companyId);
    return this.prisma.tx(async (tx) => {
      const data = { ...(dto.allowPartialNetPay !== undefined ? { allowPartialNetPay: dto.allowPartialNetPay } : {}), ...(dto.statutoryDueDay !== undefined ? { statutoryDueDay: dto.statutoryDueDay } : {}) };
      const s = await tx.payrollSettings.upsert({ where: { companyId: dto.companyId }, update: data, create: { companyId: dto.companyId, ...data } });
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_SETTINGS_UPDATED', entityType: 'pr_settings', entityId: s.id, companyId: dto.companyId, data });
      return s;
    });
  }

  // ═════════════ queries ═════════════

  async list(user: AuthUser, q: { companyId: string; periodCode?: string; status?: string }) {
    assertScope(user, Permission.PAYROLL_READ, q.companyId);
    return this.prisma.payrollBatch.findMany({
      where: { companyId: q.companyId, ...(q.periodCode ? { periodCode: q.periodCode } : {}), ...(q.status ? { status: q.status as never } : {}) },
      include: { _count: { select: { lines: true } } },
      orderBy: [{ periodCode: 'desc' }, { createdAt: 'desc' }],
      take: 200,
    });
  }

  load(tx: Tx | PrismaService, batchId: string) {
    return tx.payrollBatch.findUniqueOrThrow({ where: { id: batchId }, include: { components: { orderBy: [{ kind: 'asc' }, { code: 'asc' }] }, liabilities: { include: { creditor: { select: { code: true, name: true, kind: true } } } } } });
  }

  /** Batch detail. Employee lines carry only the pseudonymous reference, net pay and a masked payment destination. */
  async get(user: AuthUser, batchId: string) {
    const b = await this.load(this.prisma, batchId).catch(() => null);
    if (!b) throw NotFound('Payroll batch', batchId);
    assertScope(user, Permission.PAYROLL_READ, b.companyId, b.facilityId);
    const [lines, payees, versions, deps] = await Promise.all([
      this.prisma.payrollLine.findMany({ where: { batchId }, orderBy: { employeeRef: 'asc' } }),
      this.prisma.payrollPayee.findMany({ where: { companyId: b.companyId, employeeRef: { in: (await this.prisma.payrollLine.findMany({ where: { batchId }, select: { employeeRef: true } })).map((l) => l.employeeRef) } }, select: { employeeRef: true, accountLast4: true, method: true } }),
      this.prisma.payrollBatch.findMany({ where: { companyId: b.companyId, sourceEntityId: b.sourceEntityId }, select: { id: true, sourceVersion: true, status: true, createdAt: true }, orderBy: { sourceVersion: 'asc' } }),
      this.prisma.department.findMany({ where: { facilityId: b.facilityId }, select: { id: true, code: true, name: true } }),
    ]);
    const payee = new Map(payees.map((p) => [p.employeeRef, p]));
    const dept = new Map(deps.map((x) => [x.id, x]));
    const creditorIds = b.components.filter((c) => c.creditorId).map((c) => c.creditorId!);
    const creditors = await this.prisma.payrollCreditor.findMany({ where: { id: { in: creditorIds } }, select: { id: true, code: true } });
    const credCode = new Map(creditors.map((c) => [c.id, c.code]));
    await logAccess(this.prisma, user, { companyId: b.companyId, action: 'VIEW', subjectType: 'EMPLOYEE', resource: `payroll.batch:${batchId}`, recordCount: lines.length });
    return {
      ...b,
      components: b.components.map((c) => ({ ...c, department: c.departmentId ? dept.get(c.departmentId)?.code ?? null : null, creditorCode: c.creditorId ? credCode.get(c.creditorId) ?? null : null })),
      liabilities: b.liabilities.map((l) => ({ ...l, open: s4(liabilityOpen(l)) })),
      lines: lines.map((l) => ({ ...l, department: l.departmentId ? dept.get(l.departmentId)?.code ?? null : null, payee: payee.has(l.employeeRef) ? mask(payee.get(l.employeeRef)!.accountLast4) : null })),
      versions,
    };
  }
}
