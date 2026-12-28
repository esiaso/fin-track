import { ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { Server } from 'http';
import request from 'supertest';
import { d } from '@fintrack/shared';
import { createTestApp, TestCtx } from './helpers';
import { enginePresent, fakeEngine, Reply, startEngine } from './engine';
import { JournalsService } from '../src/ledger/journals.service';
import { RunsService } from '../src/intelligence/runs.service';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Person = { id: string; roles: unknown[] };
const AS_OF = '2026-11-30';

/** One hospital with eleven months of books and a few things worth noticing in November. */
async function hospital(ctx: TestCtx) {
  const { ref, prisma } = ctx;
  const http = request(ctx.app.getHttpServer());
  const auth = (p: Person) => ({ Authorization: `Bearer ${ctx.token(p)}` });
  const C = ref.company.id;
  const A = ref.accounts;
  const nbo = ref.facilities.nbo.id;
  const journals = ctx.app.get(JournalsService);
  const post = (date: string, description: string, lines: [string, string, string][]) =>
    prisma.tx((tx) => journals.postSystemJournal(tx, ref.users.maker.id, {
      companyId: C, journalDate: date, description, idempotencyKey: randomUUID(), source: 'FINTRACK',
      lines: lines.map(([code, debit, credit]) => ({ accountId: A[code], currency: 'KES', debit, credit, facilityId: nbo })),
    }));

  await prisma.bankAccount.create({ data: { companyId: C, accountId: A['1000'], code: 'OPS', name: 'Operating', currency: 'KES', createdBy: ref.users.treasury.id } });
  await post('2026-01-01', 'Opening balance', [['1000', '3000000', '0'], ['3000', '0', '3000000']]);
  for (let m = 1; m <= 11; m++) {
    const mm = String(m).padStart(2, '0');
    const power = m === 11 ? 310000 : 100000 + m * 1500;
    await post(`2026-${mm}-10`, 'Electricity', [['6100', String(power), '0'], ['1000', '0', String(power)]]);
    await post(`2026-${mm}-20`, 'Salaries', [['5000', m === 11 ? '900000' : '400000', '0'], ['1000', '0', m === 11 ? '900000' : '400000']]);
    await post(`2026-${mm}-15`, 'Cash clinic income', [['1000', '450000', '0'], ['4000', '0', '450000']]);
  }

  const vote = await prisma.voteHead.create({ data: { companyId: C, code: 'UTIL', name: 'Utilities', facilityId: nbo } });
  await prisma.voteHeadAccount.create({ data: { companyId: C, voteHeadId: vote.id, accountId: A['6100'], createdBy: ref.users.maker.id } });
  const budget = await prisma.budget.create({ data: { companyId: C, fiscalYear: 2026, name: 'Budget 2026', startDate: new Date('2026-01-01'), endDate: new Date('2026-12-31'), currency: 'KES', status: 'APPROVED', createdBy: ref.users.maker.id, approvedBy: ref.users.checker.id, lines: { create: [{ voteHeadId: vote.id, original: '1300000' }] } } });

  const supplier = await prisma.supplier.create({ data: { companyId: C, sourceSupplierId: randomUUID(), code: 'S-1', name: 'Acme Medical Ltd', currency: 'KES' } });
  const bill = (invoiceNumber: string, date: string) =>
    prisma.apInvoice.create({ data: { companyId: C, facilityId: nbo, supplierId: supplier.id, invoiceNumber, normalizedNumber: invoiceNumber, fingerprint: 'x', invoiceDate: new Date(date), dueDate: new Date('2026-12-20'), currency: 'KES', subtotal: '250000', taxAmount: '0', total: '250000', status: 'POSTED', matchType: 'NON_PO', sourceEntityId: randomUUID(), sourceVersion: 1, approvedBy: ref.users.checker.id } });
  const first = await bill('INV-1041A', '2026-11-05');
  const second = await bill('INV-1014A', '2026-11-09');

  // The same manual journal entered twice in a week, through the real maker-checker path.
  const manual = async (journalDate: string) => {
    const body = { companyId: C, journalDate, description: 'Cleaning contract accrual', lines: [{ accountId: A['6100'], currency: 'KES', debit: '60000', credit: '0', facilityId: nbo }, { accountId: A['2300'], currency: 'KES', debit: '0', credit: '60000' }] };
    const j = await http.post('/api/v1/journals').set(auth(ref.users.maker)).set('Idempotency-Key', randomUUID()).send(body);
    for (const [who, step] of [['maker', 'validate'], ['checker', 'approve'], ['checker', 'post']] as const) {
      const r = await http.post(`/api/v1/journals/${j.body.journal.id}/${step}`).set(auth(ref.users[who]));
      if (r.status >= 300) throw new Error(`${step}: ${JSON.stringify(r.body)}`);
    }
    return j.body.journal.id as string;
  };
  const twins = [await manual('2026-11-12'), await manual('2026-11-14')];

  // Someone who had no part in any of these records.
  const person = async (role: string, displayName: string, facilityId: string | null = null) => {
    const user = await prisma.user.create({ data: { email: `${randomUUID()}@demo.fintrack.local`, displayName } });
    await prisma.roleAssignment.create({ data: { userId: user.id, role, companyId: C, facilityId } });
    return { id: user.id, roles: [{ role, companyId: C, facilityId }] };
  };
  return { C, http, auth, supplier, first, second, twins, vote, budget, person };
}

/** Everything the agent must never change, as one digest. */
async function booksDigest(ctx: TestCtx, companyId: string): Promise<string> {
  const [r] = await ctx.prisma.$queryRaw<{ h: string }[]>`
    SELECT md5(concat_ws('#',
      (SELECT string_agg(j::text, '|' ORDER BY j.id) FROM journals j WHERE j.company_id = ${companyId}::uuid),
      (SELECT string_agg(l::text, '|' ORDER BY l.id) FROM journal_lines l JOIN journals j ON j.id = l.journal_id WHERE j.company_id = ${companyId}::uuid),
      (SELECT string_agg(i::text, '|' ORDER BY i.id) FROM ap_invoices i WHERE i.company_id = ${companyId}::uuid),
      (SELECT string_agg(p::text, '|' ORDER BY p.id) FROM ap_payment_runs p WHERE p.company_id = ${companyId}::uuid),
      (SELECT string_agg(i::text, '|' ORDER BY i.id) FROM ar_items i WHERE i.company_id = ${companyId}::uuid),
      (SELECT string_agg(w::text, '|' ORDER BY w.id) FROM ar_write_offs w WHERE w.company_id = ${companyId}::uuid),
      (SELECT string_agg(b::text, '|' ORDER BY b.id) FROM bg_budgets b WHERE b.company_id = ${companyId}::uuid),
      (SELECT string_agg(b::text, '|' ORDER BY b.id) FROM bg_budget_lines b JOIN bg_budgets x ON x.id = b.budget_id WHERE x.company_id = ${companyId}::uuid),
      (SELECT string_agg(s::text, '|' ORDER BY s.id) FROM cb_statement_lines s JOIN cb_bank_accounts b ON b.id = s.bank_account_id WHERE b.company_id = ${companyId}::uuid))) AS h`;
  return r.h;
}

(enginePresent() ? describe : describe.skip)('Finance intelligence with the real engine', () => {
  let ctx: TestCtx;
  let h: Awaited<ReturnType<typeof hospital>>;
  let engine: ChildProcess;
  let runs: RunsService;
  let analyst: Person;
  let manager: Person;
  const get = (who: Person, path: string) => h.http.get(`/api/v1/intelligence${path}`).set(h.auth(who));
  const send = (who: Person, path: string, body: object = {}) => h.http.post(`/api/v1/intelligence${path}`).set(h.auth(who)).send(body);
  const all = async (who: Person): Promise<Json[]> => (await get(who, `/findings?companyId=${h.C}`)).body.rows;
  const byRule = async (rule: string, who: Person = ctx.ref.users.controller) => (await all(who)).find((f) => f.rule === rule);
  const analyse = async (asOf = AS_OF) => {
    const r = await send(ctx.ref.users.controller, '/runs', { companyId: h.C, asOf });
    expect(r.status).toBe(202);
    await runs.processQueue(h.C);
    return (await get(ctx.ref.users.controller, `/runs?companyId=${h.C}`)).body.runs[0];
  };

  beforeAll(async () => {
    [ctx, engine] = await Promise.all([createTestApp(), startEngine()]);
    runs = ctx.app.get(RunsService);
    h = await hospital(ctx);
    analyst = await h.person('SENIOR_GENERAL_ACCOUNTANT', 'Wanjiru Analyst');
    manager = await h.person('CHIEF_ACCOUNTANT', 'Otieno Reviewer');
  }, 60_000);
  afterAll(async () => {
    engine?.kill();
    await ctx?.app.close();
  });

  it('analyses the books, ties to the ledger and changes nothing in it', async () => {
    const before = await booksDigest(ctx, h.C);
    const run = await analyse();
    expect(run).toMatchObject({ status: 'SUCCEEDED', error: null, engineVersion: '1.0.0' });
    const controls = Object.values(run.parts as Json).flatMap((p: Json) => p.controls);
    expect(controls).toHaveLength(4);
    expect(controls.every((c: Json) => c.ties && d(c.ledger).abs().gt(0))).toBe(true);
    expect(Object.values(run.parts as Json).flatMap((p: Json) => p.refused)).toEqual([]);
    expect(await booksDigest(ctx, h.C)).toBe(before);
  });

  it('finds what was planted, with every required field', async () => {
    const dup = await byRule('DUPLICATE_INVOICE');
    expect(dup).toMatchObject({ category: 'DUPLICATE_TRANSACTION', domain: 'AP', period: '2026-11', exposure: '250000.0000', party: 'Acme Medical Ltd', facility: 'Nairobi Main Hospital', status: 'OPEN', assignedTo: null });
    expect(dup.findingNo).toMatch(/^FI-\d{6}$/);
    expect(dup.explanation).toContain('INV-1014A and INV-1041A from Acme Medical Ltd');
    expect(dup.explanation).not.toMatch(/[{}]/);
    expect(dup.evidence.length).toBeGreaterThan(1);
    const detail = (await get(ctx.ref.users.controller, `/findings/${dup.id}`)).body;
    expect(detail.transactions.map((t: Json) => [t.role, t.entityType, t.entityId])).toEqual([['SUSPECT', 'ap_invoice', h.second.id], ['COMPARISON', 'ap_invoice', h.first.id]]);

    const trend = await byRule('EXPENDITURE_TREND');
    expect(trend).toBeTruthy();
    const power = (await all(ctx.ref.users.controller)).find((f) => f.rule === 'EXPENDITURE_TREND' && f.domain === 'LEDGER');
    expect(power.account).toBe('6100 Utilities');
    // 310,000 for electricity and two accruals of 60,000 against a median month of 108,250
    expect(power.exposure).toBe('321750.0000');
    expect((await get(ctx.ref.users.controller, `/findings/${power.id}`)).body.transactions).toHaveLength(3);

    const over = await byRule('BUDGET_OVERRUN');
    expect(over).toMatchObject({ costCentre: 'UTIL Utilities', sourcePath: `/budgets/${h.budget.id}/${h.vote.id}` });
    // spent: 10 months of 100,000 plus 1,500 × (1+…+10), then 430,000 in November; budget 1,300,000
    expect(over.exposure).toBe(d(1000000 + 1500 * 55 + 430000 - 1300000).toFixed(4));
  });

  it('raises nothing twice, and marks what is no longer there', async () => {
    const count = (await all(ctx.ref.users.controller)).length;
    const run = await analyse();
    expect(run).toMatchObject({ raised: 0, refreshed: count });
    await ctx.prisma.apInvoice.update({ where: { id: h.second.id }, data: { total: '249999', subtotal: '249999' } });
    await analyse();
    expect((await byRule('DUPLICATE_INVOICE')).stillDetected).toBe(false);
    await ctx.prisma.apInvoice.update({ where: { id: h.second.id }, data: { total: '250000', subtotal: '250000' } });
    await analyse();
    expect((await byRule('DUPLICATE_INVOICE')).stillDetected).toBe(true);
    await analyse('2026-06-30');
    expect((await byRule('DUPLICATE_INVOICE')).stillDetected).toBe(true); // a look back proves nothing about today
  });

  it('keeps one open finding for a condition that lasts, and takes in records that join it', async () => {
    const overs = async () => (await all(ctx.ref.users.controller)).filter((f) => f.rule === 'BUDGET_OVERRUN');
    const [now] = await overs();
    await analyse('2026-12-20');
    expect((await overs()).map((f) => [f.id, f.period])).toEqual([[now.id, '2026-12']]);
    // the same November analysis again is a look back now: it changes nothing
    await analyse();
    expect((await overs()).map((f) => [f.id, f.period])).toEqual([[now.id, '2026-12']]);
  });

  it('shows each person only findings about records they may read', async () => {
    const domains = async (who: Person) => [...new Set((await all(who)).map((f) => f.domain))].sort();
    expect(await domains(ctx.ref.users.controller)).toEqual(['AP', 'BUDGET', 'LEDGER', 'PAYROLL']);
    expect(await domains(analyst)).toEqual(['LEDGER']);
    expect(await domains(ctx.ref.users.payrollAccountant)).toEqual(['LEDGER', 'PAYROLL']);
    const salaries = (await all(ctx.ref.users.controller)).find((f) => f.domain === 'PAYROLL');
    expect((await get(analyst, `/findings/${salaries.id}`)).status).toBe(404);
    expect((await get(ctx.ref.users.dpo, `/findings?companyId=${h.C}`)).status).toBe(403);
    // the other facility's accountant sees none of Nairobi's
    expect(await all(ctx.ref.users.ksmAccountant)).toEqual([]);
    const executive = await h.person('HOSPITAL_EXECUTIVE', 'Akinyi Executive');
    expect(await domains(executive)).toEqual(['AP', 'BUDGET', 'LEDGER']);
    const f = await byRule('BUDGET_OVERRUN');
    expect((await send(executive, `/findings/${f.id}/assign`, { userId: executive.id })).status).toBe(403);
  });

  it('keeps people away from findings about their own work, and closes high risk with two people', async () => {
    const f = await byRule('DUPLICATE_JOURNAL');
    expect((await send(ctx.ref.users.maker, `/findings/${f.id}/assign`, { userId: ctx.ref.users.maker.id })).body.code).toBe('SOD_VIOLATION');
    const names = (await get(manager, `/findings/${f.id}/candidates`)).body.map((c: Json) => c.id);
    expect(names).toContain(analyst.id);
    expect(names).not.toContain(ctx.ref.users.maker.id);
    expect(names).not.toContain(ctx.ref.users.checker.id);

    const high = await byRule('BUDGET_OVERRUN');
    const investigator = await h.person('ACCOUNTANT', 'Njeri Accountant');
    expect(['HIGH', 'CRITICAL']).toContain(high.risk);
    expect((await send(manager, `/findings/${high.id}/assign`, { userId: investigator.id })).body).toMatchObject({ status: 'ASSIGNED', assignedTo: { name: 'Njeri Accountant' } });
    expect((await send(manager, `/findings/${high.id}/start`)).status).toBe(403);
    await send(investigator, `/findings/${high.id}/start`).expect(200);
    const answer = { outcome: 'EXPLAINED', resolution: 'Generator repairs approved by the board; revision requested.' };
    expect((await send(investigator, `/findings/${high.id}/conclude`, answer)).body.status).toBe('AWAITING_REVIEW');
    expect((await send(investigator, `/findings/${high.id}/accept`, { note: 'Fine' })).status).toBe(403);
    expect((await send(manager, `/findings/${high.id}/return`, { note: 'Attach the board minute' })).body).toMatchObject({ status: 'INVESTIGATING', outcome: null });
    await send(investigator, `/findings/${high.id}/conclude`, answer).expect(200);
    const closed = (await send(manager, `/findings/${high.id}/accept`, { note: 'Agreed' })).body;
    expect(closed).toMatchObject({ status: 'CLOSED', outcome: 'EXPLAINED', reviewedBy: 'Otieno Reviewer' });
    expect(closed.events.map((e: Json) => e.action)).toEqual(expect.arrayContaining(['RAISED', 'ASSIGNED', 'STARTED', 'CONCLUDED', 'RETURNED', 'ACCEPTED']));

    // Closed is final: not reopened by a later run, by the API, or in the database.
    await analyse();
    expect((await get(manager, `/findings/${high.id}`)).body.status).toBe('CLOSED');
    expect((await send(manager, `/findings/${high.id}/assign`, { userId: investigator.id })).status).toBe(409);
    await expect(ctx.prisma.fiFinding.update({ where: { id: high.id }, data: { outcome: 'FALSE_ALARM' } })).rejects.toThrow(/FT_FINDING_IMMUTABLE/);
    await expect(ctx.prisma.fiFindingEvent.deleteMany({ where: { findingId: high.id } })).rejects.toThrow(/FT_FINDING_IMMUTABLE/);
  });

  it('drafts a correcting journal that still needs other people to approve and post it', async () => {
    const f = await byRule('DUPLICATE_JOURNAL');
    expect((await send(ctx.ref.users.controller, `/findings/${f.id}/draft-journal`, { journalDate: '2026-12-15' })).status).toBe(403);
    const balance = async () => d(((await ctx.prisma.journalLine.aggregate({ _sum: { baseDebit: true }, where: { accountId: ctx.ref.accounts['6100'], journal: { status: 'POSTED' } } }))._sum.baseDebit ?? 0).toString());
    const before = await balance();
    const out = (await send(analyst, `/findings/${f.id}/draft-journal`, { journalDate: '2026-12-15' })).body;
    expect(out.draftJournal.status).toBe('DRAFT');
    expect(out.proposal.lines).toEqual([expect.objectContaining({ account: '6100 Utilities', debit: '0.0000', credit: '60000.0000' }), expect.objectContaining({ account: '2300 Accrued Expenses', debit: '60000.0000' })]);
    expect((await balance()).eq(before)).toBe(true);
    const again = (await send(analyst, `/findings/${f.id}/draft-journal`, { journalDate: '2026-12-15' })).body;
    expect(again.draftJournal.id).toBe(out.draftJournal.id);
    await h.http.post(`/api/v1/journals/${out.draftJournal.id}/validate`).set(h.auth(analyst)).expect((r) => expect(r.status).toBeLessThan(300));
    expect((await h.http.post(`/api/v1/journals/${out.draftJournal.id}/approve`).set(h.auth(analyst))).status).toBe(403);
    const invoice = await byRule('DUPLICATE_INVOICE');
    expect((await send(analyst, `/findings/${invoice.id}/draft-journal`)).status).toBe(404); // and payables are not theirs to see
    expect((await send(ctx.ref.users.maker, `/findings/${f.id}/accept`, { note: 'No' })).status).toBe(403);
  });

  it('gives new findings to the officer named for that area', async () => {
    const put = (body: object) => h.http.put('/api/v1/intelligence/officers').set(h.auth(manager)).send({ companyId: h.C, ...body });
    expect((await put({ domain: 'AP', userId: analyst.id })).status).toBe(422);
    const ap = await h.person('AP_OFFICER', 'Barasa Payables');
    expect((await put({ domain: 'AP', userId: ap.id })).body.rows.find((r: Json) => r.domain === 'AP').officer.name).toBe('Barasa Payables');
    await ctx.prisma.apInvoice.create({ data: { ...(({ id: _i, ...x }) => x)(h.second), prepaymentApplied: '0', invoiceNumber: 'INV-2041A', normalizedNumber: 'INV2041A', sourceEntityId: randomUUID(), total: '99000', subtotal: '99000' } });
    await ctx.prisma.apInvoice.create({ data: { ...(({ id: _i, ...x }) => x)(h.second), prepaymentApplied: '0', invoiceNumber: 'INV-2O41A', normalizedNumber: 'INV2O41A', sourceEntityId: randomUUID(), total: '99000', subtotal: '99000' } });
    await analyse();
    const mine = (await get(ap, `/findings?companyId=${h.C}&assignedTo=me`)).body.rows;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ status: 'ASSIGNED', exposure: '99000.0000' });
  });

  it('serves a dashboard that agrees with the ledger, section by section', async () => {
    const v = (await get(ctx.ref.users.controller, `/dashboard?companyId=${h.C}&month=2026-11`)).body;
    expect(v.performance).toMatchObject({ revenue: '450000.0000', expenditure: '1330000.0000', surplus: '-880000.0000' });
    expect(v.performance.months).toHaveLength(12);
    const net = v.performance.departments.reduce((s: Json, x: Json) => s.plus(x.surplus), d(0));
    expect(net.toFixed(4)).toBe(v.performance.surplus);
    expect(v.payables.total).toBe('698000.0000');
    expect(v.cash.data.weeks).toHaveLength(13);
    expect(v.cash.data.trend_used).toBe(true);
    expect(v.budget.data.rows[0]).toMatchObject({ status: 'OVER', label: 'UTIL Utilities' });
    expect(v.findings.top.length).toBeGreaterThan(2);
    const small = (await get(ctx.ref.users.payrollAccountant, `/dashboard?companyId=${h.C}`)).body;
    expect([small.cash, small.budget, small.receivables, small.payables]).toEqual([null, null, null, null]);
    const seen = (await get(ctx.ref.users.ksmAccountant, `/runs?companyId=${h.C}`)).body.runs[0].parts;
    expect(seen.cashFlow.controls.every((c: Json) => c.ties && c.ledger === null)).toBe(true);
    const ksm = (await get(ctx.ref.users.ksmAccountant, `/dashboard?companyId=${h.C}`)).body;
    expect([ksm.performance, ksm.cash, ksm.budget]).toEqual([null, null, null]);
  });

  it('records runs and conclusions in the audit trail and tells SynergyOne without names', async () => {
    const actions = (await ctx.prisma.auditLog.findMany({ where: { companyId: h.C, entityType: { in: ['fi_run', 'fi_finding'] } } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['INTELLIGENCE_RUN_REQUESTED', 'INTELLIGENCE_RUN_FINISHED', 'FINDING_ASSIGNED', 'FINDING_CONCLUDED', 'FINDING_ACCEPTED', 'FINDING_JOURNAL_DRAFTED']));
    const events = await ctx.prisma.outboxEvent.findMany({ where: { eventType: { startsWith: 'fintrack.intelligence.' }, payload: { path: ['company_id'], equals: h.C } } });
    expect(new Set(events.map((e) => e.eventType))).toEqual(new Set(['fintrack.intelligence.finding.raised', 'fintrack.intelligence.finding.status_changed', 'fintrack.intelligence.run.completed']));
    expect(JSON.stringify(events.map((e) => e.payload))).not.toMatch(/Acme|INV-/);
  });
});

