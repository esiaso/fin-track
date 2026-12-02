import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp, invoiceEvent, payrollEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';

/**
 * Data feeds (Increment 26): the daily billing summary and unbilled services with root-cause notes, the claims time
 * bar, sign-off, discharge and dispatch times, rejection categories, payroll salary dates and correction values, and
 * SupplyTrack stock-outs, with the framework KPIs they complete (1.1, 1.3, 2.1, 6.3, 7.1, 7.2, 8.3).
 */
describe('Data feeds from CliniTrack, PeopleTrack and SupplyTrack', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const K = `D${randomUUID().slice(0, 4).toUpperCase()}`;
  const SECRET: Record<string, string> = { CLINITRACK: 'clini-test-secret', SUPPLYTRACK: 'supply-test-secret', PEOPLETRACK: 'people-test-secret' };

  function envelope(system: string, eventType: string, entityType: string, entityId: string, payload: Record<string, unknown>, version = 1, facility: 'nbo' | 'ksm' = 'nbo') {
    return {
      source_system: system, event_type: eventType, source_entity_type: entityType, source_entity_id: entityId, event_id: randomUUID(), source_version: version,
      occurred_at: new Date().toISOString(), facility_id: ctx.ref.facilities[facility].externalId, correlation_id: `corr-${entityId}`, payload: { company_code: ctx.ref.company.code, ...payload },
    };
  }
  async function deliver(env: { source_system: string } & Record<string, unknown>) {
    const s = signedEvent(env, SECRET[env.source_system]);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    const status = await inbox.process(r.body.id);
    const ev = await ctx.prisma.inboxEvent.findUniqueOrThrow({ where: { id: r.body.id } });
    return { status, error: ev.lastError };
  }
  const day = (date: string, departments: Record<string, unknown>[], unbilled: Record<string, unknown>[], version = 1) =>
    envelope('CLINITRACK', 'clinitrack.billing.daily_summary', 'billing_day', `${K}-NBO-${date}`, { business_date: date, currency: 'KES', departments, unbilled }, version);
  const dept = (code: string, rendered: number, billed: number, rv: string, bv: string) => ({ department_code: code, rendered_count: rendered, billed_count: billed, rendered_value: rv, billed_value: bv });
  const item = (ref: string, dep: string, renderedAt: string, value: string) => ({ item_ref: `${K}-${ref}`, department_code: dep, description: `${ref} service`, rendered_at: renderedAt, value });
  const kpi = (code: string, period = '2026-11') => http.get(`/api/v1/fop/kpis/${code}`).query({ companyId: cid(), frequency: 'MONTHLY', period }).set(auth(u().controller)).expect(200).then((r) => r.body.result);

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
  });
  afterAll(async () => ctx.app.close());

  it('keeps the daily rendered-versus-billed totals and the unbilled services, clearing those billed later', async () => {
    expect(await deliver(day('2026-11-27', [dept('LAB', 100, 98, '50000', '49000'), dept('OPD', 40, 40, '60000', '60000')], [item('A', 'LAB', '2026-11-27T09:00:00+03:00', '500'), item('B', 'LAB', '2026-11-27T11:00:00+03:00', '500')]))).toMatchObject({ status: 'PROCESSED' });
    expect(await deliver(day('2026-11-28', [dept('LAB', 100, 99, '50000', '49500'), dept('PHARM', 60, 58, '30000', '29000')], [item('B', 'LAB', '2026-11-27T11:00:00+03:00', '500'), item('C', 'PHARM', '2026-11-28T15:00:00+03:00', '1000'), item('D', 'PHARM', '2026-11-28T16:00:00+03:00', '1000')]))).toMatchObject({ status: 'PROCESSED' });
    // A late copy of the 27th changes its totals but not the items.
    expect(await deliver(day('2026-11-27', [dept('LAB', 100, 98, '50000', '49000'), dept('OPD', 40, 39, '60000', '59000')], [item('A', 'LAB', '2026-11-27T09:00:00+03:00', '500')], 2))).toMatchObject({ status: 'PROCESSED' });
    // Bad data goes to the dead-letter queue.
    expect(await deliver(day('2026-11-29', [dept('LAB', 1, 1, '1', '1'), dept('LAB', 1, 1, '1', '1')], []))).toMatchObject({ status: 'DEAD_LETTER' });

    const r = (await http.get('/api/v1/feeds/unbilled').query({ companyId: cid(), from: '2026-11-01', to: '2026-11-30', status: 'ALL' }).set(auth(u().arOfficer)).expect(200)).body;
    expect(r.summary).toMatchObject({ rendered: 300, billed: 294, completeness: '98.00', renderedValue: '190000.00', billedValue: '186500.00', gap: '3500.00', openItems: 3, clearedInRange: 1 });
    expect(r.canNote).toBe(true);
    expect(r.departments.map((x: { code: string; completeness: string }) => `${x.code}:${x.completeness}`)).toEqual(['PHARM:96.67', 'OPD:97.50', 'LAB:98.50']);
    const byRef = new Map(r.items.map((i: { itemRef: string }) => [i.itemRef, i]));
    expect(byRef.get(`${K}-A`)).toMatchObject({ status: 'CLEARED', clearedOn: '2026-11-28' });
    expect(byRef.get(`${K}-B`)).toMatchObject({ status: 'OPEN', firstSeenOn: '2026-11-27', lastSeenOn: '2026-11-28', needsNote: true });
  });

  it('needs a root cause on unbilled services past the note age, recorded by billing', async () => {
    const r = (await http.get('/api/v1/feeds/unbilled').query({ companyId: cid() }).set(auth(u().arOfficer)).expect(200)).body;
    expect(r.noteAfterDays).toBe(2);
    const b = r.items.find((i: { itemRef: string }) => i.itemRef === `${K}-B`);
    expect(r.summary.needingNote).toBeGreaterThanOrEqual(1);
    await http.post(`/api/v1/feeds/unbilled/${b.id}/note`).set(auth(u().claimsOfficer)).send({ rootCause: 'CHARGE_NOT_CAPTURED', note: 'Lab forgot to post the charge' }).expect(403);
    expect((await http.post(`/api/v1/feeds/unbilled/${b.id}/note`).set(auth(u().arOfficer)).send({ rootCause: 'GUESS', note: 'Lab forgot to post the charge' }).expect(400)).body).toBeDefined();
    await http.post(`/api/v1/feeds/unbilled/${b.id}/note`).set(auth(u().arOfficer)).send({ rootCause: 'CHARGE_NOT_CAPTURED', note: 'Lab forgot to post the charge; posting today' }).expect(201);
    const after = (await http.get('/api/v1/feeds/unbilled').query({ companyId: cid() }).set(auth(u().arOfficer)).expect(200)).body;
    expect(after.items.find((i: { itemRef: string }) => i.itemRef === `${K}-B`)).toMatchObject({ needsNote: false, rootCause: 'CHARGE_NOT_CAPTURED', notedBy: 'Hassan AR Officer' });
    const audit = await ctx.prisma.auditLog.findFirst({ where: { action: 'UNBILLED_ROOT_CAUSE_NOTED', entityId: b.id } });
    expect(audit).toBeTruthy();
  });

  it('computes billing completeness (1.1) from the daily summaries', async () => {
    const m = await kpi('BILL_COMPLETENESS');
    expect(m).toMatchObject({ status: 'COMPUTED', numerator: '294', denominator: '300', value: '98.00' });
    expect(m.rows[0]).toMatchObject({ ref: 'PHARM', ok: false });
    const d = (await http.get('/api/v1/fop/kpis/BILL_COMPLETENESS').query({ companyId: cid(), frequency: 'DAILY', period: '2026-11-28' }).set(auth(u().controller)).expect(200)).body.result;
    expect(d).toMatchObject({ numerator: '157', denominator: '160' });
  });

  it('measures sign-off to invoice (1.3), discharge to dispatch (2.1) and price-mismatch rejections (6.3)', async () => {
    const inv = (n: string, signoff?: string, finalized?: string) => {
      const env = invoiceEvent(ctx.ref, { invoice: `${K}-${n}`, date: '2026-11-20', debtorType: 'PRIVATE_INSURER', amounts: ['10000.00', '5000.00'] });
      Object.assign(env.payload, signoff ? { clinical_signoff_at: signoff } : {}, finalized ? { finalized_at: finalized } : {});
      return env;
    };
    expect(await deliver(inv('I1', '2026-11-20T08:00:00+03:00', '2026-11-20T09:30:00+03:00'))).toMatchObject({ status: 'PROCESSED' });
    expect(await deliver(inv('I2', '2026-11-20T08:00:00+03:00', '2026-11-20T12:30:00+03:00'))).toMatchObject({ status: 'PROCESSED' });
    expect(await deliver(inv('I3', undefined, '2026-11-21T10:00:00+03:00'))).toMatchObject({ status: 'PROCESSED' });
    const t13 = await kpi('BILL_SERVICE_TO_INVOICE');
    expect(t13).toMatchObject({ status: 'COMPUTED', numerator: '6.00', denominator: '2', value: '3.00', counts: { finalised: 3, withSignOff: 2, withoutSignOff: 1 } });
    expect(t13.rows[0]).toMatchObject({ ref: `${K}-I2`, value: '4.50', ok: false });

    const claim = (n: string, inv: string, extra: Record<string, unknown>, version = 1) =>
      envelope('CLINITRACK', 'clinitrack.claim.submitted', 'claim', `${K}-${n}`, { claim_number: `${K}-${n}`, payer_code: 'AAR', invoice_number: `${K}-${inv}`, submitted_date: '2026-11-22', lines: [{ line_id: `${K}-${inv}-L1`, amount: '10000.00' }, { line_id: `${K}-${inv}-L2`, amount: '5000.00' }], ...extra }, version);
    expect(await deliver(claim('C1', 'I1', { discharge_at: '2026-11-21T10:00:00+03:00', dispatched_at: '2026-11-22T10:00:00+03:00' }))).toMatchObject({ status: 'PROCESSED' });
    expect(await deliver(claim('C2', 'I2', { discharge_at: '2026-11-22T10:00:00+03:00', dispatched_at: '2026-11-22T08:00:00+03:00' }))).toMatchObject({ status: 'DEAD_LETTER' });
    expect(await deliver(claim('C3', 'I2', { discharge_at: '2026-11-22T06:00:00+03:00', dispatched_at: '2026-11-22T18:00:00+03:00' }))).toMatchObject({ status: 'PROCESSED' });
    const t21 = await kpi('CLAIM_TURNAROUND');
    expect(t21).toMatchObject({ status: 'COMPUTED', numerator: '36.00', denominator: '2', value: '18.00' });
    expect(t21.rows[0]).toMatchObject({ ref: `${K}-C1`, label: 'AAR', value: '24.00', ok: true });

    // The payer rejects part of C3 for a price mismatch; a resubmission keeps the first dispatch time.
    expect(await deliver(envelope('CLINITRACK', 'clinitrack.claim.adjudicated', 'claim', `${K}-C3`, { claim_number: `${K}-C3`, adjudicated_date: '2026-11-25', lines: [{ line_id: `${K}-I2-L1`, approved_amount: '9000.00', rejected_amount: '1000.00', reason_code: 'P01', rejection_category: 'PRICE_MISMATCH' }, { line_id: `${K}-I2-L2`, approved_amount: '5000.00' }] }, 2))).toMatchObject({ status: 'PROCESSED' });
    const line = await ctx.prisma.claimLine.findFirstOrThrow({ where: { claim: { claimNumber: `${K}-C3` }, rejectedAmount: { gt: 0 } } });
    expect(line.rejectionCategory).toBe('PRICE_MISMATCH');
    const t63 = await kpi('TARIFF_BILLING_ERRORS');
    expect(t63).toMatchObject({ status: 'COMPUTED', numerator: '1', denominator: '3', counts: { withPriceRejection: 1, withPriceDifference: 0 } });
    expect(t63.rows[0].note).toContain('rejected for a price mismatch');
    expect(await deliver(claim('C3', 'I2', { submitted_date: '2026-11-26', discharge_at: '2026-11-22T06:00:00+03:00', dispatched_at: '2026-11-26T09:00:00+03:00' }, 3))).toMatchObject({ status: 'PROCESSED' });
    const c3 = await ctx.prisma.claim.findFirstOrThrow({ where: { claimNumber: `${K}-C3` }, include: { lines: true } });
    expect(c3.dispatchedAt?.toISOString()).toBe('2026-11-22T15:00:00.000Z');
    expect(c3.lines.every((l) => l.rejectionCategory === null)).toBe(true);
  });

  it('lists unclaimed payer invoices nearing or past the payer\'s submission window', async () => {
    await http.post('/api/v1/ar/payers').set(auth(u().controller)).send({ companyId: cid(), code: 'KPC', name: 'Kenya Pipeline Corporate', type: 'CORPORATE', creditTermsDays: 30, submissionWindowDays: 30 }).expect(201);
    const kpc = (n: string, date: string) => invoiceEvent(ctx.ref, { invoice: `${K}-${n}`, date, debtorType: 'CORPORATE', amounts: ['4000.00'] });
    expect(await deliver(kpc('T1', '2026-10-01'))).toMatchObject({ status: 'PROCESSED' }); // deadline 31 Oct: past
    expect(await deliver(kpc('T2', '2026-10-28'))).toMatchObject({ status: 'PROCESSED' }); // deadline 27 Nov: 4 days left
    expect(await deliver(kpc('T3', '2026-11-20'))).toMatchObject({ status: 'PROCESSED' }); // deadline 20 Dec: fine
    const r = (await http.get('/api/v1/feeds/time-bar').query({ companyId: cid(), asOf: '2026-11-23' }).set(auth(u().claimsOfficer)).expect(200)).body;
    expect(r.warnDays).toBe(7);
    const mine = r.invoices.filter((i: { invoiceNumber: string }) => i.invoiceNumber.startsWith(K));
    expect(mine.map((i: { invoiceNumber: string; state: string; daysLeft: number }) => `${i.invoiceNumber.slice(K.length + 1)}:${i.state}:${i.daysLeft}`)).toEqual(['T1:PAST:-23', 'T2:NEAR:4']);
    expect(mine[1]).toMatchObject({ deadline: '2026-11-27', unclaimed: '4000.00', payer: { code: 'KPC' } });
    const all = (await http.get('/api/v1/feeds/time-bar').query({ companyId: cid(), asOf: '2026-11-23', all: 'true' }).set(auth(u().claimsOfficer)).expect(200)).body;
    expect(all.invoices.some((i: { invoiceNumber: string }) => i.invoiceNumber === `${K}-T3`)).toBe(true);
    // Once claimed, an invoice leaves the list. AAR has no window, so its invoices are never listed.
    expect(await deliver(envelope('CLINITRACK', 'clinitrack.claim.submitted', 'claim', `${K}-CT2`, { claim_number: `${K}-CT2`, payer_code: 'KPC', invoice_number: `${K}-T2`, submitted_date: '2026-11-23', lines: [{ line_id: `${K}-T2-L1`, amount: '4000.00' }] }))).toMatchObject({ status: 'PROCESSED' });
    const after = (await http.get('/api/v1/feeds/time-bar').query({ companyId: cid(), asOf: '2026-11-23' }).set(auth(u().claimsOfficer)).expect(200)).body;
    expect(after.invoices.map((i: { invoiceNumber: string }) => i.invoiceNumber)).not.toContain(`${K}-T2`);
    expect(after.invoices.every((i: { payer: { code: string } }) => i.payer.code !== 'AAR')).toBe(true);
    await http.get('/api/v1/feeds/time-bar').query({ companyId: cid() }).set(auth(u().apOfficer)).expect(403);
  });

  it('uses PeopleTrack\'s salary date (7.2) and correction values (7.1)', async () => {
    const reg = payrollEvent(ctx.ref, { batchRef: `${K}-PAY-OCT`, period: '2026-10', payDate: '2026-11-02' });
    Object.assign(reg.payload, { salary_date: '2026-10-28', correction_value: '1500.00' });
    expect(await deliver(reg)).toMatchObject({ status: 'PROCESSED' });
    // Adjustments apply to a posted batch.
    const posted = await ctx.prisma.payrollBatch.findFirstOrThrow({ where: { companyId: cid(), batchRef: `${K}-PAY-OCT` } });
    await http.post(`/api/v1/payroll/batches/${posted.id}/approve`).set(auth(u().checker)).expect(200);
    const adj = payrollEvent(ctx.ref, { batchRef: `${K}-ADJ-OCT`, period: '2026-10', payDate: '2026-11-05', type: 'ADJUSTMENT', adjusts: `${K}-PAY-OCT`, employees: [{ ref: `EMP-${K}-PAY-OCT-1`, lines: [{ component: 'BASIC', amount: '2000.00' }, { component: 'HOUSE', amount: '-2000.00' }] }] });
    Object.assign(adj.payload, { correction_value: '4000.00' });
    const ra = await deliver(adj);
    expect(ra.error ?? '').toBe('');
    expect(ra).toMatchObject({ status: 'PROCESSED' });
    const acc = await kpi('PAYROLL_ACCURACY', '2026-10');
    const batch = await ctx.prisma.payrollBatch.findFirstOrThrow({ where: { batchRef: `${K}-PAY-OCT` } });
    expect(acc).toMatchObject({ status: 'COMPUTED', numerator: '5500.0000', denominator: batch.grossTotal.toFixed(4) });
    expect(acc.rows.find((r: { ref: string }) => r.ref === `${K}-ADJ-OCT`).note).toContain('corrections 4000.0000');
    // The salary date is in October, so the batch counts for October, not November (its pay date).
    const oct = await kpi('PAYROLL_ON_TIME', '2026-10');
    expect(oct.rows.map((r: { ref: string }) => r.ref)).toContain(`${K}-PAY-OCT`);
    expect(oct.rows.find((r: { ref: string }) => r.ref === `${K}-PAY-OCT`).note).toContain('salary date 2026-10-28');
    const nov = await kpi('PAYROLL_ON_TIME', '2026-11');
    expect((nov.rows ?? []).map((r: { ref: string }) => r.ref)).not.toContain(`${K}-PAY-OCT`);
  });

  it('computes the stock-out rate (8.3) from SupplyTrack\'s monthly counts', async () => {
    const so = (facility: 'nbo' | 'ksm', requested: number, incidents: number, items: Record<string, unknown>[], version = 1) =>
      envelope('SUPPLYTRACK', 'supplytrack.stock_out.monthly', 'stock_out_month', `${K}-${facility}-2026-11`, { period: '2026-11', requested_items: requested, stock_out_incidents: incidents, items }, version, facility);
    expect(await deliver(so('nbo', 400, 2, [{ item_code: 'AMOX-500', item_name: 'Amoxicillin 500mg', incidents: 2, days_out: 3 }]))).toMatchObject({ status: 'PROCESSED' });
    expect(await deliver(so('ksm', 100, 9, [{ item_code: 'ORS', item_name: 'Oral rehydration salts', incidents: 9 }]))).toMatchObject({ status: 'PROCESSED' });
    expect(await deliver(so('ksm', 100, 3, [{ item_code: 'ORS', item_name: 'Oral rehydration salts', incidents: 3 }], 2))).toMatchObject({ status: 'PROCESSED' });
    expect(await deliver(so('ksm', 10, 11, [], 3))).toMatchObject({ status: 'DEAD_LETTER' });
    const m = await kpi('PROC_STOCK_OUT');
    expect(m).toMatchObject({ status: 'COMPUTED', numerator: '5', denominator: '500', value: '1.00', counts: { facilities: 2, itemsOut: 2 } });
    expect(m.rows[0]).toMatchObject({ ref: 'ORS', value: '3' });
    const ksm = (await http.get('/api/v1/fop/kpis/PROC_STOCK_OUT').query({ companyId: cid(), frequency: 'MONTHLY', period: '2026-11', facilityId: ctx.ref.facilities.ksm.id }).set(auth(u().controller)).expect(200)).body.result;
    expect(ksm).toMatchObject({ numerator: '3', denominator: '100', value: '3.00' });
    const list = (await http.get('/api/v1/feeds/stock-outs').query({ companyId: cid(), year: '2026' }).set(auth(u().controller)).expect(200)).body;
    expect(list.months.map((x: { facility: string; rate: string; version: number }) => `${x.facility.slice(0, 3)}:${x.rate}:${x.version}`).sort()).toEqual(['KSM:3.00:2', 'NBO:0.50:1']);
  });
});
