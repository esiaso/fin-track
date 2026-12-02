import request from 'supertest';
import { randomUUID } from 'crypto';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { AddressInfo } from 'net';
import { fopPeriodFromKey } from '@fintrack/shared';
import { createTestApp, TestCtx } from './helpers';
import { JournalsService } from '../src/ledger/journals.service';
import { FopMetricsService } from '../src/fop/fop-metrics.service';
import { PacksService } from '../src/reports/packs.service';
import { ComplianceService } from '../src/governance/compliance.service';
import { S3Store, StorageService } from '../src/governance/storage.service';
import { MailerService, MemoryTransport } from '../src/credit/mailer.service';

/**
 * Reconciliation and reporting governance (Increment 24): supporting documents on manual journals above a threshold
 * (C5) in a hashed document store, the balance sheet reconciliation register and the 13th close item (C4), the
 * compliance calendar with instalment tax, evidence and licence renewals (KPI 5.3), and the cash flow statement.
 */
describe('Reconciliation and reporting governance', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const acc = (code: string) => ctx.ref.accounts[code];
  const G = '/api/v1/governance';
  const pdf = (text: string) => Buffer.from(`%PDF-1.4\n% ${text}\n%%EOF\n`).toString('base64');
  const attach = (user: { id: string; roles: unknown[] }, entityType: string, entityId: string, fileName = 'support.pdf', text = 'support') =>
    http.post(`${G}/documents`).set(auth(user)).send({ entityType, entityId, fileName, content: pdf(text) });
  const sys = (date: string, lines: [string, string, string][], description = 'Test posting') =>
    ctx.prisma.tx((tx) =>
      ctx.app.get(JournalsService).postSystemJournal(tx, u().controller.id, {
        companyId: cid(), facilityId: ctx.ref.facilities.nbo.id, journalDate: date, description, idempotencyKey: `g-${randomUUID()}`, source: 'FINTRACK',
        lines: lines.map(([code, debit, credit]) => ({ accountId: acc(code), currency: 'KES', debit, credit, facilityId: ctx.ref.facilities.nbo.id })),
      }),
    );
  const manual = (amount: string, date = '2026-05-12') =>
    http.post('/api/v1/journals').set(auth(u().maker)).set('Idempotency-Key', randomUUID()).send({
      companyId: cid(), journalDate: date, description: `Utilities accrual ${amount}`,
      lines: [{ accountId: acc('6100'), currency: 'KES', debit: amount, credit: '0' }, { accountId: acc('2300'), currency: 'KES', debit: '0', credit: amount }],
    }).expect(201).then((r) => r.body.journal.id as string);
  const period = (code: string) => ctx.ref.periods[code];

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    // March: a loan of 50,000 into the bank, 12,000 prepaid, and 500 posted straight to trade creditors (outside the sub-ledger).
    await sys('2026-03-02', [['1000', '50000', '0'], ['3000', '0', '50000']], 'Capital introduced');
    await sys('2026-03-05', [['6000', '500', '0'], ['2000', '0', '500']], 'Direct creditor adjustment');
    await sys('2026-03-15', [['1500', '12000', '0'], ['1000', '0', '12000']], 'Annual insurance prepaid');
  });
  afterAll(async () => ctx.app.close());

  it('C5: a manual journal above the threshold needs a supporting document; files are hashed and kept', async () => {
    const big = await manual('150000.00');
    const small = await manual('50000.00');
    expect((await http.post(`/api/v1/journals/${small}/validate`).set(auth(u().maker)).expect(200)).body.status).toBe('VALIDATED');
    const refused = await http.post(`/api/v1/journals/${big}/validate`).set(auth(u().maker)).expect(422);
    expect(refused.body).toMatchObject({ code: 'SUPPORT_REQUIRED', details: { total: '150000.00', threshold: '100000.00' } });

    expect((await attach(u().maker, 'JOURNAL', big, 'invoice.exe').expect(422)).body.code).toBe('INVALID_FILE');
    await attach(u().apOfficer, 'JOURNAL', big).expect(403); // no ledger access
    const doc = (await attach(u().maker, 'JOURNAL', big, 'KPLC bill Nov.pdf', 'kplc').expect(201)).body;
    expect(doc).toMatchObject({ fileName: 'KPLC bill Nov.pdf', contentType: 'application/pdf' });
    expect(doc.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.retainUntil.slice(0, 4)).toBe(String(new Date().getUTCFullYear() + 7));
    await http.post(`/api/v1/journals/${big}/validate`).set(auth(u().maker)).expect(200);
    await http.post(`/api/v1/journals/${big}/approve`).set(auth(u().checker)).expect(200);

    const list = (await http.get(`${G}/documents?entityType=JOURNAL&entityId=${big}`).set(auth(u().auditor)).expect(200)).body;
    expect(list.files).toHaveLength(1);
    expect(list.files[0]).toMatchObject({ uploadedBy: 'Amina Accountant', canRemove: false });
    const dl = await http.get(`${G}/documents/${doc.id}/content`).set(auth(u().auditor)).buffer(true).expect(200);
    expect(dl.headers['content-type']).toBe('application/pdf');
    expect(Buffer.from(dl.body).toString('base64')).toBe(pdf('kplc'));
    // Once approved, the support the checker saw stays: no removal.
    await http.post(`${G}/documents/${doc.id}/remove`).set(auth(u().maker)).send({ reason: 'Wrong bill' }).expect(403);

    // A file changed in the store fails its hash check on download, and the attempt is audited.
    const row = await ctx.prisma.docFile.findUniqueOrThrow({ where: { id: doc.id } });
    writeFileSync(join(process.env.STORAGE_LOCAL_DIR!, row.storageKey), 'tampered');
    expect((await http.get(`${G}/documents/${doc.id}/content`).set(auth(u().auditor)).expect(409)).body.code).toBe('DOCUMENT_TAMPERED');
    expect(await ctx.prisma.auditLog.count({ where: { entityId: big, action: 'DOCUMENT_INTEGRITY_FAILED' } })).toBe(1);
    // Rows are evidence: never deleted, file details never changed.
    await expect(ctx.prisma.docFile.delete({ where: { id: doc.id } })).rejects.toThrow(/FT_DOCUMENT_IMMUTABLE/);
    await expect(ctx.prisma.docFile.update({ where: { id: doc.id }, data: { sha256: 'x' } })).rejects.toThrow(/FT_DOCUMENT_IMMUTABLE/);

    // A draft's own file can be removed (hidden, with a reason) by the person who attached it.
    const draft = await manual('120000.00');
    const d2 = (await attach(u().maker, 'JOURNAL', draft).expect(201)).body;
    await http.post(`${G}/documents/${d2.id}/remove`).set(auth(u().checker)).send({ reason: 'Not mine to remove' }).expect(403);
    await http.post(`${G}/documents/${d2.id}/remove`).set(auth(u().maker)).send({ reason: 'Attached the wrong file' }).expect(200);
    expect((await http.post(`/api/v1/journals/${draft}/validate`).set(auth(u().maker)).expect(422)).body.code).toBe('SUPPORT_REQUIRED');

    // The threshold is a rule: accountants propose, the finance controller (period:manage) approves.
    const r = (await http.post('/api/v1/treasury/rules').set(auth(u().maker)).send({ companyId: cid(), key: 'JOURNAL_ATTACHMENT_ABOVE', value: '200000', effectiveFrom: new Date().toISOString().slice(0, 10), reason: 'Raise the support threshold' }).expect(201)).body;
    await http.post(`/api/v1/treasury/rules/${r.id}/approve`).set(auth(u().checker)).send({}).expect(403);
    await http.post(`/api/v1/treasury/rules/${r.id}/approve`).set(auth(u().controller)).send({}).expect(200);
    await http.post(`/api/v1/journals/${draft}/validate`).set(auth(u().maker)).expect(200);
  });

  it('stores documents in any S3-compatible store (MinIO in production)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const S3rver = require('s3rver');
    const dir = join(process.env.STORAGE_LOCAL_DIR!, `s3-${randomUUID()}`);
    const server = new S3rver({ port: 0, address: '127.0.0.1', silent: true, directory: dir });
    const addr = (await server.run()) as AddressInfo;
    const storage = ctx.app.get(StorageService);
    try {
      const s3 = new S3Store('fintrack-documents', { endpoint: `http://127.0.0.1:${addr.port}`, region: 'us-east-1', accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER', forcePathStyle: true }, true);
      await s3.ready(); // creates the bucket
      storage.use(s3);
      const j = await manual('180000.00', '2026-05-20');
      const doc = (await attach(u().maker, 'JOURNAL', j, 'board minute.pdf', 's3 copy').expect(201)).body;
      expect((await ctx.prisma.docFile.findUniqueOrThrow({ where: { id: doc.id } })).storageDriver).toBe('s3');
      const dl = await http.get(`${G}/documents/${doc.id}/content`).set(auth(u().checker)).buffer(true).expect(200);
      expect(Buffer.from(dl.body).toString('base64')).toBe(pdf('s3 copy'));
    } finally {
      storage.use(StorageService.fromEnv());
      await server.close();
    }
  });

  it('C4: the reconciliation register, preparer and reviewer sign-off, and the 13th close item', async () => {
    const mar = period('2026-03');
    const rows = async () => (await http.get(`${G}/recon/periods/${mar}`).set(auth(u().auditor)).expect(200)).body;
    const item = async () => (await http.get(`/api/v1/close/periods/${mar}/checklist`).set(auth(u().auditor)).expect(200)).body.items.find((i: { code: string }) => i.code === 'BS_RECONCILIATIONS');
    const first = await rows();
    expect(first.rows.map((r: { code: string; state: string; ledgerBalance: string }) => [r.code, r.state, r.ledgerBalance])).toEqual([
      ['1000', 'NOT_IN_REGISTER', '38000.0000'], ['1500', 'NOT_IN_REGISTER', '12000.0000'], ['2000', 'NOT_IN_REGISTER', '-500.0000'], ['3000', 'NOT_IN_REGISTER', '-50000.0000'],
    ]);
    expect(await item()).toMatchObject({ status: 'EXCEPTION', count: 4 });

    const entry = (accountId: string, frequency = 'MONTHLY', preparerId = u().maker.id, reviewerId = u().checker.id) => ({ companyId: cid(), accountId, frequency, preparerId, reviewerId });
    await http.post(`${G}/recon/register`).set(auth(u().maker)).send(entry(acc('1500'))).expect(403); // needs period:manage
    expect((await http.post(`${G}/recon/register`).set(auth(u().controller)).send(entry(acc('1500'), 'MONTHLY', u().maker.id, u().maker.id)).expect(422)).body.code).toBe('SOD_VIOLATION');
    await http.post(`${G}/recon/register`).set(auth(u().controller)).send(entry(acc('6000'))).expect(422); // not a balance sheet account
    await http.post(`${G}/recon/register`).set(auth(u().controller)).send(entry(acc('1500'), 'MONTHLY', u().maker.id, u().dpo.id)).expect(422); // no ledger access
    const reg: Record<string, string> = {};
    for (const [code, freq] of [['1000', 'MONTHLY'], ['1500', 'MONTHLY'], ['2000', 'MONTHLY'], ['3000', 'ANNUAL']]) reg[code] = (await http.post(`${G}/recon/register`).set(auth(u().controller)).send(entry(acc(code), freq)).expect(201)).body.id;
    expect((await rows()).rows.map((r: { code: string; state: string }) => [r.code, r.state])).toEqual([['1000', 'NOT_STARTED'], ['1500', 'NOT_STARTED'], ['2000', 'NOT_STARTED'], ['3000', 'NOT_DUE']]);

    // Prepaid insurance: the schedule shows 11,500; an invoice of 500 explains the rest.
    await http.post(`${G}/recon/periods/${mar}/start/${reg['1500']}`).set(auth(u().checker)).expect(403);
    const rec = (await http.post(`${G}/recon/periods/${mar}/start/${reg['1500']}`).set(auth(u().maker)).expect(201)).body;
    await http.post(`${G}/recon/periods/${mar}/start/${reg['1500']}`).set(auth(u().maker)).expect(409);
    await http.patch(`${G}/recon/${rec.id}/support`).set(auth(u().maker)).send({ supportingBalance: '11500', supportingSource: 'Prepayment schedule at 31 March' }).expect(200);
    expect((await http.post(`${G}/recon/${rec.id}/prepare`).set(auth(u().maker)).expect(422)).body).toMatchObject({ code: 'UNEXPLAINED_DIFFERENCE', details: { unexplained: '500.0000' } });
    await http.post(`${G}/recon/${rec.id}/items`).set(auth(u().maker)).send({ description: 'Insurance invoice not yet on the schedule', amount: '500', reference: 'INV-88' }).expect(201);
    await attach(u().maker, 'RECONCILIATION', rec.id, 'prepayment schedule.xlsx').expect(201);
    expect((await http.post(`${G}/recon/${rec.id}/prepare`).set(auth(u().maker)).expect(200)).body.status).toBe('PREPARED');
    await http.post(`${G}/recon/${rec.id}/items`).set(auth(u().maker)).send({ description: 'late', amount: '1' }).expect(409);
    await http.post(`${G}/recon/${rec.id}/review`).set(auth(u().maker)).send({}).expect(403);
    const sent = (await http.post(`${G}/recon/${rec.id}/return`).set(auth(u().checker)).send({ note: 'Attach the invoice too' }).expect(200)).body;
    expect(sent).toMatchObject({ status: 'DRAFT', returnNote: 'Attach the invoice too' });
    await attach(u().maker, 'RECONCILIATION', rec.id, 'INV-88.pdf').expect(201);
    await http.post(`${G}/recon/${rec.id}/prepare`).set(auth(u().maker)).expect(200);
    expect((await http.post(`${G}/recon/${rec.id}/review`).set(auth(u().checker)).send({ note: 'Agreed to schedule and invoice' }).expect(200)).body.status).toBe('REVIEWED');
    await expect(ctx.prisma.glReconciliation.update({ where: { id: rec.id }, data: { supportingBalance: '1' } })).rejects.toThrow(/FT_RECONCILIATION_FROZEN/);

    // Bank: support from the statement, no differences.
    const bank = (await http.post(`${G}/recon/periods/${mar}/start/${reg['1000']}`).set(auth(u().maker)).expect(201)).body;
    await http.patch(`${G}/recon/${bank.id}/support`).set(auth(u().maker)).send({ supportingBalance: '38000', supportingSource: 'Bank statement 31 March' }).expect(200);
    await http.post(`${G}/recon/${bank.id}/prepare`).set(auth(u().maker)).expect(200);
    await http.post(`${G}/recon/${bank.id}/review`).set(auth(u().checker)).send({}).expect(200);

    // Trade creditors is a control account: the payables sub-ledger check fills in the support (nothing open = 0).
    const ap = (await http.post(`${G}/recon/periods/${mar}/start/${reg['2000']}`).set(auth(u().maker)).expect(201)).body;
    const apView = (await http.get(`${G}/recon/${ap.id}`).set(auth(u().auditor)).expect(200)).body;
    expect(apView).toMatchObject({ supportingBalance: '0.0000', ledgerBalance: '-500.0000', unexplained: '-500.0000' });
    expect(apView.supportingSource).toMatch(/Payables sub-ledger/);
    expect((await item()).summary).toMatch(/1 being prepared/);
    await http.post(`${G}/recon/${ap.id}/items`).set(auth(u().maker)).send({ description: 'Direct creditor adjustment posted outside the sub-ledger, to be reversed', amount: '-500' }).expect(201);
    await http.post(`${G}/recon/${ap.id}/prepare`).set(auth(u().maker)).expect(200);
    await http.post(`${G}/recon/${ap.id}/review`).set(auth(u().checker)).send({}).expect(200);

    expect(await item()).toMatchObject({ status: 'PASS', summary: '3 reconciliation(s) reviewed' });
    const kpi = await ctx.app.get(FopMetricsService).measure('GL_RECONCILIATIONS_REVIEWED', { companyId: cid(), facilityId: null, period: fopPeriodFromKey('MONTHLY', '2026-03'), today: '2026-12-02' });
    expect(kpi).toMatchObject({ status: 'COMPUTED', numerator: '3', denominator: '3', value: '100.00' });

    // A late posting moves the ledger: the review no longer counts until the reconciliation is reopened and redone.
    await sys('2026-03-20', [['1500', '3000', '0'], ['1000', '0', '3000']], 'Fire cover prepaid');
    expect((await rows()).rows.filter((r: { state: string }) => r.state === 'STALE').map((r: { code: string }) => r.code)).toEqual(['1000', '1500']);
    expect(await item()).toMatchObject({ status: 'EXCEPTION', count: 2 });
    expect((await ctx.app.get(FopMetricsService).measure('GL_RECONCILIATIONS_REVIEWED', { companyId: cid(), facilityId: null, period: fopPeriodFromKey('MONTHLY', '2026-03'), today: '2026-12-02' })).value).toBe('33.33');
    await http.post(`${G}/recon/${rec.id}/reopen`).set(auth(u().checker)).send({ note: 'Fire cover added' }).expect(403);
    expect((await http.post(`${G}/recon/${rec.id}/reopen`).set(auth(u().maker)).send({ note: 'Fire cover added on 20 March' }).expect(200)).body.status).toBe('DRAFT');
    expect((await http.get(`${G}/recon/${rec.id}`).set(auth(u().maker)).expect(200)).body).toMatchObject({ ledgerBalance: '15000.0000', unexplained: '3000.0000', can: { edit: true } });

    const audit = await ctx.prisma.auditLog.findMany({ where: { entityId: rec.id }, orderBy: { seq: 'asc' }, select: { action: true } });
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['RECONCILIATION_STARTED', 'RECONCILIATION_PREPARED', 'RECONCILIATION_RETURNED', 'RECONCILIATION_REVIEWED', 'RECONCILIATION_REOPENED']));
  });

  it('cash flow statement ties to the movement in cash; account classes can be changed', async () => {
    const cf = (await http.get(`/api/v1/reports/cash-flow?companyId=${cid()}&periodId=${period('2026-03')}`).set(auth(u().auditor)).expect(200)).body;
    // Surplus −500 (supplies); prepayments up 15,000 and creditors up 500 (working capital); 50,000 capital (financing).
    expect(cf.current.surplus).toBe('-500.0000');
    expect(cf.current.operating.workingCapital.map((l: { code: string; amount: string }) => [l.code, l.amount])).toEqual([['1500', '-15000.0000'], ['2000', '500.0000']]);
    expect(cf.current.operating.total).toBe('-15000.0000');
    expect(cf.current.financing).toMatchObject({ total: '50000.0000', lines: [{ code: '3000', amount: '50000.0000' }] });
    expect([cf.current.netChange, cf.current.openingCash, cf.current.closingCash, cf.current.difference, cf.ties]).toEqual(['35000.0000', '0.0000', '35000.0000', '0.0000', true]);
    expect(cf).toMatchObject({ from: '2026-03-01', to: '2026-03-31', compareFrom: '2026-02-01', compareTo: '2026-02-28' });
    expect(cf.comparative.netChange).toBe('0.0000');

    await http.post(`/api/v1/accounts/${acc('1500')}/cash-flow-class`).set(auth(u().maker)).send({ cashFlowClass: 'INVESTING' }).expect(403);
    await http.post(`/api/v1/accounts/${acc('6000')}/cash-flow-class`).set(auth(u().controller)).send({ cashFlowClass: 'INVESTING' }).expect(422);
    await http.post(`/api/v1/accounts/${acc('1500')}/cash-flow-class`).set(auth(u().controller)).send({ cashFlowClass: 'INVESTING' }).expect(200);
    const classes = (await http.get(`/api/v1/reports/cash-flow-classes?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body;
    expect(classes.find((c: { code: string }) => c.code === '1500')).toMatchObject({ set: 'INVESTING', derived: 'OPERATING', cls: 'INVESTING' });
    expect(classes.find((c: { code: string }) => c.code === '1610')).toMatchObject({ set: null, cls: 'NON_CASH' });
    expect(classes.find((c: { code: string }) => c.code === '1050')).toMatchObject({ cls: 'CASH' });
    const cf2 = (await http.get(`/api/v1/reports/cash-flow?companyId=${cid()}&from=2026-03-01&to=2026-03-31`).set(auth(u().auditor)).expect(200)).body;
    expect([cf2.current.operating.total, cf2.current.investing.total, cf2.current.netChange]).toEqual(['0.0000', '-15000.0000', '35000.0000']);
    await http.post(`/api/v1/accounts/${acc('1500')}/cash-flow-class`).set(auth(u().controller)).send({ cashFlowClass: null }).expect(200);

    const x = await http.get(`/api/v1/reports/export?companyId=${cid()}&section=CASH_FLOW&format=PDF&from=2026-03-01&to=2026-03-31`).set(auth(u().controller)).buffer(true).expect(200);
    expect(x.headers['content-type']).toBe('application/pdf');
    await http.get(`/api/v1/reports/cash-flow?companyId=${cid()}&periodId=${period('2026-03')}`).set(auth(u().dpo)).expect(403);
  });

  it('compliance calendar: standard returns, instalment tax at 25%, evidence of submission and KPI 5.3', async () => {
    await http.post(`${G}/compliance/obligations/standard`).set(auth(u().maker)).send({ companyId: cid() }).expect(403); // needs compliance:admin
    const std = (await http.post(`${G}/compliance/obligations/standard`).set(auth(u().controller)).send({ companyId: cid(), firstDueFrom: '2026-11-01' }).expect(201)).body;
    expect(std.added).toEqual(['PAYE', 'SHIF', 'NSSF', 'AHL', 'WHT', 'VAT', 'INSTALMENT-TAX', 'CIT-RETURN', 'MGMT-ACCOUNTS']);
    const obl = (await http.get(`${G}/compliance/obligations?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body;
    expect(obl.standard).toEqual([]);
    const it = obl.obligations.find((o: { code: string }) => o.code === 'INSTALMENT-TAX');
    await http.patch(`${G}/compliance/obligations/${it.id}`).set(auth(u().controller)).send({ annualAmount: '4800000' }).expect(200);

    const cal = async (from: string, to: string) => (await http.get(`${G}/compliance/calendar?companyId=${cid()}&from=${from}&to=${to}`).set(auth(u().auditor)).expect(200)).body;
    const nov = await cal('2026-11-01', '2026-11-30');
    expect(nov.items.map((i: { code: string; periodLabel: string; dueDate: string }) => `${i.dueDate} ${i.code} ${i.periodLabel}`)).toEqual([
      '2026-11-09 AHL 2026-10', '2026-11-09 NSSF 2026-10', '2026-11-09 PAYE 2026-10', '2026-11-09 SHIF 2026-10', '2026-11-10 MGMT-ACCOUNTS 2026-10', '2026-11-20 VAT 2026-10', '2026-11-20 WHT 2026-10',
    ]);
    const tax = (await cal('2027-01-01', '2027-12-31')).items.filter((i: { code: string }) => i.code === 'INSTALMENT-TAX');
    expect(tax.map((i: { dueDate: string; amount: string; instalment: number }) => [i.dueDate, i.instalment, i.amount])).toEqual([
      ['2027-04-20', 1, '1200000'], ['2027-06-20', 2, '1200000'], ['2027-09-20', 3, '1200000'], ['2027-12-20', 4, '1200000'],
    ]);
    expect((await cal('2027-06-01', '2027-06-30')).items.some((i: { code: string; periodLabel: string; dueDate: string }) => i.code === 'CIT-RETURN' && i.periodLabel === '2026' && i.dueDate === '2027-06-30')).toBe(true);

    const find = (code: string) => nov.items.find((i: { code: string }) => i.code === code).id as string;
    // Evidence first: an acknowledgement attached, then the date and reference.
    expect((await http.post(`${G}/compliance/items/${find('PAYE')}/submit`).set(auth(u().payrollAccountant)).send({ submittedOn: '2026-11-12', reference: 'KRA-ACK-1' }).expect(422)).body.code).toBe('EVIDENCE_REQUIRED');
    await attach(u().auditor, 'COMPLIANCE_ITEM', find('PAYE')).expect(403);
    await attach(u().payrollAccountant, 'COMPLIANCE_ITEM', find('PAYE'), 'PAYE ack Oct.pdf').expect(201);
    await http.post(`${G}/compliance/items/${find('PAYE')}/submit`).set(auth(u().payrollAccountant)).send({ submittedOn: '2099-01-01', reference: 'KRA-ACK-1' }).expect(422);
    await http.post(`${G}/compliance/items/${find('PAYE')}/submit`).set(auth(u().payrollAccountant)).send({ submittedOn: '2026-11-12', reference: 'KRA-ACK-1' }).expect(200);
    expect((await http.post(`${G}/compliance/items/${find('PAYE')}/submit`).set(auth(u().payrollAccountant)).send({ submittedOn: '2026-11-08', reference: 'KRA-ACK-1b' }).expect(409)).body.code).toBe('ALREADY_SUBMITTED');
    await expect(ctx.prisma.cmpDueItem.update({ where: { id: find('PAYE') }, data: { submittedOn: new Date('2026-11-08') } })).rejects.toThrow(/FT_SUBMISSION_RECORDED/);
    await attach(u().maker, 'COMPLIANCE_ITEM', find('WHT'), 'WHT return.pdf').expect(201);
    await http.post(`${G}/compliance/items/${find('WHT')}/submit`).set(auth(u().maker)).send({ submittedOn: '2026-11-18', reference: 'KRA-WHT-10' }).expect(200);
    await http.post(`${G}/compliance/items/${find('VAT')}/not-applicable`).set(auth(u().maker)).send({ reason: 'No taxable supplies in October' }).expect(403);
    await http.post(`${G}/compliance/items/${find('VAT')}/not-applicable`).set(auth(u().controller)).send({ reason: 'No taxable supplies in October' }).expect(200);

    // November (as of 2 December): six items due, VAT not applicable; WHT on time, PAYE late, four not submitted.
    const after = await cal('2026-11-01', '2026-11-30');
    expect(after.summary).toMatchObject({ due: 6, onTime: 1, pct: '16.67', overdue: 4 });
    expect(after.items.find((i: { code: string }) => i.code === 'PAYE')).toMatchObject({ state: 'SUBMITTED_LATE', reference: 'KRA-ACK-1', documents: 1 });
    const kpi = await ctx.app.get(FopMetricsService).measure('GL_REPORTS_ON_TIME', { companyId: cid(), facilityId: null, period: fopPeriodFromKey('MONTHLY', '2026-11'), today: '2026-12-02' });
    expect(kpi).toMatchObject({ status: 'COMPUTED', numerator: '1', denominator: '6', value: '16.67' });
  });

  it('licences: reminders before expiry are emailed once, and a renewal needs the new certificate', async () => {
    const mail = new MemoryTransport();
    ctx.app.get(MailerService).use(mail);
    const in30 = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    await http.post(`${G}/compliance/licences`).set(auth(u().auditor)).send({ companyId: cid(), name: 'Pharmacy licence', authority: 'PPB', expiryDate: in30 }).expect(403);
    const lic = (await http.post(`${G}/compliance/licences`).set(auth(u().maker)).send({ companyId: cid(), facilityId: ctx.ref.facilities.nbo.id, name: 'Hospital operating licence', authority: 'KMPDC', licenceNo: 'KMPDC-H-0042', expiryDate: in30, reminderDays: 60, ownerUserId: u().controller.id }).expect(201)).body;
    const view = (await http.get(`${G}/compliance/licences?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body.licences.find((l: { id: string }) => l.id === lic.id);
    expect(view).toMatchObject({ state: 'RENEWAL_DUE', daysLeft: 30 });

    const svc = ctx.app.get(ComplianceService);
    await svc.sweep();
    await svc.sweep();
    const sent = mail.sent.filter((m) => m.subject.includes('Hospital operating licence'));
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toMatch(/^controller/);
    expect(sent[0].subject).toMatch(/^Renewal due/);

    const next = new Date(Date.now() + 395 * 86_400_000).toISOString().slice(0, 10);
    expect((await http.post(`${G}/compliance/licences/${lic.id}/renew`).set(auth(u().maker)).send({ newExpiry: next, reference: 'KMPDC receipt 991' }).expect(422)).body.code).toBe('EVIDENCE_REQUIRED');
    await attach(u().maker, 'LICENCE', lic.id, 'licence 2027.pdf').expect(201);
    await http.post(`${G}/compliance/licences/${lic.id}/renew`).set(auth(u().maker)).send({ newExpiry: in30, reference: 'x' }).expect(422);
    await http.post(`${G}/compliance/licences/${lic.id}/renew`).set(auth(u().maker)).send({ newExpiry: next, reference: 'KMPDC receipt 991' }).expect(200);
    const renewed = (await http.get(`${G}/compliance/licences?companyId=${cid()}`).set(auth(u().auditor)).expect(200)).body.licences.find((l: { id: string }) => l.id === lic.id);
    expect(renewed).toMatchObject({ state: 'VALID', expiryDate: next, renewals: [{ previousExpiry: in30, newExpiry: next, reference: 'KMPDC receipt 991', renewedBy: 'Amina Accountant' }] });
  });

  it('pack sections: cash flow, reconciliations and the compliance calendar', async () => {
    const pack = await ctx.app.get(PacksService).buildPack(ctx.authUser(u().controller), {
      companyId: cid(), sections: ['CASH_FLOW', 'RECON_REGISTER', 'COMPLIANCE_CALENDAR'], asOf: '2026-03-31', from: '2026-03-01', to: '2026-03-31', name: 'Governance',
    });
    expect(pack.sections.map((s) => [s.code, s.unavailable ?? 'ok'])).toEqual([['CASH_FLOW', 'ok'], ['RECON_REGISTER', 'ok'], ['COMPLIANCE_CALENDAR', 'ok']]);
    expect(pack.sections[0].notes?.[0]).toMatch(/Ties to the movement in cash/);
    expect(pack.sections[1].subtitle).toMatch(/2026-03/);
  });
});
