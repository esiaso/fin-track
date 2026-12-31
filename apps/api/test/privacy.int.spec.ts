import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp, invoiceEvent, payrollEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';

/**
 * Data protection: payee numbers sealed inside stored events, the personal-data access log, retention with legal
 * holds (two-person release), and data subject requests.
 */
describe('Data protection', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  type Who = { id: string; roles: { role: string; companyId: string | null; facilityId: string | null }[] };
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const X = randomUUID().slice(0, 6).toUpperCase();
  const PATIENT = `PT-${X}`;
  const ACCOUNT = `07${X.replace(/[^0-9]/g, '9').padEnd(6, '7')}4321`.slice(0, 13);
  let dpoA: Who;
  let dpoB: Who;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
    // Retention and legal holds span every company, so these officers hold unscoped grants.
    const mkGlobal = async (name: string): Promise<Who> => {
      const usr = await ctx.prisma.user.create({ data: { email: `${name}.${X.toLowerCase()}@demo.fintrack.local`, displayName: name } });
      return { id: usr.id, roles: [{ role: 'DATA_PROTECTION_OFFICER', companyId: null, facilityId: null }] };
    };
    dpoA = await mkGlobal('Group DPO');
    dpoB = await mkGlobal('Deputy DPO');
  });
  afterAll(async () => ctx.app.close());

  async function deliver(env: Record<string, unknown>, secret: string) {
    const s = signedEvent(env, secret);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    expect(await inbox.process(r.body.id)).toBe('PROCESSED');
    return r.body.id as string;
  }
  const rawPayload = async (id: string) => (await ctx.prisma.$queryRaw<{ t: string }[]>`SELECT payload::text AS t FROM inbox_events WHERE id = ${id}::uuid`)[0].t;
  const accessLog = (q: Record<string, string>, who: { id: string; roles: unknown[] } = u().auditor) => http.get('/api/v1/privacy/access-log').query({ companyId: cid(), ...q }).set(auth(who));

  it('seals payee numbers inside stored events, still processes them, and never shows them to admins', async () => {
    const env = payrollEvent(ctx.ref, { period: '2026-08', payDate: '2026-08-28', employees: [{ ref: `EMP-${X}-1`, basic: '60000.00', method: 'MPESA', account: ACCOUNT }, { ref: `EMP-${X}-2`, basic: '40000.00', method: 'BANK_TRANSFER', account: `99${ACCOUNT}` }] });
    ids.payrollEvent = await deliver(env, 'people-test-secret');
    const raw = await rawPayload(ids.payrollEvent);
    expect(raw).not.toContain(ACCOUNT);
    expect(raw).toContain('"payee_account": "pii:v1.');
    const payee = await ctx.prisma.payrollPayee.findFirstOrThrow({ where: { companyId: cid(), employeeRef: `EMP-${X}-1` } });
    expect(payee.accountLast4).toBe(ACCOUNT.slice(-4));

    const list = await http.get('/api/v1/integration/inbox').query({ sourceSystem: 'PEOPLETRACK' }).set(auth(u().controller)).expect(200);
    const shown = JSON.stringify(list.body.items.find((e: { id: string }) => e.id === ids.payrollEvent));
    expect(shown).toContain('[encrypted]');
    expect(shown).not.toContain('pii:v1.');
    const trace = await http.get('/api/v1/integration/trace').query({ inboxId: ids.payrollEvent }).set(auth(u().auditor)).expect(200);
    expect(JSON.stringify(trace.body)).not.toContain(ACCOUNT);

    // Rows stored before sealing existed are sealed by the next retention run.
    await ctx.prisma.$executeRaw`UPDATE inbox_events SET payload = jsonb_set(payload, '{employees,0,payee,payee_account}', to_jsonb(${ACCOUNT}::text)) WHERE id = ${ids.payrollEvent}::uuid`;
    expect(await rawPayload(ids.payrollEvent)).toContain(ACCOUNT);
    expect(JSON.stringify((await http.get('/api/v1/integration/inbox').query({ sourceSystem: 'PEOPLETRACK' }).set(auth(u().controller))).body)).not.toContain(ACCOUNT);
    const run = await http.post('/api/v1/privacy/retention/run').set(auth(dpoA)).expect(200);
    expect(run.body.results.legacyPayeeValuesSealed).toBeGreaterThanOrEqual(1);
    expect(await rawPayload(ids.payrollEvent)).not.toContain(ACCOUNT);
  });

  it('logs who viewed, exported or decrypted personal data, and the log cannot be changed', async () => {
    ids.invoiceEvent = await deliver(invoiceEvent(ctx.ref, { invoice: `INV-${X}`, date: '2026-11-10', amounts: ['3000.00'], patientShares: ['500.00'], patientRef: PATIENT }), 'clini-test-secret');
    await http.get('/api/v1/ar/statement').query({ companyId: cid(), patientRef: PATIENT }).set(auth(u().arOfficer)).expect(200);
    await http.get('/api/v1/ar/statement').query({ companyId: cid(), payerId: ctx.ref.payers.SHA }).set(auth(u().arOfficer)).expect(200); // a payer is not a person

    // Payroll: batch detail (view) and pay-run release (decrypt).
    const batch = await ctx.prisma.payrollBatch.findFirstOrThrow({ where: { companyId: cid(), periodCode: '2026-08' } });
    await http.post(`/api/v1/payroll/batches/${batch.id}/approve`).set(auth(u().checker)).expect(200);
    await http.get(`/api/v1/payroll/batches/${batch.id}`).set(auth(u().auditor)).expect(200);
    const run = await http.post('/api/v1/payroll/pay-runs').set(auth(u().payrollAccountant)).send({ companyId: cid(), payDate: '2026-08-28', method: 'MPESA', batchIds: [batch.id] });
    if (run.status !== 201) throw new Error(JSON.stringify(run.body));
    await http.post(`/api/v1/payroll/pay-runs/${run.body.id}/approve`).set(auth(u().checker)).expect(200);
    const rel = await http.post(`/api/v1/payroll/pay-runs/${run.body.id}/release`).set(auth(u().treasury)).expect(200);
    expect(rel.body.instructions[0].account).toBe(ACCOUNT);

    const viewed = await accessLog({ subjectType: 'PATIENT', subjectRef: PATIENT }).expect(200);
    expect(viewed.body.entries).toHaveLength(1);
    expect(viewed.body.entries[0]).toMatchObject({ action: 'VIEW', resource: 'ar.statement', actorId: u().arOfficer.id, actorName: 'Hassan AR Officer' });
    const emp = (await accessLog({ subjectType: 'EMPLOYEE' }).expect(200)).body.entries;
    expect(emp.map((e: { action: string; recordCount: number }) => [e.action, e.recordCount])).toEqual(expect.arrayContaining([['VIEW', 2], ['DECRYPT', 1]]));
    expect(emp.find((e: { action: string }) => e.action === 'DECRYPT')).toMatchObject({ actorId: u().treasury.id, purpose: 'Pay run release' });
    expect(viewed.body.last30Days.length).toBeGreaterThanOrEqual(1);

    await accessLog({}, u().arOfficer).expect(403);
    await accessLog({ from: '30/11/2026' }).expect(400);
    const seq = BigInt(viewed.body.entries[0].seq);
    await expect(ctx.prisma.$executeRaw`UPDATE access_log SET actor_id = ${u().auditor.id}::uuid WHERE seq = ${seq}`).rejects.toThrow(/FT_ACCESS_LOG_APPEND_ONLY/);
    await expect(ctx.prisma.$executeRaw`DELETE FROM access_log WHERE seq = ${seq}`).rejects.toThrow(/FT_ACCESS_LOG_APPEND_ONLY/);
    await expect(ctx.prisma.$executeRaw`TRUNCATE access_log`).rejects.toThrow();
  });

  it('retention policies respect class minimums and need an officer for all companies', async () => {
    const p = await http.get('/api/v1/privacy/retention/policies').set(auth(u().auditor)).expect(200);
    expect(p.body.map((x: { code: string }) => x.code)).toEqual(['INBOX_PERSONAL_FIELDS', 'REPORT_FILES', 'ACCESS_LOG', 'FINANCIAL_RECORDS']);
    expect((await http.patch('/api/v1/privacy/retention/policies/INBOX_PERSONAL_FIELDS').set(auth(dpoA)).send({ retainDays: 10, note: 'too short' }).expect(400)).status).toBe(400);
    expect((await http.patch('/api/v1/privacy/retention/policies/ACCESS_LOG').set(auth(dpoA)).send({ retainDays: 200, note: 'too short' }).expect(422)).body.code).toBe('RETENTION_TOO_SHORT');
    expect((await http.patch('/api/v1/privacy/retention/policies/FINANCIAL_RECORDS').set(auth(dpoA)).send({ retainDays: 2600, active: false, note: 'switch off' }).expect(422)).body.code).toBe('RETENTION_REQUIRED');
    await http.patch('/api/v1/privacy/retention/policies/REPORT_FILES').set(auth(u().dpo)).send({ retainDays: 400, note: 'company officer' }).expect(403);
    await http.patch('/api/v1/privacy/retention/policies/NOPE').set(auth(dpoA)).send({ retainDays: 400, note: 'unknown class' }).expect(404);
    const ok = await http.patch('/api/v1/privacy/retention/policies/REPORT_FILES').set(auth(dpoA)).send({ retainDays: 400, note: 'Board minute 2026/14' }).expect(200);
    expect(ok.body).toMatchObject({ recordClass: 'REPORT_FILES', retainDays: 400 });
    const audit = await ctx.prisma.auditLog.findFirst({ where: { entityType: 'dp_retention_policy', entityId: 'REPORT_FILES', actorId: dpoA.id }, orderBy: { seq: 'desc' } });
    expect(audit?.action).toBe('DP_RETENTION_POLICY_CHANGED');
  });

  it('redacts old raw events and purges old pack files, except under a legal hold that a second person releases', async () => {
    const pack = await http.post('/api/v1/reports/packs/run').set(auth(u().controller)).send({ companyId: cid(), sections: ['TRIAL_BALANCE', 'DOCTOR_FUND'], format: 'PDF', asOf: '2026-11-30' }).expect(201);
    await http.get(`/api/v1/reports/runs/${pack.body.id}/download`).set(auth(u().controller)).expect(200);
    expect((await accessLog({ subjectType: 'DOCTOR' }).expect(200)).body.entries[0]).toMatchObject({ action: 'EXPORT', resource: `reports.run:${pack.body.id}:DOCTOR_FUND` });
    await ctx.prisma.reportRun.update({ where: { id: pack.body.id }, data: { createdAt: new Date(Date.now() - 500 * 86_400_000) } });
    await ctx.prisma.inboxEvent.update({ where: { id: ids.invoiceEvent }, data: { processedAt: new Date(Date.now() - 200 * 86_400_000) } });

    const hold = await http.post('/api/v1/privacy/holds').set(auth(dpoA)).send({ companyId: cid(), recordClass: 'REPORT_FILES', reason: 'Tax audit of FY2025, KRA notice 77' }).expect(201);
    // A company officer sees the holds on their company (and group-wide ones), never another company's.
    const seen = (await http.get('/api/v1/privacy/holds').set(auth(u().dpo)).expect(200)).body as { id: string; companyId: string | null }[];
    expect(seen.map((h) => h.id)).toContain(hold.body.id);
    expect(seen.every((h) => h.companyId === null || h.companyId === cid())).toBe(true);
    await http.get('/api/v1/privacy/retention/runs').set(auth(u().dpo)).expect(403); // runs span every company
    await http.post('/api/v1/privacy/retention/preview').set(auth(u().auditor)).expect(403); // group-wide: needs an unscoped grant
    const preview = await http.post('/api/v1/privacy/retention/preview').set(auth(dpoB)).expect(200);
    expect(preview.body.dryRun).toBe(true);
    type Cls = { recordClass: string; eligible: number; affected: number; heldCompanies: string[]; skipped?: string };
    const cls = (r: { results: { classes: Cls[] } }, c: string) => r.results.classes.find((x) => x.recordClass === c) as { eligible: number; affected: number; heldCompanies: string[]; skipped?: string };
    expect(cls(preview.body, 'REPORT_FILES').heldCompanies).toContain(ctx.ref.company.code);
    expect(cls(preview.body, 'INBOX_PERSONAL_FIELDS').eligible).toBeGreaterThanOrEqual(1);
    expect(cls(preview.body, 'INBOX_PERSONAL_FIELDS').affected).toBe(0);
    expect(await rawPayload(ids.invoiceEvent)).toContain(PATIENT); // a preview changes nothing

    await http.post('/api/v1/privacy/retention/run').set(auth(u().dpo)).expect(403); // company officer: not for all companies
    const first = await http.post('/api/v1/privacy/retention/run').set(auth(dpoA)).expect(200);
    expect(cls(first.body, 'INBOX_PERSONAL_FIELDS').affected).toBeGreaterThanOrEqual(1);
    const redacted = await rawPayload(ids.invoiceEvent);
    expect(redacted).not.toContain(PATIENT);
    expect(redacted).toContain('"patient_ref": "[redacted]"');
    expect(redacted).toContain(`INV-${X}`); // what finance needs stays
    expect((await ctx.prisma.inboxEvent.findUniqueOrThrow({ where: { id: ids.invoiceEvent } })).redactedAt).not.toBeNull();
    expect((await ctx.prisma.reportRun.findUniqueOrThrow({ where: { id: pack.body.id } })).content).not.toBeNull(); // held

    await http.post(`/api/v1/privacy/holds/${hold.body.id}/release`).set(auth(dpoA)).send({ note: 'Audit closed' }).expect(403);
    await http.post(`/api/v1/privacy/holds/${hold.body.id}/release`).set(auth(dpoB)).send({ note: 'KRA audit closed 30 Nov' }).expect(200);
    await http.post(`/api/v1/privacy/holds/${hold.body.id}/release`).set(auth(dpoB)).send({ note: 'again please' }).expect(409);
    await http.post('/api/v1/privacy/retention/run').set(auth(dpoB)).expect(200);
    const purged = await ctx.prisma.reportRun.findUniqueOrThrow({ where: { id: pack.body.id } });
    expect(purged.content).toBeNull();
    expect(purged.sha256).toBeTruthy();
    expect((await http.get(`/api/v1/reports/runs/${pack.body.id}/download`).set(auth(u().controller)).expect(410)).body.code).toBe('REPORT_PURGED');

    // A hold on everything stops every class.
    const all = await http.post('/api/v1/privacy/holds').set(auth(dpoB)).send({ reason: 'Litigation hold, case 12 of 2026' }).expect(201);
    try {
      const held = await http.post('/api/v1/privacy/retention/run').set(auth(dpoA)).expect(200);
      expect(held.body.results.classes.every((c: { skipped?: string }) => c.skipped === 'legal hold')).toBe(true);
    } finally {
      await http.post(`/api/v1/privacy/holds/${all.body.id}/release`).set(auth(dpoA)).send({ note: 'Case settled' }).expect(200);
    }
    const runs = await http.get('/api/v1/privacy/retention/runs').set(auth(dpoA)).expect(200);
    expect(runs.body.length).toBeGreaterThanOrEqual(3);
    expect(await ctx.prisma.auditLog.count({ where: { action: { in: ['DP_LEGAL_HOLD_PLACED', 'DP_LEGAL_HOLD_RELEASED', 'DP_RETENTION_RUN'] }, actorId: { in: [dpoA.id, dpoB.id] } } })).toBeGreaterThanOrEqual(6);
  });

  it('handles data subject requests: deadline, export of what is held, and a recorded outcome', async () => {
    const base = { companyId: cid(), subjectType: 'PATIENT', subjectRef: PATIENT, kind: 'ACCESS', receivedOn: '2026-11-28', channel: 'Letter to the DPO' };
    await http.post('/api/v1/privacy/requests').set(auth(u().arOfficer)).send(base).expect(403);
    await http.post('/api/v1/privacy/requests').set(auth(u().dpo)).send({ ...base, receivedOn: '2099-01-01' }).expect(400);
    const r = await http.post('/api/v1/privacy/requests').set(auth(u().dpo)).send(base).expect(201);
    expect(r.body.dueOn.slice(0, 10)).toBe('2026-12-05');

    const detail = await http.get(`/api/v1/privacy/requests/${r.body.id}`).set(auth(u().auditor)).expect(200);
    expect(detail.body.found.find((s: { name: string }) => s.name === 'Invoices').records).toBe(1);
    expect(detail.body.found.find((s: { name: string }) => s.name === 'Balances').records).toBe(1);
    expect(detail.body.history.map((h: { action: string }) => h.action)).toEqual(['DP_REQUEST_RECEIVED']);

    expect((await http.post(`/api/v1/privacy/requests/${r.body.id}/close`).set(auth(u().dpo)).send({ outcome: 'FULFILLED', note: 'Sent the statement' }).expect(422)).body.code).toBe('EXPORT_REQUIRED');
    await http.get(`/api/v1/privacy/requests/${r.body.id}/export`).set(auth(u().auditor)).expect(403);
    const json = await http.get(`/api/v1/privacy/requests/${r.body.id}/export?format=json`).set(auth(u().dpo)).buffer(true).parse((res, cb) => { let s = ''; res.on('data', (c: Buffer) => (s += c)); res.on('end', () => cb(null, s)); }).expect(200);
    const doc = JSON.parse(json.body as string);
    expect(doc.subject).toEqual({ type: 'PATIENT', reference: PATIENT });
    expect(doc.sections.find((s: { name: string }) => s.name === 'Invoices').rows[0]).toMatchObject({ invoiceNumber: `INV-${X}` });
    const xlsx = await http.get(`/api/v1/privacy/requests/${r.body.id}/export`).set(auth(u().dpo)).expect(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    const exported = (await accessLog({ subjectRef: PATIENT, action: 'EXPORT' }).expect(200)).body.entries;
    expect(exported).toHaveLength(2);
    expect(exported[0]).toMatchObject({ actorId: u().dpo.id, purpose: 'Data subject request (access)' });

    await http.post(`/api/v1/privacy/requests/${r.body.id}/close`).set(auth(u().dpo)).send({ outcome: 'FULFILLED', note: 'Statement and payment history sent by registered post' }).expect(200);
    await http.post(`/api/v1/privacy/requests/${r.body.id}/close`).set(auth(u().dpo)).send({ outcome: 'REJECTED', note: 'Second attempt at closing' }).expect(409);
    await http.get(`/api/v1/privacy/requests/${r.body.id}/export`).set(auth(u().dpo)).expect(409);

    // An employee asks for erasure: payroll records are kept under tax law, so it is refused with the reason recorded.
    const er = await http.post('/api/v1/privacy/requests').set(auth(u().dpo)).send({ companyId: cid(), subjectType: 'EMPLOYEE', subjectRef: `EMP-${X}-1`, kind: 'ERASURE' }).expect(201);
    const ej = await http.get(`/api/v1/privacy/requests/${er.body.id}/export?format=json`).set(auth(u().dpo)).buffer(true).parse((res, cb) => { let s = ''; res.on('data', (c: Buffer) => (s += c)); res.on('end', () => cb(null, s)); }).expect(200);
    expect(ej.body).not.toContain(ACCOUNT);
    expect(ej.body).not.toContain('pii:');
    expect(JSON.parse(ej.body as string).sections.find((s: { name: string }) => s.name === 'Payment details').rows[0].account).toBe(`••••${ACCOUNT.slice(-4)}`);
    await http.post(`/api/v1/privacy/requests/${er.body.id}/close`).set(auth(u().dpo)).send({ outcome: 'REJECTED', note: 'Payroll records are kept 7 years under the Tax Procedures Act; processing restricted to that purpose' }).expect(200);
    const list = await http.get('/api/v1/privacy/requests').query({ companyId: cid() }).set(auth(u().auditor)).expect(200);
    expect(list.body.map((x: { status: string }) => x.status).sort()).toEqual(['FULFILLED', 'REJECTED']);
  });
});