describe('Finance intelligence when the engine is wrong or missing', () => {
  let ctx: TestCtx;
  let h: Awaited<ReturnType<typeof hospital>>;
  let server: Server | undefined;
  let answer: Reply = () => ({ status: 500, json: {} });
  const seen: string[] = [];
  const last = async () => (await h.http.get(`/api/v1/intelligence/runs?companyId=${h.C}`).set(h.auth(ctx.ref.users.controller))).body.runs[0];
  const analyse = async () => {
    await h.http.post('/api/v1/intelligence/runs').set(h.auth(ctx.ref.users.controller)).send({ companyId: h.C, asOf: AS_OF }).expect(202);
    await ctx.app.get(RunsService).processQueue(h.C);
    return last();
  };
  const finding = (x: object) => ({ rule: 'DUPLICATE_INVOICE', category: 'DUPLICATE_TRANSACTION', domain: 'AP', title: 'Entered twice', period: '2026-11', key: randomUUID(), refs: [], subject: null, party: null, account: null, facility: null, department: null, exposure: '250000.0000', risk: 'HIGH', confidence: 0.9, evidence: [{ label: 'Amount', kind: 'MONEY', value: '250000.0000' }], explanation: '{T1} looks like a bill entered before.', recommendation: 'Compare the documents.', ...x });

  beforeAll(async () => {
    ctx = await createTestApp();
    h = await hospital(ctx);
  }, 60_000);
  afterAll(async () => {
    server?.close();
    await ctx?.app.close();
  });

  it('says so when no engine is set up', async () => {
    delete process.env.INTELLIGENCE_URL;
    const r = await h.http.post('/api/v1/intelligence/runs').set(h.auth(ctx.ref.users.controller)).send({ companyId: h.C });
    expect([r.status, r.body.code]).toEqual([503, 'INTELLIGENCE_UNAVAILABLE']);
    server = await fakeEngine((path, body) => { seen.push(JSON.stringify(body)); return answer(path, body); });
  });

  it('fails cleanly when the engine is down, and can run again', async () => {
    expect(await analyse()).toMatchObject({ status: 'FAILED', raised: 0 });
    expect((await analyse()).status).toBe('FAILED');
    expect(await ctx.prisma.fiFinding.count({ where: { companyId: h.C } })).toBe(0);
  });

  it('refuses invented records and exaggerated exposure, and keeps the sound finding beside them', async () => {
    answer = (path, body) => {
      if (path === '/v1/explanations') return { json: { source: 'LLM', model: 'some-model', explanation: '{T1} from {PARTY} repeats an earlier bill of KES 250,000.00.', reason: null } };
      if (path !== '/v1/anomalies') return { status: 500, json: {} };
      const bill = body.transactions.find((t: Json) => t.kind === 'AP_INVOICE');
      const about = (id: string, exposure = '250000.0000') => finding({ refs: [{ id, role: 'SUSPECT' }], party: bill.party, exposure });
      return { json: { engine_version: 'x', tested: {}, notes: [], findings: [about(bill.id), about(randomUUID()), about(bill.id, '250000.0001'), finding({ subject: 'nothing' })] } };
    };
    const run = await analyse();
    expect(run).toMatchObject({ status: 'PARTIAL', raised: 1 });
    expect(run.parts.anomalies.refused).toHaveLength(3);
    const [f] = (await h.http.get(`/api/v1/intelligence/findings?companyId=${h.C}`).set(h.auth(ctx.ref.users.controller))).body.rows;
    expect(f).toMatchObject({ explanationSource: 'LLM', explanationModel: 'some-model' });
    expect(f.explanation).toMatch(/^INV-10\d\dA from Acme Medical Ltd repeats/);
  });

  it('never sends names, document numbers or descriptions to the engine', () => {
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.join()).not.toMatch(/Acme|Medical|INV-10|Nairobi|Amina|Cleaning|Electricity/);
  });

  it('refuses a forecast that does not add up', async () => {
    answer = (path, body) => {
      if (path !== '/v1/cash-flow') return { status: 500, json: {} };
      const weeks = body.known.map((w: Json) => ({ week: w.week, start: w.start, end: w.end, known_in: w.inflow, known_out: w.outflow, expected_in: '1.0000', expected_out: '0.0000', closing_known: '5.0000', closing_expected: '5.0000', closing_cautious: null }));
      return { json: { engine_version: 'x', notes: [], findings: [], forecast: { history_weeks: 0, trend_used: false, method_in: null, method_out: null, error_in: null, error_out: null, weeks } } };
    };
    const run = await analyse();
    expect(run.parts.cashFlow).toMatchObject({ status: 'FAILED', reason: expect.stringMatching(/does not add up/) });
    expect(await ctx.prisma.fiForecast.count({ where: { companyId: h.C } })).toBe(0);
  });

  it('runs one analysis at a time', async () => {
    const start = () => h.http.post('/api/v1/intelligence/runs').set(h.auth(ctx.ref.users.controller)).send({ companyId: h.C, asOf: AS_OF });
    const codes = (await Promise.all([start(), start(), start()])).map((r) => r.status).sort();
    expect(codes).toEqual([202, 409, 409]);
    await ctx.app.get(RunsService).processQueue(h.C);
    expect((await h.http.post('/api/v1/intelligence/runs').set(h.auth(ctx.ref.users.maker)).send({ companyId: h.C })).status).toBe(403);
  });
});
