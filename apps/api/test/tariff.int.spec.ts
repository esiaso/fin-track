import request from 'supertest';
import { randomUUID } from 'crypto';
import { addMonthsIso, fopPeriodFromKey, TARIFF_PUBLISHED_EVENT } from '@fintrack/shared';
import { createTestApp, invoiceEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';
import { FopMetricsService } from '../src/fop/fop-metrics.service';
import { PacksService } from '../src/reports/packs.service';
import { TariffReviewsService } from '../src/tariff/reviews.service';

/**
 * Tariff governance (Increment 25): the chargemaster from CliniTrack or an import, item costs and staff cost rates,
 * price change requests with a margin and Tariff Committee approval by two different people, effective-dated prices
 * published to CliniTrack, departmental review schedules, and the billed price check on CliniTrack invoices.
 */
describe('Tariff governance', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  type U = { id: string; roles: { role: string; companyId: string; facilityId: string | null }[] };
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const cid = () => ctx.ref.company.id;
  const T = '/api/v1/tariff';
  const today = new Date().toISOString().slice(0, 10);
  const plus = (days: number) => new Date(Date.parse(today) + days * 86_400_000).toISOString().slice(0, 10);
  let mgr: U; let analyst: U; let member1: U; let member2: U;
  const svc: Record<string, string> = {};

  const mkUser = async (name: string, role: string): Promise<U> => {
    const u = await ctx.prisma.user.create({ data: { email: `${randomUUID().slice(0, 8)}@tariff.test`, displayName: name } });
    await ctx.prisma.roleAssignment.create({ data: { userId: u.id, role, companyId: cid() } });
    return { id: u.id, roles: [{ role, companyId: cid(), facilityId: null }] };
  };
  async function deliver(env: Record<string, unknown>) {
    const s = signedEvent(env);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    const status = await inbox.process(r.body.id);
    const ev = await ctx.prisma.inboxEvent.findUniqueOrThrow({ where: { id: r.body.id } });
    return { status, error: ev.lastError };
  }
  const serviceEvent = (payload: Record<string, unknown>, version = 1) => ({
    source_system: 'CLINITRACK', event_type: 'clinitrack.service.upserted', source_entity_type: 'service', source_entity_id: `${ctx.ref.company.code}-${payload.service_code}`, event_id: randomUUID(),
    source_version: version, occurred_at: new Date().toISOString(), facility_id: ctx.ref.facilities.nbo.externalId, correlation_id: `svc-${payload.service_code}`,
    payload: { company_code: ctx.ref.company.code, ...payload },
  });
  /** Delivers an invoice dated today whose lines carry service code, quantity and unit price. */
  async function billed(lines: { code?: string; qty?: string; price?: string; amount: string }[], opts: { invoice?: string; version?: number; payerCode?: string; debtorType?: string; scheme?: string } = {}) {
    const env = invoiceEvent(ctx.ref, { date: today, amounts: lines.map((l) => l.amount), invoice: opts.invoice, version: opts.version, payerCode: opts.payerCode, debtorType: opts.debtorType });
    const p = env.payload as Record<string, unknown> & { lines: Record<string, unknown>[] };
    if (opts.scheme) p.scheme_code = opts.scheme;
    p.lines = p.lines.map((l, i) => ({ ...l, ...(lines[i].code ? { service_code: lines[i].code } : {}), ...(lines[i].qty ? { quantity: lines[i].qty } : {}), ...(lines[i].price ? { unit_price: lines[i].price } : {}) }));
    expect(await deliver(env)).toMatchObject({ status: 'PROCESSED' });
    return { number: p.invoice_number as string, env };
  }
  const change = async (title: string, effectiveFrom = today) => (await http.post(`${T}/changes`).set(auth(mgr)).send({ companyId: cid(), title, reason: 'Annual review', effectiveFrom }).expect(201)).body.id as string;
  const approveBoth = async (id: string) => {
    await http.post(`${T}/changes/${id}/submit`).set(auth(mgr)).expect(200);
    await http.post(`${T}/changes/${id}/decide`).set(auth(member1)).send({ decision: 'APPROVE' }).expect(200);
    return (await http.post(`${T}/changes/${id}/decide`).set(auth(member2)).send({ decision: 'APPROVE', note: 'Margin acceptable' }).expect(200)).body;
  };
  const price = (code: string, q = '') => http.get(`${T}/price?companyId=${cid()}&serviceCode=${code}${q}`).set(auth(analyst)).expect(200).then((r) => r.body);

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
    mgr = await mkUser('Tina Tariff Manager', 'TARIFF_COSTING_MANAGER');
    analyst = await mkUser('Felix Financial Analyst', 'FINANCIAL_ANALYST');
    member1 = await mkUser('Dr Grace Committee', 'TARIFF_COMMITTEE_MEMBER');
    member2 = await mkUser('Peter Committee', 'TARIFF_COMMITTEE_MEMBER');
    // Invoices dated today need an open period for today's month.
    const month = today.slice(0, 7);
    if (!(await ctx.prisma.fiscalPeriod.findFirst({ where: { companyId: cid(), code: month } }))) {
      const [y, m] = month.split('-').map(Number);
      await ctx.prisma.fiscalPeriod.create({ data: { companyId: cid(), code: month, startDate: new Date(Date.UTC(y, m - 1, 1)), endDate: new Date(Date.UTC(y, m, 0)) } });
    }
  });
  afterAll(async () => ctx.app.close());

  it('builds the chargemaster from CliniTrack events and a checked import', async () => {
    expect(await deliver(serviceEvent({ service_code: 'CONS-GP', name: 'GP consultation', category: 'CONSULTATION', department_code: 'OPD' }))).toMatchObject({ status: 'PROCESSED' });
    expect(await deliver(serviceEvent({ service_code: 'LAB-FBC', name: 'Full blood count', category: 'LABORATORY', department_code: 'LAB' }))).toMatchObject({ status: 'PROCESSED' });
    expect(await deliver(serviceEvent({ service_code: 'BAD', name: 'x', category: 'NOPE' }))).toMatchObject({ status: 'DEAD_LETTER' });

    // Template, then an import with a mistake: nothing is saved.
    const tpl = await http.get(`${T}/imports/template?kind=SERVICES`).set(auth(mgr)).expect(200);
    expect(tpl.text.split('\n')[0]).toContain('code,name,category');
    const csv = (rows: string[]) => Buffer.from(['code,name,category,department_code,components', ...rows].join('\n')).toString('base64');
    const bad = await http.post(`${T}/imports`).set(auth(mgr)).send({ companyId: cid(), kind: 'SERVICES', fileName: 'cm.csv', content: csv(['MAT-NVD,Normal delivery package,PACKAGE,MAT,CONS-GP:2;LAB-FBC:1', 'XR-CHEST,Chest X-ray,SCAN,RAD,']) }).expect(422);
    expect(bad.body).toMatchObject({ code: 'IMPORT_INVALID' });
    expect(bad.body.details.errors[0]).toContain('Row 3: category "SCAN"');
    const ok = await http.post(`${T}/imports`).set(auth(mgr)).send({ companyId: cid(), kind: 'SERVICES', fileName: 'cm.csv', content: csv(['MAT-NVD,Normal delivery package,PACKAGE,MAT,CONS-GP:2;LAB-FBC:1', 'XR-CHEST,Chest X-ray,IMAGING,RAD,', 'CONS-GP,GP consultation,CONSULTATION,OPD,']) }).expect(201);
    expect(ok.body).toEqual({ rows: 3, added: 2, updated: 1 });
    await http.post(`${T}/imports`).set(auth(member1)).send({ companyId: cid(), kind: 'SERVICES', fileName: 'cm.csv', content: csv(['A,Bb,OTHER,,']) }).expect(403);

    const list = (await http.get(`${T}/services?companyId=${cid()}`).set(auth(member1)).expect(200)).body;
    expect(list.canManage).toBe(false);
    for (const s of list.services) svc[s.code] = s.id;
    expect(list.services.map((s: { code: string; source: string; priced: boolean }) => `${s.code}:${s.source}:${s.priced}`)).toEqual(['CONS-GP:CLINITRACK:false', 'LAB-FBC:CLINITRACK:false', 'MAT-NVD:IMPORT:false', 'XR-CHEST:IMPORT:false']);
    const pkg = (await http.get(`${T}/services/${svc['MAT-NVD']}`).set(auth(analyst)).expect(200)).body;
    expect(pkg.components).toEqual([{ serviceCode: 'CONS-GP', quantity: '2' }, { serviceCode: 'LAB-FBC', quantity: '1' }]);
  });

  it('keeps item costs as versions and needs a second person to approve a staff cost rate', async () => {
    await http.post(`${T}/item-costs`).set(auth(mgr)).send({ companyId: cid(), rows: [{ itemCode: 'REAGENT-FBC', name: 'FBC reagent kit', unit: 'test', unitCost: '180.00', effectiveFrom: plus(-30) }, { itemCode: 'GLOVE', name: 'Gloves', unit: 'pair', unitCost: '20.00', effectiveFrom: plus(-30) }] }).expect(201);
    await http.post(`${T}/item-costs`).set(auth(mgr)).send({ companyId: cid(), rows: [{ itemCode: 'REAGENT-FBC', name: 'FBC reagent kit', unit: 'test', unitCost: '210.00', effectiveFrom: today }] }).expect(201);
    const items = (await http.get(`${T}/item-costs?companyId=${cid()}`).set(auth(analyst)).expect(200)).body.items;
    expect(items.find((i: { itemCode: string }) => i.itemCode === 'REAGENT-FBC')).toMatchObject({ unitCost: '210.00', versions: 2 });
    const row = await ctx.prisma.trfItemCost.findFirstOrThrow({ where: { companyId: cid(), itemCode: 'GLOVE' } });
    await expect(ctx.prisma.trfItemCost.update({ where: { id: row.id }, data: { unitCost: '1' } })).rejects.toThrow(/FT_TARIFF_HISTORY_IMMUTABLE/);

    const rate = (await http.post(`${T}/staff-rates`).set(auth(mgr)).send({ companyId: cid(), cadre: 'LAB_TECH', name: 'Laboratory technologist', hourlyRate: '600.00', effectiveFrom: today }).expect(201)).body;
    await http.post(`${T}/staff-rates/${rate.id}/approve`).set(auth(mgr)).expect(403); // tariff:manage only
    const ctl = ctx.ref.users.controller;
    const own = (await http.post(`${T}/staff-rates`).set(auth(ctl)).send({ companyId: cid(), cadre: 'NURSE', name: 'Nurse', hourlyRate: '480.00', effectiveFrom: today }).expect(201)).body;
    expect((await http.post(`${T}/staff-rates/${own.id}/approve`).set(auth(ctl)).expect(403)).body.code).toBe('SOD_VIOLATION');
    await http.post(`${T}/staff-rates/${rate.id}/approve`).set(auth(member1)).expect(200);
    await http.post(`${T}/staff-rates/${own.id}/approve`).set(auth(member2)).expect(200);
    const rates = (await http.get(`${T}/staff-rates?companyId=${cid()}`).set(auth(analyst)).expect(200)).body.rates;
    expect(rates.filter((r: { inForce: boolean }) => r.inForce).map((r: { cadre: string }) => r.cadre).sort()).toEqual(['LAB_TECH', 'NURSE']);
  });

  it('a price change shows its margin and takes effect only after two committee approvals, then is published to CliniTrack', async () => {
    expect((await http.post(`${T}/changes`).set(auth(mgr)).send({ companyId: cid(), title: 'Backdated', reason: 'x y z', effectiveFrom: plus(-1) }).expect(422)).body.code).toBe('VALIDATION');
    const id = await change('Opening tariff');
    // FBC: 1 reagent kit (210 from the cost list) + 15 minutes of a lab tech (600/h = 150) + 2 pairs of gloves = 400.
    await http.post(`${T}/changes/${id}/lines`).set(auth(mgr)).send({ serviceId: svc['LAB-FBC'], proposedPrice: '800', costs: [{ kind: 'ITEM', ref: 'REAGENT-FBC', quantity: '1' }, { kind: 'STAFF', ref: 'LAB_TECH', quantity: '15' }, { kind: 'ITEM', ref: 'GLOVE', quantity: '2' }] }).expect(201);
    await http.post(`${T}/changes/${id}/lines`).set(auth(mgr)).send({ serviceId: svc['CONS-GP'], proposedPrice: '1500', costs: [{ kind: 'STAFF', ref: 'NURSE', quantity: '10' }, { kind: 'OTHER', ref: 'ROOM', quantity: '1', unitCost: '100' }] }).expect(201);
    await http.post(`${T}/changes/${id}/lines`).set(auth(mgr)).send({ serviceId: svc['CONS-GP'], payerId: ctx.ref.payers.SHA, proposedPrice: '1200' }).expect(201);
    await http.post(`${T}/changes/${id}/lines`).set(auth(mgr)).send({ serviceId: svc['CONS-GP'], payerId: ctx.ref.payers.SHA, schemeCode: 'SHA-INPATIENT', proposedPrice: '1100' }).expect(201);
    expect((await http.post(`${T}/changes/${id}/lines`).set(auth(mgr)).send({ serviceId: svc['CONS-GP'], payerId: ctx.ref.payers.SHA, proposedPrice: '1250' }).expect(409)).body.code).toBe('DUPLICATE_LINE');
    expect((await http.post(`${T}/changes/${id}/lines`).set(auth(mgr)).send({ serviceId: svc['XR-CHEST'], proposedPrice: '2000', costs: [{ kind: 'ITEM', ref: 'FILM', quantity: '1' }] }).expect(422)).body.code).toBe('NO_COST');

    const view = (await http.get(`${T}/changes/${id}`).set(auth(member1)).expect(200)).body;
    const fbc = view.lines.find((l: { serviceCode: string }) => l.serviceCode === 'LAB-FBC');
    expect(fbc).toMatchObject({ currentPrice: null, proposedPrice: '800.00', directCost: '400.00', margin: '400.00', marginPct: '50.00' });
    expect(fbc.costs.map((c: { description: string; cost: string }) => `${c.description}=${c.cost}`)).toEqual(['FBC reagent kit (test)=210.00', 'Gloves (pair)=40.00', 'Laboratory technologist (minutes)=150.00']);
    expect(view).toMatchObject({ status: 'DRAFT', canDecide: false, approvalsRequired: 2 });

    await http.post(`${T}/changes/${id}/submit`).set(auth(mgr)).expect(200);
    await http.post(`${T}/changes/${id}/lines`).set(auth(mgr)).send({ serviceId: svc['XR-CHEST'], proposedPrice: '2000' }).expect(409);
    await http.post(`${T}/changes/${id}/decide`).set(auth(mgr)).send({ decision: 'APPROVE' }).expect(403); // tariff:manage cannot approve
    const first = (await http.post(`${T}/changes/${id}/decide`).set(auth(member1)).send({ decision: 'APPROVE' }).expect(200)).body;
    expect(first).toMatchObject({ status: 'SUBMITTED', approvals: 1 });
    expect(await ctx.prisma.trfPrice.count({ where: { changeRequestId: id } })).toBe(0);
    expect((await price('LAB-FBC')).unitPrice).toBeNull();
    expect((await http.post(`${T}/changes/${id}/decide`).set(auth(member1)).send({ decision: 'APPROVE' }).expect(409)).body.code).toBe('ALREADY_DECIDED');
    const second = (await http.post(`${T}/changes/${id}/decide`).set(auth(member2)).send({ decision: 'APPROVE' }).expect(200)).body;
    expect(second).toMatchObject({ status: 'APPROVED', approvals: 2, appliedFrom: today });

    expect(await price('LAB-FBC')).toMatchObject({ unitPrice: '800.00', basis: 'CASH' });
    expect(await price('CONS-GP', `&payerId=${ctx.ref.payers.SHA}&schemeCode=SHA-INPATIENT`)).toMatchObject({ unitPrice: '1100.00', basis: 'SCHEME' });
    expect(await price('CONS-GP', `&payerId=${ctx.ref.payers.SHA}&schemeCode=SHA-OUTPATIENT`)).toMatchObject({ unitPrice: '1200.00', basis: 'PAYER' });
    expect(await price('CONS-GP', `&payerId=${ctx.ref.payers.AAR}`)).toMatchObject({ unitPrice: '1500.00', basis: 'CASH' });

    const ev = await ctx.prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: id, eventType: TARIFF_PUBLISHED_EVENT } });
    const payload = ev.payload as { change_request: string; effective_from: string; prices: { service_code: string; payer_code: string | null; scheme_code: string | null; unit_price: string }[] };
    expect(payload).toMatchObject({ change_request: view.requestNo, effective_from: today });
    expect(payload.prices.map((p) => `${p.service_code}|${p.payer_code ?? ''}|${p.scheme_code ?? ''}|${p.unit_price}`).sort()).toEqual(['CONS-GP|SHA|SHA-INPATIENT|1100.00', 'CONS-GP|SHA||1200.00', 'CONS-GP|||1500.00', 'LAB-FBC|||800.00']);
    const after = (await http.get(`${T}/changes/${id}`).set(auth(analyst)).expect(200)).body;
    expect(after.publishedAt).toBeTruthy();
    expect(after.approvals.map((a: { name: string }) => a.name)).toEqual(['Dr Grace Committee', 'Peter Committee']);

    // History cannot be rewritten.
    await expect(ctx.prisma.trfChangeRequest.update({ where: { id }, data: { title: 'Changed' } })).rejects.toThrow(/FT_TARIFF_HISTORY_IMMUTABLE/);
    const p = await ctx.prisma.trfPrice.findFirstOrThrow({ where: { changeRequestId: id } });
    await expect(ctx.prisma.trfPrice.delete({ where: { id: p.id } })).rejects.toThrow(/FT_TARIFF_HISTORY_IMMUTABLE/);
  });

  it('a future price applies only from its date; a rejection is final; the requester can withdraw', async () => {
    const id = await change('FBC increase', plus(10));
    await http.post(`${T}/changes/${id}/lines`).set(auth(mgr)).send({ serviceId: svc['LAB-FBC'], proposedPrice: '900' }).expect(201);
    expect((await http.get(`${T}/changes/${id}`).set(auth(mgr)).expect(200)).body.lines[0]).toMatchObject({ currentPrice: '800.00', change: '100.00', changePct: '12.50' });
    expect(await approveBoth(id)).toMatchObject({ status: 'APPROVED', appliedFrom: plus(10) });
    expect((await price('LAB-FBC')).unitPrice).toBe('800.00');
    expect((await price('LAB-FBC', `&date=${plus(10)}`)).unitPrice).toBe('900.00');
    const list = (await http.get(`${T}/services?companyId=${cid()}`).set(auth(analyst)).expect(200)).body.services;
    expect(list.find((s: { code: string }) => s.code === 'LAB-FBC').next).toMatchObject({ effectiveFrom: plus(10), unitPrice: '900.00' });

    const rej = await change('X-ray price');
    await http.post(`${T}/changes/${rej}/lines`).set(auth(mgr)).send({ serviceId: svc['XR-CHEST'], proposedPrice: '50' }).expect(201);
    await http.post(`${T}/changes/${rej}/submit`).set(auth(mgr)).expect(200);
    await http.post(`${T}/changes/${rej}/decide`).set(auth(member1)).send({ decision: 'REJECT' }).expect(422);
    expect((await http.post(`${T}/changes/${rej}/decide`).set(auth(member1)).send({ decision: 'REJECT', note: 'Below cost' }).expect(200)).body.status).toBe('REJECTED');
    await http.post(`${T}/changes/${rej}/decide`).set(auth(member2)).send({ decision: 'APPROVE' }).expect(409);
    expect((await price('XR-CHEST')).unitPrice).toBeNull();

    const wd = await change('Withdrawn');
    expect((await http.post(`${T}/changes/${wd}/withdraw`).set(auth(mgr)).send({ note: 'Raised in error' }).expect(200)).body.status).toBe('WITHDRAWN');
    const all = (await http.get(`${T}/changes?companyId=${cid()}`).set(auth(member2)).expect(200)).body.requests;
    expect(all.map((r: { status: string }) => r.status).sort()).toEqual(['APPROVED', 'APPROVED', 'REJECTED', 'WITHDRAWN']);
  });

  it('flags billed prices that differ from the tariff on the day the invoice arrives', async () => {
    const inv = await billed([
      { code: 'LAB-FBC', qty: '1', price: '800.00', amount: '800.00' }, // matches cash (SHA has no FBC price)
      { code: 'CONS-GP', qty: '1', price: '1300.00', amount: '1300.00' }, // SHA price is 1200: above
      { code: 'XR-CHEST', qty: '1', price: '2500.00', amount: '2500.00' }, // no approved price
      { code: 'ECG', qty: '1', price: '900.00', amount: '900.00' }, // not in the chargemaster
      { amount: '100.00' }, // no service code: not checkable
    ]);
    const cash = await billed([{ code: 'CONS-GP', qty: '2', price: '1400.00', amount: '2800.00' }], { debtorType: 'PATIENT' }); // cash 1500: below
    const scheme = await billed([{ code: 'CONS-GP', qty: '1', price: '1100.00', amount: '1100.00' }], { scheme: 'SHA-INPATIENT' }); // matches the scheme

    const x = (await http.get(`${T}/exceptions?companyId=${cid()}`).set(auth(analyst)).expect(200)).body;
    const mine = (no: string) => x.exceptions.filter((e: { invoiceNumber: string }) => e.invoiceNumber === no).map((e: { serviceCode: string; result: string; difference: string | null; lineDifference: string | null }) => `${e.serviceCode}:${e.result}:${e.difference}:${e.lineDifference}`).sort();
    expect(mine(inv.number)).toEqual(['CONS-GP:ABOVE_TARIFF:100.00:100.00', 'ECG:UNKNOWN_SERVICE:null:null', 'XR-CHEST:NO_TARIFF:null:null']);
    expect(mine(cash.number)).toEqual(['CONS-GP:BELOW_TARIFF:-100.00:-200.00']);
    expect(mine(scheme.number)).toEqual([]);
    expect(x.summary).toMatchObject({ open: 4, above: 1, below: 1, noTariff: 2, netDifference: '-100.00' });
    const line = await ctx.prisma.arInvoiceLine.findFirstOrThrow({ where: { invoice: { invoiceNumber: inv.number }, serviceCode: 'CONS-GP' } });
    expect({ q: line.quantity?.toString(), p: line.unitPrice?.toString() }).toEqual({ q: '1', p: '1300' });

    // Billing corrects the invoice: the new version replaces the old one and settles its exceptions.
    await billed([{ code: 'LAB-FBC', qty: '1', price: '800.00', amount: '800.00' }, { code: 'CONS-GP', qty: '1', price: '1200.00', amount: '1200.00' }], { invoice: inv.number, version: 2 });
    const y = (await http.get(`${T}/exceptions?companyId=${cid()}&status=CORRECTED`).set(auth(analyst)).expect(200)).body.exceptions;
    expect(y.filter((e: { invoiceNumber: string }) => e.invoiceNumber === inv.number)).toHaveLength(3);
    expect(y[0].resolution).toBe('Replaced by a later version of the invoice');

    const below = x.exceptions.find((e: { invoiceNumber: string }) => e.invoiceNumber === cash.number);
    await http.post(`${T}/exceptions/${below.id}/resolve`).set(auth(member1)).send({ status: 'ACCEPTED', resolution: 'Approved discount' }).expect(403);
    await http.post(`${T}/exceptions/${below.id}/resolve`).set(auth(analyst)).send({ status: 'ACCEPTED', resolution: 'Staff discount approved by the CEO' }).expect(200);
    await http.post(`${T}/exceptions/${below.id}/resolve`).set(auth(analyst)).send({ status: 'CORRECTED', resolution: 'again' }).expect(409);

    // KPI 6.3: invoices this month with a line billed above or below the tariff.
    const month = fopPeriodFromKey('MONTHLY', today.slice(0, 7));
    const k = await ctx.app.get(FopMetricsService).measure('TARIFF_BILLING_ERRORS', { companyId: cid(), facilityId: null, period: month, today });
    expect(k).toMatchObject({ status: 'COMPUTED', numerator: '2', denominator: '3' });
    expect(k.rows.map((r) => r.ref).sort()).toEqual([cash.number, inv.number].sort());
  });

  it('price tolerance comes from the rules table, maintained by the tariff team and approved by the committee', async () => {
    const r = (await http.post('/api/v1/treasury/rules').set(auth(mgr)).send({ companyId: cid(), key: 'TARIFF_PRICE_TOLERANCE', value: '5', effectiveFrom: today, reason: 'Rounding in CliniTrack' }).expect(201)).body;
    await http.post(`/api/v1/treasury/rules/${r.id}/approve`).set(auth(member1)).expect(200);
    const inv = await billed([{ code: 'LAB-FBC', qty: '1', price: '804.00', amount: '804.00' }, { code: 'LAB-FBC', qty: '1', price: '806.00', amount: '806.00' }]);
    const x = (await http.get(`${T}/exceptions?companyId=${cid()}`).set(auth(analyst)).expect(200)).body.exceptions.filter((e: { invoiceNumber: string }) => e.invoiceNumber === inv.number);
    expect(x.map((e: { billedPrice: string; result: string }) => `${e.billedPrice}:${e.result}`)).toEqual(['806.00:ABOVE_TARIFF']);
  });

  it('lays out departmental reviews, records them, and measures coverage and reviews done (KPIs 6.1 and 6.2)', async () => {
    const first = plus(-20);
    const s = (await http.post(`${T}/reviews/schedules`).set(auth(mgr)).send({ companyId: cid(), departmentCode: 'LAB', name: 'Laboratory', frequency: 'QUARTERLY', firstDue: first, ownerUserId: analyst.id }).expect(201)).body;
    const horizon = `${Number(today.slice(0, 4)) + 1}-12-31`;
    let n = 0;
    for (let x = first; x <= horizon; x = addMonthsIso(first, 3 * ++n));
    expect(s.reviews).toBe(n);
    await http.post(`${T}/reviews/schedules`).set(auth(mgr)).send({ companyId: cid(), departmentCode: 'LAB', name: 'Again', frequency: 'ANNUAL', firstDue: today }).expect(409);
    await http.post(`${T}/reviews/schedules`).set(auth(mgr)).send({ companyId: cid(), departmentCode: 'NOPE', name: 'x', frequency: 'ANNUAL', firstDue: today }).expect(422);
    await http.post(`${T}/reviews/schedules`).set(auth(mgr)).send({ companyId: cid(), departmentCode: 'OPD', name: 'Outpatient', frequency: 'ANNUAL', firstDue: plus(-5) }).expect(201);
    expect((await ctx.app.get(TariffReviewsService).sweep()).made).toBe(0);

    // Early in January the two first reviews fall in different years: read each schedule in its own year.
    const year = first.slice(0, 4);
    const lists = async () => Promise.all([...new Set([year, plus(-5).slice(0, 4)])].map(async (y) => (await http.get(`${T}/reviews?companyId=${cid()}&year=${y}`).set(auth(member1)).expect(200)).body));
    const sched = (ls: { schedules: { departmentCode: string; reviews: { dueDate: string }[] }[] }[], dept: string, due: string) =>
      ls.flatMap((l) => l.schedules).filter((x) => x.departmentCode === dept).find((x) => x.reviews.some((r) => r.dueDate === due)) as unknown as { owner: { name: string }; reviews: { id: string; dueDate: string; state: string; requests: unknown[] }[] };
    const ls1 = await lists();
    const lab = sched(ls1, 'LAB', first);
    const opd = sched(ls1, 'OPD', plus(-5));
    expect(lab.reviews[0]).toMatchObject({ dueDate: first, state: 'OVERDUE' });
    expect(lab.owner.name).toBe('Felix Financial Analyst');

    // Completing as CHANGE_REQUESTED needs a change request raised from the review.
    await http.post(`${T}/reviews/${lab.reviews[0].id}/complete`).set(auth(mgr)).send({ outcome: 'CHANGE_REQUESTED' }).expect(422);
    await http.post(`${T}/changes`).set(auth(mgr)).send({ companyId: cid(), title: 'Lab review', reason: 'Quarterly review', effectiveFrom: plus(30), reviewId: lab.reviews[0].id }).expect(201);
    expect((await http.post(`${T}/reviews/${lab.reviews[0].id}/complete`).set(auth(mgr)).send({ outcome: 'CHANGE_REQUESTED', notes: 'Reagent costs up' }).expect(200)).body.state).toBe('DONE_LATE');
    await http.post(`${T}/reviews/${opd.reviews[0].id}/complete`).set(auth(mgr)).send({ outcome: 'NO_CHANGE', completedOn: plus(-6) }).expect(200);
    const done = await ctx.prisma.trfReview.findUniqueOrThrow({ where: { id: opd.reviews[0].id } });
    await expect(ctx.prisma.trfReview.delete({ where: { id: done.id } })).rejects.toThrow(/FT_TARIFF_HISTORY_IMMUTABLE/);

    const ls2 = await lists();
    const sum = (k: 'dueSoFar' | 'done' | 'onTime' | 'overdue') => ls2.reduce((a, l) => a + l.summary[k], 0);
    expect({ dueSoFar: sum('dueSoFar'), done: sum('done'), onTime: sum('onTime'), overdue: sum('overdue') }).toEqual({ dueSoFar: 2, done: 2, onTime: 1, overdue: 0 });
    expect(sched(ls2, 'LAB', first).reviews[0].requests).toHaveLength(1);

    const fop = ctx.app.get(FopMetricsService);
    const yearPeriod = { key: 'last-30-days', start: plus(-30), end: plus(300), frequency: 'ANNUAL' } as unknown as ReturnType<typeof fopPeriodFromKey>;
    const reviews = await fop.measure('TARIFF_REVIEWS_DONE', { companyId: cid(), facilityId: null, period: yearPeriod, today });
    expect(reviews).toMatchObject({ status: 'COMPUTED', numerator: '2', denominator: '2', value: '100.00' });
    const cover = await fop.measure('TARIFF_COVERAGE', { companyId: cid(), facilityId: null, period: { ...yearPeriod, end: today }, today });
    // CONS-GP and LAB-FBC are priced; MAT-NVD and XR-CHEST are not.
    expect(cover).toMatchObject({ status: 'COMPUTED', numerator: '2', denominator: '4', value: '50.00' });
    expect(cover.rows.filter((r) => !r.ok).map((r) => r.ref)).toEqual(['MAT-NVD', 'XR-CHEST']);
  });

  it('builds the two tariff pack sections', async () => {
    const pack = await ctx.app.get(PacksService).buildPack(ctx.authUser(ctx.ref.users.controller), {
      companyId: cid(), sections: ['TARIFF_EXCEPTIONS', 'TARIFF_REVIEWS'], asOf: today, from: `${today.slice(0, 7)}-01`, to: today, name: 'Tariff',
    });
    const [ex, rv] = pack.sections;
    expect(ex.unavailable).toBeUndefined();
    expect(ex.tables[0].rows.length).toBeGreaterThanOrEqual(5);
    expect(rv.tables[1].rows.map((r) => r.requestNo)).toHaveLength(1); // the future FBC increase
    const denied = await ctx.app.get(PacksService).buildPack(ctx.authUser(ctx.ref.users.treasury), { companyId: cid(), sections: ['TARIFF_EXCEPTIONS'], asOf: today, from: today, to: today, name: 'x' });
    expect(denied.sections[0].unavailable).toMatch(/access/);
  });
});
