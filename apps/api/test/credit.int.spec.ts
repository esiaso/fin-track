import request from 'supertest';
import { randomUUID } from 'crypto';
import { CreditStatusChangedEvent, CREDIT_STATUS_EVENT } from '@fintrack/shared';
import { createTestApp, invoiceEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';
import { MailerService, MemoryTransport } from '../src/credit/mailer.service';
import { PlansService } from '../src/credit/plans.service';
import { PacksService } from '../src/reports/packs.service';

/**
 * Credit control (Increment 22): credit limits approved by a second person, account status from exposure and ageing
 * published for CliniTrack, editable versioned letter wording, the dunning ladder (each step once per item), email
 * and print dispatch, payment plans, and the second approver for large write-offs (C6).
 */
describe('Credit control', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let mail: MemoryTransport;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const K = `C${randomUUID().slice(0, 4).toUpperCase()}`;
  let creditManager: { id: string; roles: { role: string; companyId: string; facilityId: null }[] };

  async function deliver(env: Record<string, unknown>) {
    const s = signedEvent(env);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    expect(await ctx.app.get(InboxService).process(r.body.id)).toBe('PROCESSED');
  }
  const outbox = () => ctx.prisma.outboxEvent.findMany({ where: { eventType: CREDIT_STATUS_EVENT, aggregateId: ctx.ref.payers.AAR }, orderBy: { createdAt: 'asc' } });

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    mail = new MemoryTransport();
    ctx.app.get(MailerService).use(mail);
    const user = await ctx.prisma.user.create({ data: { email: `credit.${randomUUID().slice(0, 8)}@demo.fintrack.local`, displayName: 'Rose Credit Control Manager' } });
    await ctx.prisma.roleAssignment.create({ data: { userId: user.id, role: 'CREDIT_CONTROL_MANAGER', companyId: cid(), facilityId: null } });
    creditManager = { id: user.id, roles: [{ role: 'CREDIT_CONTROL_MANAGER', companyId: cid(), facilityId: null }] };
    // AAR (30-day terms): 20,000 invoiced 2 Nov. KPC (60-day terms): 12,000 invoiced 1 Aug, due 30 Sep. MOH (90 days): 701,000 invoiced 155 days ago, so 65 days past due whenever this runs.
    await deliver(invoiceEvent(ctx.ref, { invoice: `${K}-AAR`, date: '2026-11-02', debtorType: 'PRIVATE_INSURER', amounts: ['12000.00', '8000.00'] }));
    await deliver(invoiceEvent(ctx.ref, { invoice: `${K}-KPC`, date: '2026-08-01', debtorType: 'CORPORATE', amounts: ['12000.00'] }));
    await deliver(invoiceEvent(ctx.ref, { invoice: `${K}-MOH`, date: new Date(Date.now() - 155 * 86400000).toISOString().slice(0, 10), debtorType: 'GOVERNMENT', amounts: ['700000.00', '1000.00'] }));
  });
  afterAll(async () => ctx.app.close());

  it('credit thresholds: defaults until changed by credit administrators only', async () => {
    const s = await http.get('/api/v1/credit/settings').query({ companyId: cid() }).set(auth(u().arOfficer)).expect(200);
    expect(s.body).toMatchObject({ watchUtilisationPct: '90', watchOverdueDays: 60, suspendOverdueDays: 90, writeOffSecondApprovalAbove: '500000', isDefault: true });
    const body = { companyId: cid(), watchUtilisationPct: '85', watchOverdueDays: 60, suspendOverdueDays: 120, writeOffSecondApprovalAbove: '500000' };
    await http.put('/api/v1/credit/settings').set(auth(u().debtManager)).send(body).expect(403);
    await http.put('/api/v1/credit/settings').set(auth(u().controller)).send({ ...body, suspendOverdueDays: 30 }).expect(422);
    const saved = await http.put('/api/v1/credit/settings').set(auth(creditManager)).send(body).expect(200);
    expect(saved.body).toMatchObject({ watchUtilisationPct: '85', suspendOverdueDays: 120 });
  });

  it('a credit limit applies only once another person approves it', async () => {
    const bad = await http.post('/api/v1/credit/reviews').set(auth(u().debtManager)).send({ payerId: ctx.ref.payers.AAR, creditLimit: '15000', reviewDate: '2020-01-01', assessment: 'Pays within 45 days on average' }).expect(422);
    expect(bad.body.message).toMatch(/future/);
    const r = await http.post('/api/v1/credit/reviews').set(auth(creditManager)).send({ payerId: ctx.ref.payers.AAR, creditLimit: '15000', reviewDate: '2027-06-30', assessment: 'Pays within 45 days on average; contract renewed to June 2027' }).expect(201);
    expect(r.body.status).toBe('DRAFT');
    const own = await http.post(`/api/v1/credit/reviews/${r.body.id}/approve`).set(auth(creditManager)).send({}).expect(403);
    expect(own.body.code).toBe('SOD_VIOLATION');
    await http.post(`/api/v1/credit/reviews/${r.body.id}/approve`).set(auth(u().debtManager)).send({}).expect(403); // no ar:approve
    await http.post(`/api/v1/credit/reviews/${r.body.id}/reject`).set(auth(u().checker)).send({}).expect(422);
    await http.post(`/api/v1/credit/reviews/${r.body.id}/approve`).set(auth(u().checker)).send({ note: 'Agreed' }).expect(200);
    const a = await http.get(`/api/v1/credit/accounts/${ctx.ref.payers.AAR}`).set(auth(u().arOfficer)).expect(200);
    expect(a.body.account).toMatchObject({ creditLimit: '15000.0000', reviewDate: '2027-06-30' });
  });

  it('a payer over its limit is suspended, and CliniTrack is told once', async () => {
    // Approving the limit evaluated the account: 20,000 open against 15,000.
    const a = await http.get(`/api/v1/credit/accounts/${ctx.ref.payers.AAR}`).set(auth(u().arOfficer)).expect(200);
    expect(a.body.account).toMatchObject({ status: 'SUSPENDED', exposure: '20000.0000', utilisationPct: '133.3' });
    let events = await outbox();
    expect(events).toHaveLength(1);
    const p = CreditStatusChangedEvent.parse(events[0].payload);
    expect(p).toMatchObject({ company_code: ctx.ref.company.code, payer_code: 'AAR', status: 'SUSPENDED', previous_status: 'ACTIVE', exposure: '20000.0000', credit_limit: '15000.0000', currency: 'KES' });

    await http.post('/api/v1/credit/evaluate').set(auth(u().arOfficer)).send({ companyId: cid() }).expect(200);
    events = await outbox();
    expect(events).toHaveLength(1); // no change, no new event

    const list = await http.get('/api/v1/credit/accounts').query({ companyId: cid() }).set(auth(u().arOfficer)).expect(200);
    expect(list.body[0].payer.code).toBe('AAR'); // suspended first
    expect(list.body.find((x: { payer: { code: string } }) => x.payer.code === 'MOH').status).toBe('WATCH'); // past due, no limit
  });

  it('letter wording is versioned and only credit administrators may change it', async () => {
    const t = await http.get('/api/v1/credit/templates').query({ companyId: cid() }).set(auth(u().arOfficer)).expect(200);
    expect(t.body.templates.map((x: { code: string }) => x.code)).toEqual(['DUNNING_1', 'DUNNING_2', 'LEGAL_REFERRAL', 'STATEMENT']);
    const d2 = t.body.templates.find((x: { code: string }) => x.code === 'DUNNING_2');
    const body = `${d2.current.body}\n\nAccount reference: {{payer.code}}`;
    await http.post(`/api/v1/credit/templates/${d2.id}/versions`).set(auth(u().debtManager)).send({ subject: d2.current.subject, body, reason: 'Add the account reference' }).expect(403);
    const unk = await http.post(`/api/v1/credit/templates/${d2.id}/versions`).set(auth(creditManager)).send({ subject: d2.current.subject, body: `${body} {{patient.name}}`, reason: 'Add the account reference' }).expect(422);
    expect(unk.body.code).toBe('UNKNOWN_PLACEHOLDER');
    const v = await http.post(`/api/v1/credit/templates/${d2.id}/versions`).set(auth(creditManager)).send({ subject: d2.current.subject, body, reason: 'Add the account reference' }).expect(201);
    expect(v.body.version).toBe(2);
    await expect(ctx.prisma.letterTemplateVersion.update({ where: { id: d2.current.id }, data: { body: 'tampered' } })).rejects.toThrow(/FT_LETTER_HISTORY_IMMUTABLE/);
    const after = await http.get('/api/v1/credit/templates').query({ companyId: cid() }).set(auth(u().arOfficer)).expect(200);
    expect(after.body.templates.find((x: { code: string }) => x.code === 'DUNNING_2').versions.map((x: { version: number; createdByName: string }) => [x.version, x.createdByName])).toEqual([[2, 'Rose Credit Control Manager'], [1, 'FinTrack (starting wording)']]);
  });

  it('the dunning ladder: a 61-day item gets the second reminder once, then the legal notice at 90', async () => {
    const kpc = await ctx.prisma.arItem.findFirstOrThrow({ where: { companyId: cid(), payerId: ctx.ref.payers.KPC } });
    expect(kpc.dueDate.toISOString().slice(0, 10)).toBe('2026-09-30');
    await http.patch(`/api/v1/credit/accounts/${ctx.ref.payers.KPC}/contact`).set(auth(u().arOfficer)).send({ contactName: 'Jane Wambui', contactEmail: 'AP@kpc.example.com' }).expect(200);

    const r1 = await http.post('/api/v1/credit/dunning/run').set(auth(u().arOfficer)).send({ companyId: cid(), asOf: '2026-11-30' }).expect(200);
    const k1 = r1.body.letters.filter((l: { payerCode: string }) => l.payerCode === 'KPC');
    expect(k1).toEqual([expect.objectContaining({ ruleCode: 'LETTER_2', items: 1, channel: 'EMAIL' })]);
    const r2 = await http.post('/api/v1/credit/dunning/run').set(auth(u().arOfficer)).send({ companyId: cid(), asOf: '2026-12-15' }).expect(200);
    expect(r2.body.letters.filter((l: { payerCode: string }) => l.payerCode === 'KPC')).toEqual([]); // once only

    const letter = await http.get(`/api/v1/credit/letters/${k1[0].id}`).set(auth(u().arOfficer)).expect(200);
    expect(letter.body).toMatchObject({ toEmail: 'ap@kpc.example.com', template: { code: 'DUNNING_2', version: 2 }, totalOverdue: '12000.0000' });
    expect(letter.body.body).toContain('Dear Jane Wambui');
    expect(letter.body.body).toContain(`${K}-KPC`);
    expect(letter.body.body).toContain('Account reference: KPC');
    expect(letter.body.items).toEqual([expect.objectContaining({ step: 3, daysPastDue: 61 })]);

    const r3 = await http.post('/api/v1/credit/dunning/run').set(auth(u().arOfficer)).send({ companyId: cid(), asOf: '2026-12-29' }).expect(200);
    expect(r3.body.letters.filter((l: { payerCode: string }) => l.payerCode === 'KPC')).toEqual([expect.objectContaining({ ruleCode: 'LEGAL' })]);
  });

  it('sends email letters through the mail service and prints the rest', async () => {
    mail.failNext = true;
    const s1 = await http.post('/api/v1/credit/letters/send').set(auth(u().arOfficer)).send({ companyId: cid() }).expect(200);
    expect(s1.body).toEqual({ sent: 1, failed: 1 });
    const s2 = await http.post('/api/v1/credit/letters/send').set(auth(u().arOfficer)).send({ companyId: cid() }).expect(200);
    expect(s2.body).toEqual({ sent: 1, failed: 0 }); // the failed one is retried
    expect(mail.sent.map((m) => m.to)).toEqual(['ap@kpc.example.com', 'ap@kpc.example.com']);
    const sent = await ctx.prisma.arLetter.findMany({ where: { companyId: cid(), payerId: ctx.ref.payers.KPC } });
    expect(sent.every((l) => l.status === 'SENT' && l.sentAt)).toBe(true);
    expect(await ctx.prisma.collectionActivity.count({ where: { companyId: cid(), payerId: ctx.ref.payers.KPC, type: 'LETTER' } })).toBe(2);

    // AAR and MOH have no email: printed in one PDF
    const pr = await http.post('/api/v1/credit/letters/print').set(auth(u().arOfficer)).send({ companyId: cid() }).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect(pr.headers['content-type']).toBe('application/pdf');
    expect((pr.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    expect(Number(pr.headers['x-letter-count'])).toBeGreaterThan(0);
    expect(await ctx.prisma.arLetter.count({ where: { companyId: cid(), channel: 'PRINT', status: 'QUEUED' } })).toBe(0);
    await http.post('/api/v1/credit/letters/print').set(auth(u().arOfficer)).send({ companyId: cid() }).expect(422); // nothing left
    await http.post('/api/v1/credit/letters/send').set(auth(u().auditor)).send({ companyId: cid() }).expect(403);
  });

  it('payment plans: approved by another person, pause dunning, and break when an instalment is missed', async () => {
    const over = await http.post('/api/v1/credit/plans').set(auth(u().debtManager)).send({ companyId: cid(), party: 'PAYER', payerId: ctx.ref.payers.AAR, instalments: [{ dueDate: '2027-01-15', amount: '15000' }, { dueDate: '2027-02-15', amount: '6000' }] }).expect(422);
    expect(over.body.code).toBe('OVER_BALANCE');
    const p = await http.post('/api/v1/credit/plans').set(auth(u().debtManager)).send({ companyId: cid(), party: 'PAYER', payerId: ctx.ref.payers.AAR, note: 'Two instalments agreed on a call', instalments: [{ dueDate: '2027-01-15', amount: '10000' }, { dueDate: '2027-02-15', amount: '10000' }] }).expect(201);
    expect(p.body).toMatchObject({ status: 'DRAFT', total: '20000', planNo: expect.stringMatching(/^PPL-/) });
    await http.post('/api/v1/credit/plans').set(auth(u().debtManager)).send({ companyId: cid(), party: 'PAYER', payerId: ctx.ref.payers.AAR, instalments: [{ dueDate: '2027-01-15', amount: '100' }] }).expect(409);
    await http.post(`/api/v1/credit/plans/${p.body.id}/approve`).set(auth(u().debtManager)).send({}).expect(403);
    await http.post(`/api/v1/credit/plans/${p.body.id}/approve`).set(auth(creditManager)).send({}).expect(200);

    // AAR's items reach 30 days past due on 1 Jan; the plan pauses its letters
    const run = await http.post('/api/v1/credit/dunning/run').set(auth(u().arOfficer)).send({ companyId: cid(), asOf: '2027-01-05' }).expect(200);
    expect(run.body.letters.filter((l: { payerCode: string }) => l.payerCode === 'AAR')).toEqual([]);
    expect(run.body.pausedPayers).toBe(1);

    await ctx.app.get(PlansService).evaluateCompany(cid(), '2027-01-16');
    expect((await ctx.prisma.paymentPlan.findUniqueOrThrow({ where: { id: p.body.id } })).status).toBe('BROKEN');
  });

  it('a large write-off needs two different approvers (C6); a small one posts on the first', async () => {
    const items = await ctx.prisma.arItem.findMany({ where: { companyId: cid(), payerId: ctx.ref.payers.MOH }, orderBy: { amount: 'desc' } });
    const big = await http.post('/api/v1/ar/write-offs').set(auth(u().debtManager)).send({ itemId: items[0].id, amount: '600000.00', reason: 'Ministry disputes 2026 tariff; settled at lower amount' }).expect(201);
    const first = await http.post(`/api/v1/ar/write-offs/${big.body.id}/decide`).set(auth(u().checker)).send({ approve: true, note: 'Agreed with settlement' }).expect(200);
    expect(first.body).toMatchObject({ status: 'FIRST_APPROVED', firstApprovedBy: u().checker.id, journalId: null });
    const again = await http.post(`/api/v1/ar/write-offs/${big.body.id}/decide`).set(auth(u().checker)).send({ approve: true, note: 'Again' }).expect(403);
    expect(again.body.message).toMatch(/second approver/);
    // While it waits, the amount is held: no second request for the same balance
    await http.post('/api/v1/ar/write-offs').set(auth(u().debtManager)).send({ itemId: items[0].id, amount: '200000.00', reason: 'Duplicate' }).expect(409);
    const second = await http.post(`/api/v1/ar/write-offs/${big.body.id}/decide`).set(auth(u().controller)).send({ approve: true, note: 'Second approval' }).expect(200);
    expect(second.body.status).toBe('POSTED');
    expect(second.body.journalId).toBeTruthy();

    const small = await http.post('/api/v1/ar/write-offs').set(auth(u().debtManager)).send({ itemId: items[1].id, amount: '1000.00', reason: 'Rounding on old claim' }).expect(201);
    const one = await http.post(`/api/v1/ar/write-offs/${small.body.id}/decide`).set(auth(u().checker)).send({ approve: true, note: 'Fine' }).expect(200);
    expect(one.body.status).toBe('POSTED');
  });

  it('adds a credit review section with the suspension list to management packs', async () => {
    const pack = await ctx.app.get(PacksService).buildPack(ctx.authUser(u().controller), { companyId: cid(), sections: ['CREDIT_REVIEW'], asOf: '2026-11-30', from: '2026-11-01', to: '2026-11-30', name: 'Credit review' });
    const [susp, all] = pack.sections[0].tables;
    expect(susp.rows.map((r) => String(r.payer))).toEqual(['AAR AAR Insurance']);
    expect(all.rows.length).toBeGreaterThanOrEqual(7);
  });
});
