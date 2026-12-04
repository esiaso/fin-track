import request from 'supertest';
import { randomUUID } from 'crypto';
import { d } from '@fintrack/shared';
import { createTestApp, EmpSpec, payrollEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';
import { DevDaraja, startDevDaraja } from '../scripts/dev-daraja';

/**
 * Banking adapters (Increment 27): connections, Equity Bank (stub) payment instructions out with status and statements
 * in, and M-PESA through Daraja (against the Daraja test double): B2C salary payouts with result callbacks, time-outs
 * resolved by hand, and C2B paybill confirmations matched to receipts.
 */
describe('Banking adapters: Equity Bank stub and M-PESA Daraja', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  let daraja: DevDaraja;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const K = `B${randomUUID().slice(0, 4).toUpperCase()}`;
  const bank: Record<string, string> = {};
  const conn: Record<string, string> = {};
  const SECRETS = { consumerKey: 'dev-key', consumerSecret: 'dev-secret', securityCredential: `cred-${K}-do-not-leak` };

  async function deliver(env: Record<string, unknown>, secret: string) {
    const s = signedEvent(env, secret);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    const status = await inbox.process(r.body.id);
    const ev = await ctx.prisma.inboxEvent.findUniqueOrThrow({ where: { id: r.body.id } });
    if (status !== 'PROCESSED') throw new Error(`event ${status}: ${ev.lastError}`);
  }
  const envelope = (system: string, eventType: string, entityType: string, entityId: string, payload: Record<string, unknown>) => ({
    source_system: system, event_type: eventType, source_entity_type: entityType, source_entity_id: entityId, event_id: randomUUID(), source_version: 1,
    occurred_at: new Date().toISOString(), facility_id: ctx.ref.facilities.nbo.externalId, correlation_id: `corr-${entityId}`, payload: { company_code: ctx.ref.company.code, ...payload },
  });
  const supply = (type: string, entity: string, id: string, payload: Record<string, unknown>) => deliver(envelope('SUPPLYTRACK', type, entity, id, payload), 'supply-test-secret');

  /** A posted 3-way matched supplier invoice of 5,000 + VAT 800 = 5,800. */
  async function supplierInvoice(payeeRef: string) {
    const sid = `SUP-${randomUUID().slice(0, 6)}`;
    await supply('supplytrack.supplier.approved', 'supplier', sid, { supplier_id: sid, code: sid, name: `Supplier ${sid}`, currency: 'KES', payment_terms_days: 30, withholding_rate: '0', payee_ref: payeeRef, status: 'ACTIVE' });
    const poNo = `PO-${randomUUID().slice(0, 6)}`;
    await supply('supplytrack.po.approved', 'purchase_order', poNo, { po_number: poNo, supplier_id: sid, currency: 'KES', order_date: '2026-11-01', lines: [{ line_ref: '1', description: 'Gloves', qty: '100', unit_price: '50', tax_rate: '0.16', expense_key: 'AP_EXPENSE:MEDICAL_SUPPLIES' }] });
    const g = `GRN-${randomUUID().slice(0, 6)}`;
    await supply('supplytrack.grn.accepted', 'goods_receipt', g, { grn_number: g, po_number: poNo, received_date: '2026-11-03', lines: [{ po_line_ref: '1', qty_accepted: '100' }] });
    const no = `INV-${randomUUID().slice(0, 6)}`;
    await supply('supplytrack.invoice.received', 'supplier_invoice', no, { supplier_id: sid, invoice_number: no, po_number: poNo, match_type: 'THREE_WAY', invoice_date: '2026-11-05', currency: 'KES', subtotal: '5000.0000', tax_amount: '800.0000', total: '5800.0000', lines: [{ po_line_ref: '1', description: 'line', qty: '100', unit_price: '50', tax_amount: '800.0000' }] });
    const inv = await ctx.prisma.apInvoice.findFirstOrThrow({ where: { sourceEntityId: no } });
    expect(inv.status).toBe('POSTED');
    return inv;
  }

  /** An approved payroll batch, paid by an M-PESA pay run that is approved and released. */
  async function releasedMpesaRun(employees: EmpSpec[], period = '2026-11') {
    const env = payrollEvent(ctx.ref, { employees, period, payDate: `${period}-27` });
    await deliver(env, 'people-test-secret');
    const batch = await ctx.prisma.payrollBatch.findFirstOrThrow({ where: { companyId: cid(), sourceEntityId: env.source_entity_id } });
    await http.post(`/api/v1/payroll/batches/${batch.id}/approve`).set(auth(u().checker)).expect(200);
    const run = await http.post('/api/v1/payroll/pay-runs').set(auth(u().payrollAccountant)).send({ companyId: cid(), payDate: '2026-11-27', method: 'MPESA', batchIds: [batch.id] }).expect(201);
    await http.post(`/api/v1/payroll/pay-runs/${run.body.id}/approve`).set(auth(u().checker)).expect(200);
    await http.post(`/api/v1/payroll/pay-runs/${run.body.id}/release`).set(auth(u().treasury)).expect(200);
    return run.body.id as string;
  }

  const transfers = (q: Record<string, string>) => http.get('/api/v1/banking/transfers').query({ companyId: cid(), ...q }).set(auth(u().treasury)).expect(200).then((r) => r.body as { id: string; reference: string; status: string; receipt: string | null; failureReason: string | null; appliedAt: string | null; lastError: string | null; payee: string; sourceId: string }[]);
  const callbackPath = (url: string) => url.replace(/^https?:\/\/[^/]+/, '');

  beforeAll(async () => {
    daraja = await startDevDaraja({ autoCallback: false });
    process.env.DARAJA_BASE_URL = daraja.url;
    process.env.PUBLIC_API_URL = 'https://fintrack.test/api/v1';
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
    for (const [code, kind] of [['1000', 'BANK'], ['1050', 'MPESA']] as const) {
      const b = await ctx.prisma.bankAccount.create({ data: { companyId: cid(), accountId: ctx.ref.accounts[code], code: `${K}-${code}`, name: `Account ${code}`, kind, currency: 'KES', createdBy: u().maker.id } });
      bank[code] = b.id;
    }
  });
  afterAll(async () => {
    delete process.env.DARAJA_BASE_URL;
    delete process.env.PUBLIC_API_URL;
    await ctx.app.close();
    await daraja.close();
  });

  it('connects accounts to their channel; credentials are write-only and changes are limited and audited', async () => {
    const base = { companyId: cid(), bankAccountId: bank['1000'], provider: 'EQUITY_STUB' };
    await http.post('/api/v1/banking/connections').set(auth(u().treasury)).send(base).expect(403); // cash:manage is not enough
    const wrongKind = await http.post('/api/v1/banking/connections').set(auth(u().controller)).send({ ...base, bankAccountId: bank['1050'] }).expect(422);
    expect(wrongKind.body.message).toMatch(/BANK accounts/);
    conn.equity = (await http.post('/api/v1/banking/connections').set(auth(u().controller)).send(base).expect(201)).body.id;
    await http.post('/api/v1/banking/connections').set(auth(u().controller)).send(base).expect(409);

    const m = { companyId: cid(), bankAccountId: bank['1050'], provider: 'MPESA_DARAJA', environment: 'SANDBOX', shortCode: '600981', initiatorName: 'fintrack_api', c2bShortCode: '600984' };
    await http.post('/api/v1/banking/connections').set(auth(u().controller)).send({ ...m, secrets: { password: 'x' } }).expect(422);
    await http.post('/api/v1/banking/connections').set(auth(u().controller)).send({ ...m, shortCode: '12' }).expect(422);
    conn.mpesa = (await http.post('/api/v1/banking/connections').set(auth(u().controller)).send({ ...m, secrets: SECRETS }).expect(201)).body.id;

    const list = await http.get('/api/v1/banking/connections').query({ companyId: cid() }).set(auth(u().treasury)).expect(200);
    expect(list.body).toMatchObject({ canManage: false, callbacksReady: true });
    const mp = list.body.connections.find((c: { id: string }) => c.id === conn.mpesa);
    expect(mp).toMatchObject({ provider: 'MPESA_DARAJA', environment: 'SANDBOX', shortCode: '600981', c2bShortCode: '600984', credentialsSet: ['consumerKey', 'consumerSecret', 'securityCredential'], collects: true, canPullStatement: false, bankAccount: { code: `${K}-1050`, kind: 'MPESA' } });
    expect(JSON.stringify(list.body)).not.toContain(SECRETS.securityCredential);
    const row = await ctx.prisma.bankConnection.findUniqueOrThrow({ where: { id: conn.mpesa } });
    expect(row.secretsCipher).not.toContain('dev-secret');

    // Register the paybill URLs; they carry the connection's secret token.
    await http.post(`/api/v1/banking/connections/${conn.mpesa}/register-c2b`).set(auth(u().controller)).expect(200);
    const reg = daraja.registrations.at(-1)!;
    expect(reg.ShortCode).toBe('600984');
    expect(reg.ConfirmationURL).toMatch(/^https:\/\/fintrack\.test\/api\/v1\/banking\/daraja\/[0-9a-f]{48}\/c2b\/confirmation$/);
    // A new short code means registering again.
    await http.patch(`/api/v1/banking/connections/${conn.mpesa}`).set(auth(u().controller)).send({ c2bShortCode: '600985' }).expect(200);
    expect((await ctx.prisma.bankConnection.findUniqueOrThrow({ where: { id: conn.mpesa } })).c2bRegisteredAt).toBeNull();
    await http.patch(`/api/v1/banking/connections/${conn.mpesa}`).set(auth(u().controller)).send({ c2bShortCode: '600984' }).expect(200);
    await http.post(`/api/v1/banking/connections/${conn.mpesa}/register-c2b`).set(auth(u().controller)).expect(200);
    const audit = await ctx.prisma.auditLog.findMany({ where: { entityId: conn.mpesa }, orderBy: { seq: 'asc' } });
    expect(audit.map((a) => a.action)).toEqual(['BANK_CONNECTION_CREATED', 'BANK_C2B_REGISTERED', 'BANK_CONNECTION_UPDATED', 'BANK_CONNECTION_UPDATED', 'BANK_C2B_REGISTERED']);
    expect(JSON.stringify(audit.map((a) => a.data))).not.toContain(SECRETS.securityCredential);
  });

  it('Equity (stub): sends a released supplier run, follows each payment to its result, and pulls the statement', async () => {
    const ok = await supplierInvoice(`vault:${K}-OK`);
    const closed = await supplierInvoice(`vault:${K}-CLOSED`);
    const run = await http.post('/api/v1/ap/payment-runs').set(auth(u().apOfficer)).send({ companyId: cid(), paymentDate: '2026-11-25', currency: 'KES', items: [{ invoiceId: ok.id, amount: '5800' }, { invoiceId: closed.id, amount: '5800' }] }).expect(201);
    const runId = run.body.id as string;
    await http.post('/api/v1/banking/send').set(auth(u().treasury)).send({ runType: 'AP', runId }).expect(409); // not released yet
    await http.post(`/api/v1/ap/payment-runs/${runId}/approve`).set(auth(u().checker)).expect(200);
    await http.post(`/api/v1/ap/payment-runs/${runId}/execute`).set(auth(u().treasury)).expect(200);
    await http.post('/api/v1/banking/send').set(auth(u().arOfficer)).send({ runType: 'AP', runId }).expect(403);

    const sent = await http.post('/api/v1/banking/send').set(auth(u().treasury)).send({ runType: 'AP', runId }).expect(200);
    expect(sent.body).toMatchObject({ sent: 2, accepted: 2, rejected: 0, unknown: 0, applied: 0, provider: 'EQUITY_STUB', polls: true });
    // Nothing is posted until the bank answers; sending again sends nothing new.
    expect((await ctx.prisma.paymentRunItem.findMany({ where: { runId } })).map((i) => i.status)).toEqual(['PENDING', 'PENDING']);
    expect((await http.post('/api/v1/banking/send').set(auth(u().treasury)).send({ runType: 'AP', runId }).expect(200)).body).toMatchObject({ sent: 0 });

    const polled = await http.post(`/api/v1/banking/connections/${conn.equity}/poll`).set(auth(u().treasury)).expect(200);
    expect(polled.body).toMatchObject({ checked: 2, paid: 1, failed: 1, applied: 2 });
    const ts = await transfers({ runId });
    const paid = ts.find((t) => t.payee === `vault:${K}-OK`)!;
    expect(paid).toMatchObject({ status: 'PAID', reference: expect.stringMatching(/^PR-\d{6}\/INV-/) });
    expect(paid.receipt).toMatch(/^FT[0-9A-F]{10}$/);
    expect(paid.appliedAt).not.toBeNull();
    expect(ts.find((t) => t.payee === `vault:${K}-CLOSED`)).toMatchObject({ status: 'FAILED', failureReason: 'Beneficiary account closed' });

    const items = await ctx.prisma.paymentRunItem.findMany({ where: { runId }, include: { run: true } });
    const pi = items.find((i) => i.invoiceId === ok.id)!;
    expect(pi).toMatchObject({ status: 'PAID', bankReference: paid.receipt });
    expect(pi.journalId).not.toBeNull();
    expect(items.find((i) => i.invoiceId === closed.id)).toMatchObject({ status: 'FAILED', failureReason: 'Beneficiary account closed', journalId: null });
    expect(items[0].run.status).toBe('COMPLETED');
    expect((await ctx.prisma.apInvoice.findUniqueOrThrow({ where: { id: ok.id } })).status).toBe('SETTLED');

    // The statement holds what the bank paid and is matched to the payment in the books.
    const st = await http.post(`/api/v1/banking/connections/${conn.equity}/statement`).set(auth(u().treasury)).send({}).expect(200);
    expect(st.body.duplicate).toBe(false);
    const lines = await ctx.prisma.bankStatementLine.findMany({ where: { statementId: st.body.statement.id } });
    expect(lines.map((l) => [l.amount.toFixed(2), l.bankTxnId])).toEqual([['-5800.00', paid.receipt]]);
    expect(st.body.statement.closingBalance).toBe('-5800');
    expect(st.body.autoMatch).toMatchObject({ confirmed: 1, openStatementLines: 0 });
    expect((await http.post(`/api/v1/banking/connections/${conn.equity}/statement`).set(auth(u().treasury)).send({}).expect(409)).body.code).toBe('NOTHING_TO_PULL');
    await http.post(`/api/v1/banking/connections/${conn.mpesa}/statement`).set(auth(u().treasury)).send({}).expect(422);
  });

  it('M-PESA (Daraja): pays salaries by B2C, applies result callbacks once, and leaves unclear payments for a person', async () => {
    const R = randomUUID().slice(0, 4);
    const runId = await releasedMpesaRun([
      { ref: `E-${R}-1`, basic: '30000.00', method: 'MPESA', account: '0712 000 111' }, // net 25,220 paid
      { ref: `E-${R}-2`, basic: '30000.00', method: 'MPESA', account: '254712340000' }, // M-PESA declines
      { ref: `E-${R}-3`, basic: '30000.00', method: 'MPESA', account: '254712349999' }, // result never arrives
      { ref: `E-${R}-4`, basic: '45000.00', method: 'MPESA', account: '254722000444' }, // net 35,832.50: M-PESA pays 35,832, the 0.50 goes to payroll rounding
    ]);
    const before = daraja.b2c.length;
    const sent = await http.post('/api/v1/banking/send').set(auth(u().treasury)).send({ runType: 'PAYROLL', runId }).expect(200);
    expect(sent.body).toMatchObject({ sent: 4, accepted: 4, rejected: 0, unknown: 0, applied: 0, provider: 'MPESA_DARAJA', polls: false });
    const reqs = daraja.b2c.slice(before).sort((a, b) => a.PartyB.localeCompare(b.PartyB));
    expect(reqs.map((r) => [r.CommandID, r.PartyA, r.PartyB, r.Amount, r.InitiatorName, r.SecurityCredential])).toEqual([
      ['SalaryPayment', '600981', '254712000111', 25220, 'fintrack_api', SECRETS.securityCredential],
      ['SalaryPayment', '600981', '254712340000', 25220, 'fintrack_api', SECRETS.securityCredential],
      ['SalaryPayment', '600981', '254712349999', 25220, 'fintrack_api', SECRETS.securityCredential],
      ['SalaryPayment', '600981', '254722000444', 35832, 'fintrack_api', SECRETS.securityCredential],
    ]);
    expect(reqs[0].ResultURL).toMatch(/\/banking\/daraja\/[0-9a-f]{48}\/b2c\/result$/);
    let ts = await transfers({ runId });
    expect(ts.find((t) => t.payee.startsWith(`E-${R}-4`))).toMatchObject({ status: 'SUBMITTED', amount: '35832' });
    expect(ts.find((t) => t.payee.startsWith(`E-${R}-1`))!.payee).toBe(`E-${R}-1 ••••0111`);
    // The PII access is logged.
    expect(await ctx.prisma.accessLog.count({ where: { companyId: cid(), resource: `payroll.pay_run:${runId}`, purpose: 'Pay run sent to M-PESA (Daraja)' } })).toBe(1);

    // Callbacks: one paid, one declined. A wrong token is refused; a repeat changes nothing.
    const path = callbackPath(reqs[0].ResultURL);
    await http.post(path.replace(/[0-9a-f]{48}/, 'f'.repeat(48))).send(daraja.resultFor(reqs[0])).expect(404);
    const paidBody = daraja.resultFor(reqs[0]);
    expect((await http.post(path).send(paidBody).expect(200)).body).toEqual({ ResultCode: 0, ResultDesc: 'Accepted' });
    await http.post(path).send(paidBody).expect(200);
    await http.post(path).send(daraja.resultFor(reqs[1])).expect(200);
    await http.post(path).send(daraja.resultFor(reqs[3])).expect(200);
    // The third timed out in M-PESA's queue.
    await http.post(callbackPath(reqs[2].QueueTimeOutURL)).send({ Result: { ResultCode: 1, ResultDesc: 'The request timed out', OriginatorConversationID: reqs[2].OriginatorConversationID, ConversationID: reqs[2].ConversationID } }).expect(200);

    ts = await transfers({ runId });
    const t1 = ts.find((t) => t.payee.startsWith(`E-${R}-1`))!;
    expect(t1).toMatchObject({ status: 'PAID', receipt: expect.stringMatching(/^S[0-9A-F]{10}$/) });
    expect(ts.find((t) => t.payee.startsWith(`E-${R}-2`))).toMatchObject({ status: 'FAILED', failureReason: 'The receiver is not a registered M-PESA customer. (code 2040)' });
    const attention = await transfers({ status: 'ATTENTION' });
    expect(attention.map((t) => t.payee)).toEqual([`E-${R}-3 ••••9999`]);
    expect(attention[0].lastError).toMatch(/timed out/);

    // A person checks the M-PESA portal and records the receipt.
    const t3 = attention[0];
    await http.post(`/api/v1/banking/transfers/${t3.id}/resolve`).set(auth(u().treasury)).send({ status: 'PAID' }).expect(422);
    await http.post(`/api/v1/banking/transfers/${t3.id}/resolve`).set(auth(u().apOfficer)).send({ status: 'PAID', receipt: 'SL99XYZ001' }).expect(403);
    await http.post(`/api/v1/banking/transfers/${t3.id}/resolve`).set(auth(u().treasury)).send({ status: 'PAID', receipt: 'SL99XYZ001', valueDate: '2026-11-27' }).expect(200);
    await http.post(`/api/v1/banking/transfers/${t3.id}/resolve`).set(auth(u().treasury)).send({ status: 'FAILED', reason: 'x' }).expect(409);
    // A result arriving afterwards that disagrees is noted, not applied.
    await http.post(path).send(daraja.resultFor(reqs[2], false)).expect(200);
    expect((await ctx.prisma.bankTransfer.findUniqueOrThrow({ where: { id: t3.id } })).lastError).toMatch(/later M-PESA result says FAILED/);

    const items = await ctx.prisma.payRunItem.findMany({ where: { runId }, include: { line: true, run: true } });
    const by = (n: number) => items.find((i) => i.line.employeeRef === `E-${R}-${n}`)!;
    expect([1, 2, 3, 4].map((n) => by(n).status)).toEqual(['PAID', 'FAILED', 'PAID', 'PAID']);
    // The rounded-down payout settles the whole net pay.
    expect(by(4).line.status).toBe('PAID');
    expect(by(1).reference).toBe(t1.receipt);
    expect(by(3).reference).toBe('SL99XYZ001');
    expect(items[0].run.status).toBe('COMPLETED');
    // Paid net pay was posted once per result: 2 x 25,220 + 35,832 from the bank, 0.50 to payroll rounding.
    const files = await ctx.prisma.payRunResultFile.findMany({ where: { runId } });
    expect(files.reduce((a, f) => a + f.paid, 0)).toBe(3);
    expect(files.reduce((a, f) => a + f.failed, 0)).toBe(1);
    const credited = await ctx.prisma.journalLine.aggregate({ where: { journalId: { in: files.map((f) => f.journalId!).filter(Boolean) }, accountId: ctx.ref.accounts['1050'] }, _sum: { credit: true } });
    expect(d(credited._sum.credit!.toString()).toFixed(2)).toBe('86272.00');
    const rounding = await ctx.prisma.journalLine.aggregate({ where: { journalId: { in: files.map((f) => f.journalId!).filter(Boolean) }, account: { code: '4980', companyId: cid() } }, _sum: { credit: true } });
    expect(d(rounding._sum.credit!.toString()).toFixed(2)).toBe('0.50');
  });

  it('M-PESA (Daraja): when M-PESA cannot be reached the payment is left open for a person, never failed or resent', async () => {
    const R = randomUUID().slice(0, 4);
    const runId = await releasedMpesaRun([{ ref: `E-${R}-9`, basic: '30000.00', method: 'MPESA', account: '0712555666' }], '2026-10');
    const real = process.env.DARAJA_BASE_URL;
    process.env.DARAJA_BASE_URL = 'http://127.0.0.1:9';
    try {
      const sent = await http.post('/api/v1/banking/send').set(auth(u().treasury)).send({ runType: 'PAYROLL', runId }).expect(200);
      expect(sent.body).toMatchObject({ sent: 1, accepted: 0, rejected: 0, unknown: 1, applied: 0 });
    } finally {
      process.env.DARAJA_BASE_URL = real;
    }
    const [t] = await transfers({ runId });
    expect(t).toMatchObject({ status: 'SUBMITTED', lastError: expect.stringMatching(/^No clear answer from M-PESA/) });
    expect((await http.post('/api/v1/banking/send').set(auth(u().treasury)).send({ runType: 'PAYROLL', runId }).expect(200)).body.sent).toBe(0);
    expect((await ctx.prisma.payRunItem.findFirstOrThrow({ where: { runId } })).status).toBe('PENDING');
    await http.post(`/api/v1/banking/transfers/${t.id}/resolve`).set(auth(u().treasury)).send({ status: 'FAILED', reason: 'Not on the M-PESA portal' }).expect(200);
    expect((await ctx.prisma.payRunItem.findFirstOrThrow({ where: { runId } })).status).toBe('FAILED');
  });

  it('M-PESA (Daraja): keeps paybill confirmations once and matches them to the receipts in FinTrack', async () => {
    const reg = daraja.registrations.at(-1)!;
    const confirm = callbackPath(reg.ConfirmationURL);
    const tx = (id: string, amount: string, extra: Record<string, unknown> = {}) => ({ TransactionType: 'Pay Bill', TransID: id, TransTime: '20261201101500', TransAmount: amount, BusinessShortCode: '600984', BillRefNumber: 'NBO-123', MSISDN: '254712345678', FirstName: 'Jane', LastName: 'Wanjiru', ...extra });
    const A = `SL${K}A01`.slice(0, 10);
    const B = `SL${K}B02`.slice(0, 10);
    const C = `SL${K}C03`.slice(0, 10);
    expect((await http.post(callbackPath(reg.ValidationURL)).send(tx(A, '1500.00')).expect(200)).body).toEqual({ ResultCode: '0', ResultDesc: 'Accepted' });
    await http.post(confirm).send(tx(A, '1500.00')).expect(200);
    await http.post(confirm).send(tx(A, '1500.00')).expect(200); // Daraja retries; kept once
    await http.post(confirm).send(tx(B, '2000.00')).expect(200);
    await http.post(confirm).send(tx(C, '700.00')).expect(200);
    await http.post(confirm).send(tx(`SL${K}D04`.slice(0, 10), '10', { BusinessShortCode: '999999' })).expect(422);
    await http.post(confirm).send({ TransID: 'bad' }).expect(422);

    // CliniTrack receipted A in full and C for a different amount, each with its own receipt number and the M-PESA code as
    // the payment reference; B has no receipt.
    for (const [no, amount] of [[A, '1500.00'], [C, '600.00']]) {
      await deliver(envelope('CLINITRACK', 'clinitrack.payment.received', 'receipt', no, { receipt_number: `RC-${no}`, payment_reference: no.toLowerCase(), patient_ref: `P-${no}`, method: 'MPESA', amount, currency: 'KES', received_date: '2026-12-01' }), 'clini-test-secret');
    }
    const r = await http.get('/api/v1/banking/collections').query({ companyId: cid(), from: '2026-12-01', to: '2026-12-01' }).set(auth(u().treasury)).expect(200);
    expect(r.body.summary).toEqual({ payments: 3, total: '4200.00', matched: 1, unmatched: 2, unmatchedValue: '2700.00' });
    const state = new Map(r.body.items.map((i: { transId: string; state: string }) => [i.transId, i.state]));
    expect([state.get(A), state.get(B), state.get(C)]).toEqual(['MATCHED', 'NO_RECEIPT', 'AMOUNT_DIFFERS']);
    const a = r.body.items.find((i: { transId: string }) => i.transId === A);
    expect(a).toMatchObject({ msisdn: '2547••••5678', payerName: 'Jane Wanjiru', billRef: 'NBO-123', receipt: { amount: '1500.00', facility: ctx.ref.facilities.nbo.code } });
    const only = await http.get('/api/v1/banking/collections').query({ companyId: cid(), from: '2026-12-01', to: '2026-12-01', unmatched: 'true' }).set(auth(u().treasury)).expect(200);
    expect(only.body.items.map((i: { transId: string }) => i.transId).sort()).toEqual([B, C].sort());
  });

  it('M-PESA go-live: checks a connection before production, refuses to move it until ready, and tests the sign-in', async () => {
    type Check = { key: string; ok: boolean; level: string; detail?: string };
    const check = (body: { checks: Check[] }, key: string) => body.checks.find((c) => c.key === key)!;
    // In the sandbox the test credential is only a warning.
    const sandbox = await http.get(`/api/v1/banking/connections/${conn.mpesa}/readiness`).set(auth(u().treasury)).expect(200);
    expect(sandbox.body).toMatchObject({ environment: 'SANDBOX', ready: true, live: false });
    expect(check(sandbox.body, 'securityCredential')).toMatchObject({ ok: false, level: 'WARNING' });
    expect(check(sandbox.body, 'callbackUrl')).toMatchObject({ ok: true });
    expect(JSON.stringify(sandbox.body)).not.toContain(SECRETS.securityCredential);

    // The Equity stub never goes to production.
    const eq = await http.patch(`/api/v1/banking/connections/${conn.equity}`).set(auth(u().controller)).send({ environment: 'PRODUCTION' }).expect(422);
    expect(eq.body.message).toMatch(/^Not ready for production: Real Equity Bank link/);

    // M-PESA is refused while the credential is a plain password and the server points at the test double.
    const refused = await http.patch(`/api/v1/banking/connections/${conn.mpesa}`).set(auth(u().controller)).send({ environment: 'PRODUCTION' }).expect(422);
    expect(refused.body.message).toMatch(/Security credential is the encrypted initiator password/);
    expect(refused.body.message).toMatch(/DARAJA_BASE_URL sends M-PESA calls to http:\/\/127\.0\.0\.1/);
    expect((await ctx.prisma.bankConnection.findUniqueOrThrow({ where: { id: conn.mpesa } })).environment).toBe('SANDBOX');

    const encrypted = Buffer.alloc(256, 9).toString('base64');
    const double = process.env.DARAJA_BASE_URL;
    delete process.env.DARAJA_BASE_URL;
    try {
      await http.patch(`/api/v1/banking/connections/${conn.mpesa}`).set(auth(u().controller)).send({ environment: 'PRODUCTION', secrets: { securityCredential: encrypted } }).expect(200);
      // A private address is not good enough for production.
      process.env.PUBLIC_API_URL = 'http://10.0.0.5:4000/api/v1';
      const prod = await http.get(`/api/v1/banking/connections/${conn.mpesa}/readiness`).set(auth(u().treasury)).expect(200);
      expect(prod.body).toMatchObject({ environment: 'PRODUCTION', ready: false });
      expect(check(prod.body, 'callbackUrl').detail).toMatch(/only to HTTPS.*10\.0\.0\.5 cannot be reached/);
    } finally {
      process.env.DARAJA_BASE_URL = double;
      process.env.PUBLIC_API_URL = 'https://fintrack.test/api/v1';
    }

    // A live connection whose server settings drifted sends nothing.
    const R = randomUUID().slice(0, 4);
    const runId = await releasedMpesaRun([{ ref: `E-${R}-1`, basic: '30000.00', method: 'MPESA', account: '0712000222' }], '2026-09');
    const before = daraja.b2c.length;
    const blocked = await http.post('/api/v1/banking/send').set(auth(u().treasury)).send({ runType: 'PAYROLL', runId }).expect(409);
    expect(blocked.body.message).toMatch(/is not ready for production: DARAJA_BASE_URL/);
    expect(daraja.b2c.length).toBe(before);
    expect(await ctx.prisma.bankTransfer.count({ where: { runId } })).toBe(0);

    // Back to the sandbox (the paybill URLs must be registered again): the live test signs in to Daraja and calls
    // FinTrack's public address.
    await http.patch(`/api/v1/banking/connections/${conn.mpesa}`).set(auth(u().controller)).send({ environment: 'SANDBOX', secrets: { securityCredential: SECRETS.securityCredential } }).expect(200);
    await http.post(`/api/v1/banking/connections/${conn.mpesa}/readiness-test`).set(auth(u().apOfficer)).expect(403);
    const live = await http.post(`/api/v1/banking/connections/${conn.mpesa}/readiness-test`).set(auth(u().treasury)).expect(200);
    expect(live.body.live).toBe(true);
    expect(check(live.body, 'signIn')).toMatchObject({ ok: true });
    expect(check(live.body, 'reachable')).toMatchObject({ ok: false, detail: expect.stringMatching(/^https:\/\/fintrack\.test\/health\/live did not answer/) });
    await http.patch(`/api/v1/banking/connections/${conn.mpesa}`).set(auth(u().controller)).send({ secrets: { consumerSecret: 'wrong' } }).expect(200);
    const badKey = await http.post(`/api/v1/banking/connections/${conn.mpesa}/readiness-test`).set(auth(u().treasury)).expect(200);
    expect(check(badKey.body, 'signIn')).toMatchObject({ ok: false, detail: expect.stringMatching(/did not accept the consumer key and secret: Invalid Authentication passed/) });
    await http.patch(`/api/v1/banking/connections/${conn.mpesa}`).set(auth(u().controller)).send({ secrets: { consumerSecret: SECRETS.consumerSecret } }).expect(200);
    const tested = await ctx.prisma.auditLog.findMany({ where: { entityId: conn.mpesa, action: 'BANK_CONNECTION_TESTED' }, orderBy: { seq: 'asc' } });
    expect(tested.map((a) => (a.data as { failed: string[] }).failed)).toEqual([['securityCredential', 'c2bRegistered', 'reachable'], ['securityCredential', 'c2bRegistered', 'signIn', 'reachable']]);
  });
});
