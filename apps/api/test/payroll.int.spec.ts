import request from 'supertest';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, EmpSpec, payrollEvent, payslip, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';

describe('Payroll liabilities (PeopleTrack -> batch -> pay run -> statutory remittance)', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const API = '/api/v1/payroll';

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
  });
  afterAll(async () => ctx.app.close());

  // ── helpers ──
  async function deliver(env: Record<string, unknown>) {
    const s = signedEvent(env, 'people-test-secret');
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    const status = await inbox.process(r.body.id);
    const ev = await ctx.prisma.inboxEvent.findUniqueOrThrow({ where: { id: r.body.id } });
    return { status, error: ev.lastError };
  }
  const batchFor = (ref: string, version = 1) => ctx.prisma.payrollBatch.findFirstOrThrow({ where: { companyId: ctx.ref.company.id, sourceEntityId: ref, sourceVersion: version } });
  async function ingest(opts: Parameters<typeof payrollEvent>[1] = {}) {
    const env = payrollEvent(ctx.ref, opts);
    const res = await deliver(env);
    expect(res).toMatchObject({ status: 'PROCESSED' });
    return { env, batch: await batchFor(env.source_entity_id, env.source_version), ref: env.source_entity_id };
  }
  const approve = (id: string, u = ctx.ref.users.checker) => http.post(`${API}/batches/${id}/approve`).set(auth(u));
  async function posted(opts: Parameters<typeof payrollEvent>[1] = {}) {
    const x = await ingest(opts);
    await approve(x.batch.id).expect(200);
    return x;
  }
  const lines = (batchId: string) => ctx.prisma.payrollLine.findMany({ where: { batchId }, orderBy: { employeeRef: 'asc' } });
  function payRun(body: Record<string, unknown>) {
    return http.post(`${API}/pay-runs`).set(auth(ctx.ref.users.payrollAccountant)).send({ companyId: ctx.ref.company.id, payDate: '2026-11-27', ...body });
  }
  async function releasedRun(body: Record<string, unknown>) {
    const r = await payRun(body).expect(201);
    await http.post(`${API}/pay-runs/${r.body.id}/approve`).set(auth(ctx.ref.users.checker)).expect(200);
    const rel = await http.post(`${API}/pay-runs/${r.body.id}/release`).set(auth(ctx.ref.users.treasury)).expect(200);
    return rel.body as { run: { id: string; items: { id: string; lineId: string; amount: string }[] }; instructions: { itemId: string; account: string; amount: string; method: string }[] };
  }
  const results = (runId: string, fileRef: string, res: { itemId: string; status: 'PAID' | 'FAILED'; reason?: string }[]) =>
    http.post(`${API}/pay-runs/${runId}/results`).set(auth(ctx.ref.users.treasury)).send({ fileRef, results: res });
  async function balance(mappingKey: string) {
    const m = await ctx.prisma.accountMapping.findUniqueOrThrow({ where: { companyId_mappingKey: { companyId: ctx.ref.company.id, mappingKey } } });
    const g = await ctx.prisma.journalLine.aggregate({ where: { accountId: m.accountId, journal: { status: { in: ['POSTED', 'REVERSED'] } } }, _sum: { debit: true, credit: true } });
    return d(g._sum.credit?.toString() ?? '0').minus(d(g._sum.debit?.toString() ?? '0'));
  }
  async function reconZero() {
    const r = await http.get(`${API}/reconciliation`).query({ companyId: ctx.ref.company.id }).set(auth(ctx.ref.users.auditor)).expect(200);
    for (const row of r.body) expect({ code: row.code, difference: row.difference }).toEqual({ code: row.code, difference: '0.0000' });
    return r.body as { code: string; glBalance: string; subledgerBalance: string }[];
  }
  const creditor = (code: string) => ctx.ref.creditors[code];

  it('validates a signed batch, posts expense and liabilities once on approval, and keeps payee data encrypted', async () => {
    const netBefore = await balance('PAYROLL_NET');
    const { batch } = await ingest({ period: '2026-10', payDate: '2026-10-28' });
    expect(batch).toMatchObject({ status: 'VALIDATED', employeeCount: 2, journalId: null });
    expect(batch.netTotal.toFixed(2)).toBe('96427.50'); // 60,595.00 + 35,832.50
    expect(batch.grossTotal.toFixed(2)).toBe('145000.00');
    expect(batch.employerTotal.toFixed(2)).toBe('4335.00'); // NSSF 2 x 1,080 + housing levy 1,350 + 825
    expect((await balance('PAYROLL_NET')).minus(netBefore).toFixed(2)).toBe('0.00'); // nothing posted before approval

    // The payroll accountant can read but not approve; the chief accountant approves.
    await approve(batch.id, ctx.ref.users.payrollAccountant).expect(403);
    const r = await approve(batch.id).expect(200);
    expect(r.body.status).toBe('POSTED');
    await approve(batch.id).expect(409); // never posted twice

    const j = await ctx.prisma.journal.findUniqueOrThrow({ where: { id: r.body.journalId }, include: { lines: { include: { account: true } } } });
    const dr = j.lines.reduce((a, l) => a.plus(d(l.debit.toString())), d(0));
    const cr = j.lines.reduce((a, l) => a.plus(d(l.credit.toString())), d(0));
    expect(dr.toFixed(2)).toBe(cr.toFixed(2));
    expect(dr.toFixed(2)).toBe('149335.00'); // gross + employer contributions
    const byCode = (code: string) => j.lines.filter((l) => l.account.code === code).reduce((a, l) => a.plus(d(l.credit.toString())).minus(d(l.debit.toString())), d(0)).toFixed(2);
    expect(byCode('2100')).toBe('96427.50'); // net salaries payable
    expect(byCode('2110')).toBe('36250.00'); // PAYE 22,500 + 13,750
    expect(byCode('2130')).toBe('4320.00'); // NSSF employee + employer
    expect(byCode('5000')).toBe('-125000.00'); // basic salaries expense (debit)
    expect(j.source).toBe('PEOPLETRACK');

    const liabs = await ctx.prisma.payrollLiability.findMany({ where: { batchId: batch.id }, include: { creditor: true } });
    const due = Object.fromEntries(liabs.map((l) => [l.creditor.code, l.dueDate.toISOString().slice(0, 10)]));
    expect(due).toMatchObject({ KRA_PAYE: '2026-11-09', NSSF: '2026-11-09', SHIF: '2026-11-09', AHL: '2026-11-09', SACCO: '2026-11-15' });
    const ahl = liabs.find((l) => l.creditor.code === 'AHL')!;
    expect([ahl.employeeAmount.toFixed(2), ahl.employerAmount.toFixed(2), ahl.amount.toFixed(2)]).toEqual(['2175.00', '2175.00', '4350.00']);

    // PII: stored encrypted, shown masked; batch rows hold no salary breakdown per employee.
    const payee = await ctx.prisma.payrollPayee.findFirstOrThrow({ where: { companyId: ctx.ref.company.id, employeeRef: (await lines(batch.id))[0].employeeRef } });
    expect(payee.accountCipher).not.toContain('0123456789012');
    expect(payee.accountCipher.startsWith('v1.')).toBe(true);
    const detail = await http.get(`${API}/batches/${batch.id}`).set(auth(ctx.ref.users.auditor)).expect(200);
    expect(JSON.stringify(detail.body)).not.toContain('0123456789012');
    expect(detail.body.lines[0].payee).toBe('••••9012');
    await reconZero();
  });

  it('dead-letters batches whose control totals or content hash do not match', async () => {
    const t = await deliver(payrollEvent(ctx.ref, { tamper: 'totals', period: '2026-09' }));
    expect(t.status).toBe('DEAD_LETTER');
    expect(t.error).toContain('Control totals do not match');
    const h = await deliver(payrollEvent(ctx.ref, { tamper: 'hash', period: '2026-09' }));
    expect(h.status).toBe('DEAD_LETTER');
    expect(h.error).toContain('content_hash');
    const bad = payrollEvent(ctx.ref, { period: '2026-09', employees: [{ ref: 'E-BAD', lines: [{ component: 'BASIC', amount: '1000.00' }, { component: 'UNKNOWN', amount: '1.00' }] }] });
    expect((await deliver(bad)).error).toContain('unknown component UNKNOWN');
    const noPayee = payrollEvent(ctx.ref, { period: '2026-09', employees: [{ ref: `E-NOPAY-${randomUUID().slice(0, 6)}`, basic: '30000.00', noPayee: true }] });
    expect((await deliver(noPayee)).error).toContain('No payment details');
  });

  it('prevents payroll run replay: same version, same content under a new id, and a second regular run for the period', async () => {
    const { env, batch } = await ingest({ period: '2026-08' });
    expect((await deliver({ ...env, event_id: randomUUID() })).status).toBe('IGNORED_DUPLICATE');

    // Identical content re-sent as a different batch id (e.g. PeopleTrack re-ran the export).
    const replay = { ...env, event_id: randomUUID(), source_entity_id: 'PAY-REPLAY-' + randomUUID().slice(0, 6) };
    (replay.payload as Record<string, unknown>).batch_ref = replay.source_entity_id;
    const r = await deliver(replay);
    expect(r.status).toBe('DEAD_LETTER');
    expect(r.error).toContain('Replay');

    // A different regular payroll for the same facility and period.
    const second = await deliver(payrollEvent(ctx.ref, { period: '2026-08', employees: [{ ref: 'E-X1', basic: '30000.00' }] }));
    expect(second.error).toContain('regular payroll for 2026-08 is already live');
    // Identical content in the next period is a normal month (fixed salaries), not a replay.
    const next = { ...env, event_id: randomUUID(), source_entity_id: 'PAY-NEXT-' + randomUUID().slice(0, 6), payload: { ...(env.payload as Record<string, unknown>), period: '2026-09', pay_date: '2026-09-25' } };
    (next.payload as Record<string, unknown>).batch_ref = next.source_entity_id;
    expect(await deliver(next)).toMatchObject({ status: 'PROCESSED' });
    // A supplementary run for the same period is fine.
    await ingest({ period: '2026-08', type: 'SUPPLEMENTARY', employees: [{ ref: 'E-X1', basic: '30000.00' }] });
    expect(await ctx.prisma.payrollBatch.count({ where: { companyId: ctx.ref.company.id, periodCode: '2026-08', status: { notIn: ['SUPERSEDED', 'REVERSED'] } } })).toBe(2);
    expect(batch.status).toBe('VALIDATED');
  });

  it('applies corrections as new versions until something is paid; after that only adjustment batches', async () => {
    const v1 = await ingest({ period: '2026-07' });
    // v2 before approval simply supersedes v1.
    const v2 = await ingest({ period: '2026-07', batchRef: v1.ref, version: 2, employees: [{ ref: `${v1.ref}-A`, basic: '70000.00' }] });
    expect((await batchFor(v1.ref, 1)).status).toBe('SUPERSEDED');
    await approve(v2.batch.id).expect(200);

    // v3 after posting (nothing paid): v2's journal and liabilities are reversed.
    const v3 = await ingest({ period: '2026-07', batchRef: v1.ref, version: 3, employees: [{ ref: `${v1.ref}-A`, basic: '72000.00' }] });
    const old = await ctx.prisma.payrollBatch.findUniqueOrThrow({ where: { id: v2.batch.id } });
    expect(old.status).toBe('REVERSED');
    expect((await ctx.prisma.journal.findUniqueOrThrow({ where: { id: old.journalId! } })).status).toBe('REVERSED');
    expect(await ctx.prisma.payrollLiability.count({ where: { batchId: old.id, reversedAt: null } })).toBe(0);
    await approve(v3.batch.id).expect(200);
    await reconZero();

    // Pay the net salary, then a v4 correction is refused.
    const rel = await releasedRun({ method: 'BANK_TRANSFER', batchIds: [v3.batch.id] });
    await results(rel.run.id, 'F-v3', rel.run.items.map((i) => ({ itemId: i.id, status: 'PAID' as const }))).expect(200);
    const v4 = await deliver(payrollEvent(ctx.ref, { period: '2026-07', batchRef: v1.ref, version: 4, employees: [{ ref: `${v1.ref}-A`, basic: '73000.00' }] }));
    expect(v4.status).toBe('DEAD_LETTER');
    expect(v4.error).toContain('ADJUSTMENT');
    expect((await ctx.prisma.payrollBatch.findUniqueOrThrow({ where: { id: v3.batch.id } })).status).toBe('PARTIALLY_SETTLED');
  });

  it('pays net salaries through an approved, released run; failed and returned payments are re-queued', async () => {
    const { batch } = await posted({ period: '2026-06', payDate: '2026-06-27' });
    const [bankLine, mpesaLine] = await lines(batch.id);
    const netBefore = await balance('PAYROLL_NET');

    // Maker-checker: preparer cannot approve (no permission) or release; checker approves; treasury releases.
    const created = await payRun({ method: 'BANK_TRANSFER', batchIds: [batch.id] }).expect(201);
    expect(created.body.items).toHaveLength(1);
    await http.post(`${API}/pay-runs/${created.body.id}/approve`).set(auth(ctx.ref.users.payrollAccountant)).expect(403);
    await http.post(`${API}/pay-runs/${created.body.id}/release`).set(auth(ctx.ref.users.treasury)).expect(409); // not approved yet
    await http.post(`${API}/pay-runs/${created.body.id}/approve`).set(auth(ctx.ref.users.checker)).expect(200);
    const rel = await http.post(`${API}/pay-runs/${created.body.id}/release`).set(auth(ctx.ref.users.treasury)).expect(200);
    expect(rel.body.instructions[0]).toMatchObject({ account: '0123456789012', method: 'BANK_TRANSFER', amount: '60595.0000' });
    const access = await ctx.prisma.auditLog.findFirst({ where: { entityId: created.body.id, action: 'PAYROLL_RUN_RELEASED' } });
    expect(JSON.stringify(access?.data)).toContain('payee_accounts');
    expect(JSON.stringify(access?.data)).not.toContain('0123456789012');
    // The same line cannot be put on a second run while it is pending.
    expect((await payRun({ items: [{ lineId: bankLine.id }], method: 'BANK_TRANSFER' })).status).toBe(409);

    // Bank rejects the payment: nothing posted, net pay still owed.
    const itemId = rel.body.run.items[0].id;
    await results(created.body.id, 'BANK-FILE-1', [{ itemId, status: 'FAILED', reason: 'Account closed' }]).expect(200);
    expect((await balance('PAYROLL_NET')).minus(netBefore).toFixed(2)).toBe('0.00');
    const open = await http.get(`${API}/open-net-pay`).query({ companyId: ctx.ref.company.id }).set(auth(ctx.ref.users.payrollAccountant)).expect(200);
    expect(open.body.find((o: { lineId: string }) => o.lineId === bankLine.id)).toMatchObject({ lastFailure: 'Account closed', onRun: false });

    // PeopleTrack sends new details (now M-PESA); the employee goes on the next M-PESA run with the other employee.
    const payee = { source_system: 'PEOPLETRACK', event_type: 'peopletrack.payee.updated', source_entity_type: 'employee_payee', source_entity_id: bankLine.employeeRef, event_id: randomUUID(), source_version: 2, occurred_at: new Date().toISOString(), facility_id: ctx.ref.facilities.nbo.externalId, correlation_id: 'c-payee', payload: { company_code: ctx.ref.company.code, employee_ref: bankLine.employeeRef, payment_method: 'MPESA', payee_account: '254700111222' } };
    expect((await deliver(payee)).status).toBe('PROCESSED');
    const m = await releasedRun({ method: 'MPESA', batchIds: [batch.id] });
    expect(m.instructions.map((i) => i.account).sort()).toEqual(['254700111222', '254712345678']);
    // M-PESA moves whole shillings: each instruction is the net pay rounded down; the cents go to payroll rounding.
    expect(m.instructions.every((i) => d(i.amount).isInteger())).toBe(true);
    const cents = m.run.items.reduce((a, i) => a.plus(d(i.amount.toString()).minus(d(i.amount.toString()).floor())), d(0));
    const roundingBefore = await balance('PAYROLL_ROUNDING');
    const paidRes = m.run.items.map((i) => ({ itemId: i.id, status: 'PAID' as const }));
    const done = await results(m.run.id, 'MPESA-B2C-77', paidRes).expect(200);
    expect(done.body.status).toBe('COMPLETED');
    // Re-importing the same result file changes nothing.
    await results(m.run.id, 'MPESA-B2C-77', paidRes).expect(200);
    expect((await balance('PAYROLL_NET')).minus(netBefore).toFixed(2)).toBe('-96427.50');
    expect((await ctx.prisma.journal.count({ where: { sourceEntityType: 'pr_pay_run', sourceEntityId: m.run.id } }))).toBe(1);
    expect(cents.gt(0)).toBe(true);
    expect((await balance('PAYROLL_ROUNDING')).minus(roundingBefore).abs().toFixed(2)).toBe(cents.toFixed(2));
    expect((await lines(batch.id)).map((l) => l.status)).toEqual(['PAID', 'PAID']);

    // The M-PESA payout for one employee is reversed later (returned): net pay re-opened.
    const returned = m.run.items.find((i) => i.lineId === mpesaLine.id)!;
    await results(m.run.id, 'MPESA-REVERSAL-1', [{ itemId: returned.id, status: 'FAILED', reason: 'Wrong recipient, reversed' }]).expect(200);
    expect((await ctx.prisma.payrollLine.findUniqueOrThrow({ where: { id: mpesaLine.id } })).status).toBe('UNPAID');
    const returnedCents = d(returned.amount.toString()).minus(d(returned.amount.toString()).floor());
    expect((await balance('PAYROLL_ROUNDING')).minus(roundingBefore).abs().toFixed(2)).toBe(cents.minus(returnedCents).toFixed(2));
    expect((await balance('PAYROLL_NET')).minus(netBefore).toFixed(2)).toBe(`-${d('96427.50').minus(mpesaLine.netPay.toString()).toFixed(2)}`);
    await reconZero();
  });

  it('enforces the partial net pay policy and never pays more than the open net pay', async () => {
    const { batch } = await posted({ period: '2026-05', employees: [{ ref: `E-PART-${randomUUID().slice(0, 6)}`, basic: '50000.00' }] });
    const [line] = await lines(batch.id);
    const net = d(line.netPay.toString());
    expect((await payRun({ method: 'BANK_TRANSFER', items: [{ lineId: line.id, amount: '1000.00' }] })).body.code).toBe('PARTIAL_NOT_ALLOWED');
    expect((await payRun({ method: 'BANK_TRANSFER', items: [{ lineId: line.id, amount: net.plus(1).toFixed(2) }] })).body.code).toBe('OVER_ALLOCATION');
    expect((await payRun({ method: 'MPESA', items: [{ lineId: line.id }] })).body.code).toBe('METHOD_MISMATCH');

    await http.post(`${API}/settings`).set(auth(ctx.ref.users.controller)).send({ companyId: ctx.ref.company.id, allowPartialNetPay: true }).expect(200);
    try {
      const rel = await releasedRun({ method: 'BANK_TRANSFER', items: [{ lineId: line.id, amount: '20000.00' }] });
      await results(rel.run.id, 'PART-1', [{ itemId: rel.run.items[0].id, status: 'PAID' }]).expect(200);
      const l = await ctx.prisma.payrollLine.findUniqueOrThrow({ where: { id: line.id } });
      expect([l.status, l.paidAmount.toFixed(2)]).toEqual(['PARTIALLY_PAID', '20000.00']);
      // The balance can be paid; one cent more cannot.
      expect((await payRun({ method: 'BANK_TRANSFER', items: [{ lineId: line.id, amount: net.minus(20000).plus('0.01').toFixed(2) }] })).body.code).toBe('OVER_ALLOCATION');
      const rest = await releasedRun({ method: 'BANK_TRANSFER', items: [{ lineId: line.id }] });
      expect(d(rest.run.items[0].amount).toFixed(2)).toBe(net.minus(20000).toFixed(2));
    } finally {
      await http.post(`${API}/settings`).set(auth(ctx.ref.users.controller)).send({ companyId: ctx.ref.company.id, allowPartialNetPay: false }).expect(200);
    }
  });

  it('settles statutory liabilities through approved remittances, with ageing and no overpayment', async () => {
    const { batch } = await posted({ period: '2026-04', payDate: '2026-04-28' });
    const paye = await ctx.prisma.payrollLiability.findFirstOrThrow({ where: { batchId: batch.id, creditorId: creditor('KRA_PAYE') } });
    const base = { companyId: ctx.ref.company.id, creditorId: creditor('KRA_PAYE'), payDate: '2026-05-08', liabilityIds: [paye.id] };

    const over = await http.post(`${API}/remittances`).set(auth(ctx.ref.users.payrollAccountant)).send({ ...base, reference: `PRN-${randomUUID().slice(0, 6)}`, amount: d(paye.amount.toString()).plus(1).toFixed(2) });
    expect(over.body.code).toBe('OVER_ALLOCATION');

    const ref = `PRN-${randomUUID().slice(0, 8)}`;
    const r = await http.post(`${API}/remittances`).set(auth(ctx.ref.users.payrollAccountant)).send({ ...base, reference: ref }).expect(201);
    expect(d(r.body.amount).toFixed(2)).toBe(paye.amount.toFixed(2));
    // Already fully scheduled: a second remittance for the same liability is refused.
    expect((await http.post(`${API}/remittances`).set(auth(ctx.ref.users.payrollAccountant)).send({ ...base, reference: `${ref}-2` })).body.code).toBe('NOTHING_OWED');
    expect((await http.post(`${API}/remittances`).set(auth(ctx.ref.users.payrollAccountant)).send({ ...base, reference: ref })).status).toBe(409);

    await http.post(`${API}/remittances/${r.body.id}/result`).set(auth(ctx.ref.users.treasury)).send({ status: 'PAID' }).expect(409); // not approved
    await http.post(`${API}/remittances/${r.body.id}/approve`).set(auth(ctx.ref.users.checker)).expect(200);
    const before = await balance('PAYROLL_LIAB:PAYE');
    const paid = await http.post(`${API}/remittances/${r.body.id}/result`).set(auth(ctx.ref.users.treasury)).send({ status: 'PAID', bankReference: 'KRA-ACK-1' }).expect(200);
    expect(paid.body.status).toBe('PAID');
    expect(before.minus(await balance('PAYROLL_LIAB:PAYE')).toFixed(2)).toBe(paye.amount.toFixed(2));
    expect((await ctx.prisma.payrollLiability.findUniqueOrThrow({ where: { id: paye.id } })).settled.toFixed(2)).toBe(paye.amount.toFixed(2));
    await http.post(`${API}/remittances/${r.body.id}/result`).set(auth(ctx.ref.users.treasury)).send({ status: 'PAID' }).expect(200); // idempotent

    // The bank later returns the payment: journal reversed, liability open again.
    await http.post(`${API}/remittances/${r.body.id}/result`).set(auth(ctx.ref.users.treasury)).send({ status: 'FAILED', reason: 'Returned: invalid PRN' }).expect(200);
    expect((await ctx.prisma.payrollLiability.findUniqueOrThrow({ where: { id: paye.id } })).settled.toFixed(2)).toBe('0.00');
    expect(before.minus(await balance('PAYROLL_LIAB:PAYE')).toFixed(2)).toBe('0.00');

    // Ageing on 2026-06-15: April liabilities due 9 May are 37 days overdue.
    const ageing = await http.get(`${API}/statutory-ageing`).query({ companyId: ctx.ref.company.id, asOf: '2026-06-15' }).set(auth(ctx.ref.users.auditor)).expect(200);
    const kra = ageing.body.find((a: { code: string }) => a.code === 'KRA_PAYE');
    expect(d(kra.d31_60).gte(d(paye.amount.toString()))).toBe(true);
    const sched = await http.get(`${API}/liability-schedule`).query({ companyId: ctx.ref.company.id, asOf: '2026-06-15' }).set(auth(ctx.ref.users.auditor)).expect(200);
    expect(sched.body.find((s: { code: string }) => s.code === 'KRA_PAYE')).toHaveProperty('nextDue');
    await reconZero();
  });

  it('posts adjustment batches: over-deducted PAYE refunded against open PAYE, recoverable net pay to staff advances', async () => {
    const orig = await posted({ period: '2026-03', employees: [{ ref: 'E-ADJ-1', basic: '60000.00' }, { ref: 'E-ADJ-2', basic: '40000.00' }] });
    const payeOpenBefore = (await ctx.prisma.payrollLiability.findMany({ where: { companyId: ctx.ref.company.id, creditorId: creditor('KRA_PAYE'), reversedAt: null } })).reduce((a, l) => a.plus(d(l.amount.toString())).minus(d(l.settled.toString())), d(0));
    const staffBefore = await balance('STAFF_ADVANCES');
    // E-ADJ-1: PAYE over-deducted by 1,500 -> refunded in net pay. E-ADJ-2: allowance paid in error, 3,000 to recover.
    const employees: EmpSpec[] = [
      { ref: 'E-ADJ-1', lines: [{ component: 'PAYE', amount: '-1500.00' }] },
      { ref: 'E-ADJ-2', lines: [{ component: 'HOUSE', amount: '-3000.00' }] },
    ];
    const adj = await ingest({ period: '2026-04', type: 'ADJUSTMENT', adjusts: orig.ref, employees });
    expect(adj.batch.netTotal.toFixed(2)).toBe('-1500.00');
    await approve(adj.batch.id).expect(200);
    const payeOpenAfter = (await ctx.prisma.payrollLiability.findMany({ where: { companyId: ctx.ref.company.id, creditorId: creditor('KRA_PAYE'), reversedAt: null } })).reduce((a, l) => a.plus(d(l.amount.toString())).minus(d(l.settled.toString())), d(0));
    expect(payeOpenBefore.minus(payeOpenAfter).toFixed(2)).toBe('1500.00');
    const offset = await ctx.prisma.liabilityAllocation.findFirst({ where: { kind: 'ADJUSTMENT', liability: { creditorId: creditor('KRA_PAYE') } } });
    expect(offset).not.toBeNull();
    // Staff advances: debit 3,000 (employee owes the hospital); asset shown as negative in a credit-positive balance.
    expect(staffBefore.minus(await balance('STAFF_ADVANCES')).toFixed(2)).toBe('3000.00');
    const [l1, l2] = await lines(adj.batch.id);
    expect([l1.status, l2.status]).toEqual(['UNPAID', 'NOT_PAYABLE']);
    await reconZero();

    // An adjustment that names a batch FinTrack has not posted retries (it may still be in flight).
    const orphan = await deliver(payrollEvent(ctx.ref, { period: '2026-04', type: 'ADJUSTMENT', adjusts: 'PAY-NOT-THERE', employees: [{ ref: 'E-ADJ-9', lines: [{ component: 'HOUSE', amount: '100.00' }] }] }));
    expect(orphan.status).toBe('FAILED');
    expect(payslip('1000.00')).toHaveLength(9);
  });

  it('locks a payroll period: pending batches block the lock, and locked periods refuse new batches', async () => {
    const pending = await ingest({ period: '2026-02' });
    const lock = () => http.post(`${API}/periods/lock`).set(auth(ctx.ref.users.checker)).send({ companyId: ctx.ref.company.id, periodCode: '2026-02' });
    expect((await lock()).body.code).toBe('PENDING_BATCHES');
    await approve(pending.batch.id).expect(200);
    expect((await lock().expect(200)).body.status).toBe('LOCKED');
    const late = await deliver(payrollEvent(ctx.ref, { period: '2026-02', type: 'SUPPLEMENTARY', employees: [{ ref: 'E-LATE', basic: '10000.00' }] }));
    expect(late.status).toBe('DEAD_LETTER');
    expect(late.error).toContain('locked');
    // Unlocking needs period:manage and a reason.
    await http.post(`${API}/periods/unlock`).set(auth(ctx.ref.users.checker)).send({ companyId: ctx.ref.company.id, periodCode: '2026-02', reason: 'Late overtime' }).expect(403);
    await http.post(`${API}/periods/unlock`).set(auth(ctx.ref.users.controller)).send({ companyId: ctx.ref.company.id, periodCode: '2026-02', reason: 'Late overtime approved' }).expect(200);
  });

  it('serialises concurrent pay runs and remittances so nothing is scheduled twice', async () => {
    const { batch } = await posted({ period: '2026-12', payDate: '2026-12-23', employees: [{ ref: `E-CC-${randomUUID().slice(0, 6)}`, basic: '40000.00' }] });
    const [line] = await lines(batch.id);
    const runs = await Promise.all([1, 2, 3].map(() => payRun({ method: 'BANK_TRANSFER', items: [{ lineId: line.id }] })));
    expect(runs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const liab = await ctx.prisma.payrollLiability.findFirstOrThrow({ where: { batchId: batch.id, creditorId: creditor('NSSF') } });
    const rems = await Promise.all([1, 2, 3].map((i) => http.post(`${API}/remittances`).set(auth(ctx.ref.users.payrollAccountant)).send({ companyId: ctx.ref.company.id, creditorId: creditor('NSSF'), reference: `NSSF-CC-${i}-${randomUUID().slice(0, 4)}`, payDate: '2026-12-30', liabilityIds: [liab.id] })));
    expect(rems.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });

  it('rejects a validated batch and reports the overview', async () => {
    const { batch } = await ingest({ period: '2026-01' });
    await http.post(`${API}/batches/${batch.id}/reject`).set(auth(ctx.ref.users.checker)).send({ reason: 'Overtime totals queried' }).expect(200);
    await approve(batch.id).expect(409);
    const ob = await ctx.prisma.outboxEvent.findFirst({ where: { aggregateId: batch.id, eventType: 'fintrack.payroll_batch.rejected' } });
    expect(ob).not.toBeNull();
    const s = await http.get(`${API}/summary`).query({ companyId: ctx.ref.company.id }).set(auth(ctx.ref.users.auditor)).expect(200);
    expect(s.body).toMatchObject({ reconciliationDifferences: 0 });
    expect(d(s.body.openStatutory).gt(0)).toBe(true);
  });
});
