import { Injectable } from '@nestjs/common';
import { PaymentMethod } from '@prisma/client';
import { d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { JournalsService, LineInput } from '../ledger/journals.service';
import { DomainError, NotFound } from '../common/errors';
import { decryptPii, mask } from '../common/pii';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { PayrollBatchesService } from './batches.service';
import { PAYROLL_NET, PAYROLL_ROUNDING, POSTED_STATES, payout, assertApprovalLimit, bankKeyFor, dec, iso, lineOpen, lineStatus, lockRows, nextDocNo, refreshBatchStatus, resolveAccounts, s4, sumDec } from './payroll-common';
import { logAccess } from '../privacy/access-log';
import { approvedRateOn } from '../ledger/fx-rates.service';
import { ReleaseService } from '../treasury/release.service';

export interface PayRunInput {
  companyId: string;
  payDate: string;
  method: 'BANK_TRANSFER' | 'MPESA';
  bankMappingKey?: string;
  /** Pay every open line of these batches that uses the run's method ... */
  batchIds?: string[];
  /** ... or exactly these lines; amount below the open net pay needs the partial-payment policy. */
  items?: { lineId: string; amount?: string }[];
}

export interface ResultInput {
  /** Bank / M-PESA result file reference; re-importing the same file is a no-op. */
  fileRef: string;
  valueDate?: string;
  results: { itemId: string; status: 'PAID' | 'FAILED'; reference?: string; reason?: string }[];
}

/**
 * Net salary pay runs: DRAFT -> APPROVED (checker != preparer) -> EXECUTING (released to bank / M-PESA by
 * payroll:pay-execute, != preparer) -> COMPLETED. Postings happen only on confirmed results:
 *   PAID      DR net salaries payable / CR bank (one journal per result file)
 *   FAILED    nothing posted; the employee's net pay stays open and can go on a later run
 *   RETURNED  (PAID then FAILED) DR bank / CR net salaries payable, net pay re-opened
 */
@Injectable()
export class PayRunsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly batches: PayrollBatchesService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly signatories: ReleaseService,
  ) {}

  private async scheduled(tx: Tx, lineIds: string[]): Promise<Map<string, Decimal>> {
    const rows = await tx.payRunItem.groupBy({ by: ['lineId'], where: { lineId: { in: lineIds }, status: 'PENDING' }, _sum: { amount: true } });
    return new Map(rows.map((r) => [r.lineId, dec(r._sum.amount)]));
  }

  async create(user: AuthUser, input: PayRunInput) {
    assertScope(user, Permission.PAYROLL_MANAGE, input.companyId);
    if (!input.batchIds?.length && !input.items?.length) throw new DomainError('EMPTY_RUN', 'Give batchIds or items');
    return this.prisma.tx(async (tx) => {
      const settings = await this.batches.settings(tx, input.companyId);
      const where = input.items?.length
        ? { id: { in: input.items.map((i) => i.lineId) } }
        : { batchId: { in: input.batchIds! }, method: input.method as PaymentMethod, status: { in: ['UNPAID', 'PARTIALLY_PAID'] as ('UNPAID' | 'PARTIALLY_PAID')[] } };
      const candidates = await tx.payrollLine.findMany({ where, select: { id: true } });
      await lockRows(tx, 'pr_lines', candidates.map((c) => c.id));
      const lines = await tx.payrollLine.findMany({ where: { id: { in: candidates.map((c) => c.id) } }, include: { batch: true } });
      const sched = await this.scheduled(tx, lines.map((l) => l.id));
      const requested = new Map((input.items ?? []).map((i) => [i.lineId, i.amount]));
      if (input.items?.length && lines.length !== new Set(input.items.map((i) => i.lineId)).size) throw new DomainError('NOT_FOUND', 'Some payroll lines were not found', 404);

      const plan: { lineId: string; amount: Decimal }[] = [];
      for (const l of lines) {
        if (l.batch.companyId !== input.companyId) throw NotFound('Payroll line', l.id);
        assertScope(user, Permission.PAYROLL_MANAGE, input.companyId, l.batch.facilityId);
        if (!(POSTED_STATES as readonly string[]).includes(l.batch.status)) throw new DomainError('NOT_PAYABLE', `Batch ${l.batch.batchRef} is ${l.batch.status}`, 409);
        if (l.method !== input.method) throw new DomainError('METHOD_MISMATCH', `${l.employeeRef} is paid by ${l.method}`, 409);
        const avail = lineOpen(l).minus(sched.get(l.id) ?? d(0));
        if (avail.lte(0)) {
          if (input.items?.length) throw new DomainError('NOT_PAYABLE', `${l.employeeRef} in ${l.batch.batchRef} has nothing left to pay (paid or already on a run)`, 409);
          continue;
        }
        const ask = requested.get(l.id);
        const amount = ask ? d(ask) : avail;
        if (amount.lte(0)) throw new DomainError('INVALID_AMOUNT', 'Amounts must be positive');
        if (amount.gt(avail)) throw new DomainError('OVER_ALLOCATION', `${l.employeeRef}: ${amount.toFixed(2)} exceeds open net pay ${avail.toFixed(2)}`, 409, { open: s4(avail) });
        if (amount.lt(avail) && !settings.allowPartialNetPay) throw new DomainError('PARTIAL_NOT_ALLOWED', `Partial net pay is not allowed by company policy (A-PAY-01); ${l.employeeRef} must be paid ${avail.toFixed(2)}`, 409);
        plan.push({ lineId: l.id, amount });
      }
      if (!plan.length) throw new DomainError('EMPTY_RUN', `Nothing open to pay by ${input.method}`);
      const currency = lines[0].batch.currency;
      const runNo = await nextDocNo(tx, input.companyId, 'PAYROLL_RUN', 'SPR');
      const run = await tx.payRun.create({ data: { companyId: input.companyId, runNo, payDate: new Date(input.payDate), currency, method: input.method, bankMappingKey: input.bankMappingKey ?? bankKeyFor(input.method), createdBy: user.id } });
      await tx.payRunItem.createMany({ data: plan.map((p) => ({ runId: run.id, lineId: p.lineId, amount: s4(p.amount) })) });
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_RUN_CREATED', entityType: 'pr_pay_run', entityId: run.id, companyId: input.companyId, data: { runNo, items: plan.length, total: s4(sumDec(plan, (p) => p.amount)) } });
      return this.load(tx, run.id);
    });
  }

  async approve(user: AuthUser, runId: string) {
    return this.prisma.tx(async (tx) => {
      const run = await this.lockRun(tx, runId);
      assertScope(user, Permission.PAYROLL_APPROVE, run.companyId);
      if (run.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Run is ${run.status}`, 409);
      if (run.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The preparer cannot approve their own pay run', 403);
      const total = sumDec(run.items, (i) => dec(i.amount));
      await assertApprovalLimit(tx, user, run.companyId, 'PAYROLL_PAY_RUN', total);
      await tx.payRun.update({ where: { id: runId }, data: { status: 'APPROVED', approvedBy: user.id, approvedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_RUN_APPROVED', entityType: 'pr_pay_run', entityId: runId, companyId: run.companyId, data: { total: s4(total) } });
      return this.load(tx, runId);
    });
  }

  /**
   * Release to the bank / M-PESA: returns the payment file (decrypted destinations) to the releasing user only.
   * The access is audit-logged; the outbox event carries no account numbers.
   */
  async release(user: AuthUser, runId: string) {
    return this.prisma.tx(async (tx) => {
      const run = await this.lockRun(tx, runId);
      assertScope(user, Permission.PAYROLL_PAY_EXECUTE, run.companyId);
      if (run.status !== 'APPROVED') throw new DomainError('INVALID_STATUS', `Run is ${run.status}; it must be APPROVED`, 409);
      if (run.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The preparer cannot release the pay run', 403);
      const total = sumDec(run.items, (i) => dec(i.amount));
      // Signatory matrix (C3): above the threshold the run waits for a second, different signatory.
      const rate = (await approvedRateOn(tx, run.companyId, run.currency, iso(run.payDate))).rate;
      const signing = await this.signatories.sign(tx, user, { companyId: run.companyId, docType: 'PAYROLL_PAY_RUN', docId: runId, docNo: run.runNo, amountBase: total.mul(rate).toDecimalPlaces(4) });
      if (!signing.release) return { run: await this.load(tx, runId), instructions: [], release: signing };
      await tx.payRun.update({ where: { id: runId }, data: { status: 'EXECUTING', releasedBy: user.id, releasedAt: new Date() } });
      const instructions = await this.instructions(tx, user, runId, 'PAYROLL_RUN_RELEASED');
      await this.outbox.add(tx, { aggregateType: 'pr_pay_run', aggregateId: runId, eventType: 'fintrack.payroll_run.released', payload: { runId, runNo: run.runNo, method: run.method, items: run.items.length, total: s4(total) } });
      return { run: await this.load(tx, runId), instructions, release: signing };
    });
  }

  /** Re-issue the payment file of a released run (e.g. upload failed). Audit-logged like the release. */
  async paymentFile(user: AuthUser, runId: string) {
    return this.prisma.tx(async (tx) => {
      const run = await this.lockRun(tx, runId);
      assertScope(user, Permission.PAYROLL_PAY_EXECUTE, run.companyId);
      if (run.status !== 'EXECUTING') throw new DomainError('INVALID_STATUS', `Run is ${run.status}; the file is only available while executing`, 409);
      return this.instructions(tx, user, runId, 'PAYROLL_RUN_FILE_ISSUED');
    });
  }

  private async instructions(tx: Tx, user: AuthUser, runId: string, action: string) {
    const run = await this.load(tx, runId);
    const pending = run.items.filter((i) => i.status === 'PENDING');
    const payees = await tx.payrollPayee.findMany({ where: { companyId: run.companyId, employeeRef: { in: pending.map((i) => i.line.employeeRef) } } });
    const byRef = new Map(payees.map((p) => [p.employeeRef, p]));
    const out = pending.map((i) => {
      const p = byRef.get(i.line.employeeRef);
      if (!p) throw new DomainError('NO_PAYEE', `No payment details for ${i.line.employeeRef}`, 409);
      if (p.method !== run.method) throw new DomainError('METHOD_MISMATCH', `${i.line.employeeRef} is now paid by ${p.method}; cancel and re-create the run`, 409);
      return { itemId: i.id, employeeRef: i.line.employeeRef, method: p.method, account: decryptPii(p.accountCipher), bankCode: p.bankCode, amount: s4(payout(run.method, dec(i.amount)).pay), currency: run.currency, reference: `${run.runNo}/${i.line.employeeRef}` };
    });
    // Log that destinations were disclosed, and to whom; never the values themselves.
    await this.audit.record(tx, { actorId: user.id, action, entityType: 'pr_pay_run', entityId: runId, companyId: run.companyId, data: { piiAccess: 'payee_accounts', records: out.length } });
    await logAccess(tx, user, { companyId: run.companyId, action: 'DECRYPT', subjectType: 'EMPLOYEE', resource: `payroll.pay_run:${runId}`, recordCount: out.length, purpose: action === 'PAYROLL_RUN_RELEASED' ? 'Pay run release' : 'Payment file reissue' });
    return out;
  }

  async cancel(user: AuthUser, runId: string) {
    return this.prisma.tx(async (tx) => {
      const run = await this.lockRun(tx, runId);
      assertScope(user, Permission.PAYROLL_MANAGE, run.companyId);
      if (!['DRAFT', 'APPROVED'].includes(run.status)) throw new DomainError('INVALID_STATUS', `Run is ${run.status}`, 409);
      await tx.payRunItem.updateMany({ where: { runId }, data: { status: 'CANCELLED' } });
      await tx.payRun.update({ where: { id: runId }, data: { status: 'CANCELLED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_RUN_CANCELLED', entityType: 'pr_pay_run', entityId: runId, companyId: run.companyId });
      return this.load(tx, runId);
    });
  }

  /** Apply a bank / M-PESA result file. Idempotent per file reference and per item status. */
  async recordResults(user: AuthUser, runId: string, input: ResultInput) {
    return this.prisma.tx((tx) => this.resultsInTx(tx, user.id, runId, input, (companyId) => assertScope(user, Permission.PAYROLL_PAY_EXECUTE, companyId)));
  }

  /** The same, for results that came from the bank link (Increment 27); the actor is whoever sent the transfers. */
  applyBankResults(tx: Tx, actorId: string, runId: string, input: ResultInput) {
    return this.resultsInTx(tx, actorId, runId, input);
  }

  private async resultsInTx(tx: Tx, actorId: string, runId: string, input: ResultInput, authorise?: (companyId: string) => void) {
    const run = await this.lockRun(tx, runId);
    authorise?.(run.companyId);
    if (!['EXECUTING', 'COMPLETED'].includes(run.status)) throw new DomainError('INVALID_STATUS', `Run is ${run.status}; results can only be recorded after release`, 409);
    const seen = await tx.payRunResultFile.findUnique({ where: { runId_fileRef: { runId, fileRef: input.fileRef } } });
    if (seen) return this.load(tx, runId);

    const byId = new Map(run.items.map((i) => [i.id, i]));
    for (const r of input.results) if (!byId.has(r.itemId)) throw NotFound('Pay run item', r.itemId);
    if (new Set(input.results.map((r) => r.itemId)).size !== input.results.length) throw new DomainError('DUPLICATE_ITEM', 'An item appears twice in the result file');
    await lockRows(tx, 'pr_lines', input.results.map((r) => byId.get(r.itemId)!.lineId));
    const lines = new Map((await tx.payrollLine.findMany({ where: { id: { in: run.items.map((i) => i.lineId) } }, include: { batch: true } })).map((l) => [l.id, l]));

    const paid: { itemId: string; lineId: string; amount: Decimal; reference?: string }[] = [];
    let failed = 0;
    const touchedBatches = new Set<string>();
    const valueDate = input.valueDate ?? iso(run.payDate);
    for (const r of input.results) {
      const item = byId.get(r.itemId)!;
      const line = lines.get(item.lineId)!;
      if (item.status === r.status) continue; // already applied
      if (item.status === 'CANCELLED') throw new DomainError('INVALID_STATUS', 'Item was cancelled', 409);
      if (item.status === 'PENDING' && r.status === 'PAID') {
        if (dec(item.amount).gt(lineOpen(line))) throw new DomainError('OVER_ALLOCATION', `${line.employeeRef}: payment exceeds open net pay`, 409);
        paid.push({ itemId: item.id, lineId: line.id, amount: dec(item.amount), reference: r.reference });
      } else if (item.status === 'PENDING' && r.status === 'FAILED') {
        failed++;
        await tx.payRunItem.update({ where: { id: item.id }, data: { status: 'FAILED', failureReason: r.reason ?? 'Rejected by bank', reference: r.reference ?? null } });
      } else if (item.status === 'PAID' && r.status === 'FAILED') {
        failed++;
        await this.returnPayment(tx, actorId, run, item, line, r.reason ?? 'Returned by bank', valueDate);
        touchedBatches.add(line.batchId);
      } else throw new DomainError('INVALID_STATUS', `Cannot move item from ${item.status} to ${r.status}`, 409);
    }

    let journalId: string | null = null;
    if (paid.length) {
      const acct = await resolveAccounts(tx, run.companyId, [PAYROLL_NET, run.bankMappingKey]);
      const perBatch = new Map<string, Decimal>();
      for (const p of paid) {
        const b = lines.get(p.lineId)!.batchId;
        perBatch.set(b, (perBatch.get(b) ?? d(0)).plus(p.amount));
      }
      const jl: LineInput[] = [];
      for (const [batchId, amt] of perBatch) {
        const b = [...lines.values()].find((l) => l.batchId === batchId)!.batch;
        jl.push({ accountId: acct.get(PAYROLL_NET)!, currency: run.currency, debit: s4(amt), credit: '0', facilityId: b.facilityId, description: `Net pay ${b.batchRef}`, dimensions: { pay_run: run.runNo, payroll_batch: b.batchRef, file_ref: input.fileRef } });
      }
      // M-PESA moves whole shillings: the bank pays the rounded amount and the cents go to payroll rounding.
      const outs = paid.map((p) => payout(run.method, p.amount));
      const total = sumDec(outs, (o) => o.pay);
      const rounding = sumDec(outs, (o) => o.rounding);
      jl.push({ accountId: acct.get(run.bankMappingKey)!, currency: run.currency, debit: '0', credit: s4(total), description: `${run.runNo} ${input.fileRef}`, dimensions: { pay_run: run.runNo, file_ref: input.fileRef, items: paid.length } });
      if (rounding.gt(0)) {
        const r = await resolveAccounts(tx, run.companyId, [PAYROLL_ROUNDING]);
        jl.push({ accountId: r.get(PAYROLL_ROUNDING)!, currency: run.currency, debit: '0', credit: s4(rounding), description: `M-PESA rounding ${run.runNo}`, dimensions: { pay_run: run.runNo, file_ref: input.fileRef } });
      }
      const { journal } = await this.journals.postSystemJournal(tx, actorId, {
        companyId: run.companyId,
        journalDate: valueDate,
        description: `Salary pay run ${run.runNo} (${run.method.toLowerCase()}) result ${input.fileRef}`,
        idempotencyKey: `PAYROLL_PAY:${run.id}:${input.fileRef}`,
        source: 'FINTRACK',
        sourceEntityType: 'pr_pay_run',
        sourceEntityId: run.id,
        lines: jl,
      });
      journalId = journal.id;
      for (const p of paid) {
        const line = lines.get(p.lineId)!;
        const newPaid = dec(line.paidAmount).plus(p.amount);
        await tx.payrollLine.update({ where: { id: line.id }, data: { paidAmount: s4(newPaid), status: lineStatus(dec(line.netPay), newPaid) } });
        await tx.payRunItem.update({ where: { id: p.itemId }, data: { status: 'PAID', reference: p.reference ?? null, journalId: journal.id, failureReason: null } });
        touchedBatches.add(line.batchId);
      }
    }
    await tx.payRunResultFile.create({ data: { runId, fileRef: input.fileRef, paid: paid.length, failed, journalId, createdBy: actorId } });
    for (const b of touchedBatches) await refreshBatchStatus(tx, b);
    const pending = await tx.payRunItem.count({ where: { runId, status: 'PENDING' } });
    if (pending === 0 && run.status !== 'COMPLETED') await tx.payRun.update({ where: { id: runId }, data: { status: 'COMPLETED' } });
    await this.audit.record(tx, { actorId, action: 'PAYROLL_RUN_RESULTS', entityType: 'pr_pay_run', entityId: runId, companyId: run.companyId, data: { fileRef: input.fileRef, paid: paid.length, failed, journalId } });
    if (paid.length) await this.outbox.add(tx, { aggregateType: 'pr_pay_run', aggregateId: runId, eventType: 'fintrack.payroll_pay.settled', payload: { runId, runNo: run.runNo, fileRef: input.fileRef, paid: paid.length, failed } });
    return this.load(tx, runId);
  }

  private async returnPayment(
    tx: Tx,
    actorId: string,
    run: { id: string; companyId: string; runNo: string; currency: string; bankMappingKey: string; method: string },
    item: { id: string; amount: unknown; lineId: string },
    line: { id: string; netPay: unknown; paidAmount: unknown; batch: { facilityId: string; batchRef: string } },
    reason: string,
    valueDate: string,
  ) {
    const amt = dec(item.amount as string);
    const { pay, rounding } = payout(run.method, amt);
    const acct = await resolveAccounts(tx, run.companyId, rounding.gt(0) ? [PAYROLL_NET, run.bankMappingKey, PAYROLL_ROUNDING] : [PAYROLL_NET, run.bankMappingKey]);
    const dims = { pay_run: run.runNo, payroll_batch: line.batch.batchRef, pay_item: item.id };
    const { journal } = await this.journals.postSystemJournal(tx, actorId, {
      companyId: run.companyId,
      journalDate: valueDate,
      description: `Salary payment returned (${run.runNo}): ${reason}`.slice(0, 250),
      idempotencyKey: `PAYROLL_PAY_RETURN:${item.id}`,
      source: 'FINTRACK',
      sourceEntityType: 'pr_pay_run_item',
      sourceEntityId: item.id,
      lines: [
        { accountId: acct.get(run.bankMappingKey)!, currency: run.currency, debit: s4(pay), credit: '0', description: `Return ${run.runNo}`, dimensions: dims },
        ...(rounding.gt(0) ? [{ accountId: acct.get(PAYROLL_ROUNDING)!, currency: run.currency, debit: s4(rounding), credit: '0', description: `M-PESA rounding reversed ${run.runNo}`, dimensions: dims }] : []),
        { accountId: acct.get(PAYROLL_NET)!, currency: run.currency, debit: '0', credit: s4(amt), facilityId: line.batch.facilityId, description: `Net pay re-opened ${line.batch.batchRef}`, dimensions: dims },
      ],
    });
    const newPaid = dec(line.paidAmount as string).minus(amt);
    await tx.payrollLine.update({ where: { id: line.id }, data: { paidAmount: s4(newPaid), status: lineStatus(dec(line.netPay as string), newPaid) } });
    await tx.payRunItem.update({ where: { id: item.id }, data: { status: 'FAILED', failureReason: reason, returnJournalId: journal.id } });
  }

  private async lockRun(tx: Tx, runId: string) {
    const r = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM pr_pay_runs WHERE id = ${runId}::uuid FOR UPDATE`;
    if (!r.length) throw NotFound('Pay run', runId);
    return tx.payRun.findUniqueOrThrow({ where: { id: runId }, include: { items: true } });
  }

  load(tx: Tx | PrismaService, runId: string) {
    return tx.payRun.findUniqueOrThrow({
      where: { id: runId },
      include: { items: { include: { line: { include: { batch: { select: { batchRef: true, periodCode: true, facilityId: true } } } } }, orderBy: { id: 'asc' } }, results: { orderBy: { createdAt: 'asc' } } },
    });
  }

  async get(user: AuthUser, runId: string) {
    const run = await this.load(this.prisma, runId).catch(() => null);
    if (!run) throw NotFound('Pay run', runId);
    assertScope(user, Permission.PAYROLL_READ, run.companyId);
    const payees = await this.prisma.payrollPayee.findMany({ where: { companyId: run.companyId, employeeRef: { in: run.items.map((i) => i.line.employeeRef) } }, select: { employeeRef: true, accountLast4: true } });
    const m = new Map(payees.map((p) => [p.employeeRef, mask(p.accountLast4)]));
    return { ...run, items: run.items.map((i) => ({ ...i, payee: m.get(i.line.employeeRef) ?? null })) };
  }

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.PAYROLL_READ, companyId);
    const runs = await this.prisma.payRun.findMany({ where: { companyId }, include: { items: { select: { amount: true, status: true } } }, orderBy: { createdAt: 'desc' }, take: 100 });
    return runs.map(({ items, ...r }) => ({
      ...r,
      itemCount: items.length,
      total: s4(sumDec(items, (i) => dec(i.amount))),
      paid: s4(sumDec(items.filter((i) => i.status === 'PAID'), (i) => dec(i.amount))),
      failed: items.filter((i) => i.status === 'FAILED').length,
      pending: items.filter((i) => i.status === 'PENDING').length,
    }));
  }

  /** Net pay still owed (failed or never paid) - the re-queue list for the next pay run. */
  async openNetPay(user: AuthUser, companyId: string) {
    assertScope(user, Permission.PAYROLL_READ, companyId);
    const lines = await this.prisma.payrollLine.findMany({
      where: { batch: { companyId, status: { in: [...POSTED_STATES] } }, status: { in: ['UNPAID', 'PARTIALLY_PAID'] } },
      include: { batch: { select: { id: true, batchRef: true, periodCode: true, payDate: true } }, items: { where: { status: { in: ['PENDING', 'FAILED'] } }, select: { status: true, failureReason: true, runId: true } } },
      orderBy: [{ batch: { payDate: 'asc' } }, { employeeRef: 'asc' }],
      take: 1000,
    });
    return lines.map((l) => {
      const pending = l.items.filter((i) => i.status === 'PENDING');
      const lastFail = l.items.filter((i) => i.status === 'FAILED').pop();
      return { lineId: l.id, employeeRef: l.employeeRef, method: l.method, batch: l.batch, netPay: l.netPay, open: s4(lineOpen(l)), onRun: pending.length > 0, lastFailure: lastFail?.failureReason ?? null };
    });
  }
}
