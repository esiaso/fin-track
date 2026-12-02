import request from 'supertest';
import { randomUUID } from 'crypto';
import { businessDaysAfter } from '@fintrack/shared';
import { createTestApp, invoiceEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';
import { FopService } from '../src/fop/fop.service';
import { PacksService } from '../src/reports/packs.service';
import { SYSTEM_ACTOR_ID } from '../src/common/system-actor';

/**
 * Finance operations KPI register (Increment 21): catalogue, owners who must hold the owner role, targets approved by
 * a second person, computed results with drill-down, visibility, freezing (frozen results never change) and the pack section.
 */
describe('Finance operations KPI register', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  let fop: FopService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const K = `F${randomUUID().slice(0, 4).toUpperCase()}`;
  const today = () => new Date().toISOString().slice(0, 10);
  let creditManager: { id: string; roles: { role: string; companyId: string; facilityId: null }[] };
  let kpiOwner: { id: string; roles: { role: string; companyId: string; facilityId: null }[] };

  async function person(role: string, name: string) {
    const user = await ctx.prisma.user.create({ data: { email: `${role.toLowerCase()}.${randomUUID().slice(0, 8)}@demo.fintrack.local`, displayName: name } });
    await ctx.prisma.roleAssignment.create({ data: { userId: user.id, role, companyId: cid(), facilityId: null } });
    return { id: user.id, roles: [{ role, companyId: cid(), facilityId: null }] };
  }
  function envelope(eventType: string, entityType: string, entityId: string, payload: Record<string, unknown>, version = 1) {
    return {
      source_system: 'CLINITRACK', event_type: eventType, source_entity_type: entityType, source_entity_id: entityId, event_id: randomUUID(), source_version: version,
      occurred_at: new Date().toISOString(), facility_id: ctx.ref.facilities.nbo.externalId, correlation_id: `corr-${entityId}`, payload: { company_code: ctx.ref.company.code, ...payload },
    };
  }
  async function deliver(env: Record<string, unknown>) {
    const s = signedEvent(env);
    const r = await http.post('/api/v1/integration/events').set(s.headers).send(s.body);
    if (r.status >= 300) throw new Error(`ingest ${r.status} ${JSON.stringify(r.body)}`);
    expect(await inbox.process(r.body.id)).toBe('PROCESSED');
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
    fop = ctx.app.get(FopService);
    creditManager = await person('CREDIT_CONTROL_MANAGER', 'Rose Credit Control Manager');
    kpiOwner = await person('KPI_OWNER', 'Tom Billing Lead');

    // One AAR claim adjudicated in November 2026: 20,000 claimed, 2,000 rejected.
    const claimed = await ctx.prisma.user.findUniqueOrThrow({ where: { id: u().claimsOfficer.id } });
    await deliver(invoiceEvent(ctx.ref, { invoice: `${K}-B`, date: '2026-11-02', debtorType: 'PRIVATE_INSURER', amounts: ['12000.00', '8000.00'] }));
    await deliver(envelope('clinitrack.claim.submitted', 'claim', `${K}-CLM-B`, { claim_number: `${K}-CLM-B`, payer_code: 'AAR', invoice_number: `${K}-B`, submitted_date: '2026-11-04', submitted_by: claimed.email, lines: [{ line_id: `${K}-B-L1`, amount: '12000.00' }, { line_id: `${K}-B-L2`, amount: '8000.00' }] }));
    await deliver(envelope('clinitrack.claim.adjudicated', 'claim', `${K}-CLM-B`, { claim_number: `${K}-CLM-B`, adjudicated_date: '2026-11-10', lines: [{ line_id: `${K}-B-L1`, approved_amount: '12000.00' }, { line_id: `${K}-B-L2`, approved_amount: '6000.00', rejected_amount: '2000.00', reason_code: 'TARIFF' }] }, 2));
  });
  afterAll(async () => ctx.app.close());

  it('lists the 24 framework KPIs in 8 areas, with owner roles and where the data comes from', async () => {
    const cat = await http.get('/api/v1/fop/catalogue').set(auth(u().controller)).expect(200);
    expect(cat.body.kpis).toHaveLength(24);
    expect(cat.body.areas).toHaveLength(8);
    const dso = cat.body.kpis.find((k: { code: string }) => k.code === 'CREDIT_DSO');
    expect(dso).toMatchObject({ ref: '3.1', ownerRole: 'CREDIT_CONTROL_MANAGER', defaultTarget: '45', source: { status: 'COMPUTED' } });
    expect(cat.body.kpis.filter((k: { source: { status: string } }) => k.source.status === 'COMPUTED')).toHaveLength(24);
    await http.get('/api/v1/fop/catalogue').set(auth(u().maker)).expect(403); // accountants have no fop:read
  });

  it('owners must hold the KPI owner role; a new owner ends the previous one', async () => {
    const bad = await http.post('/api/v1/fop/owners').set(auth(u().controller)).send({ companyId: cid(), kpiCode: 'CREDIT_DSO', userId: u().debtManager.id, effectiveFrom: '2026-11-01' }).expect(422);
    expect(bad.body.message).toMatch(/credit control/i);
    await http.post('/api/v1/fop/owners').set(auth(u().debtManager)).send({ companyId: cid(), kpiCode: 'CREDIT_DSO', userId: creditManager.id, effectiveFrom: '2026-11-01' }).expect(403); // no fop:manage
    const cands = await http.get('/api/v1/fop/owner-candidates').query({ companyId: cid(), kpiCode: 'CREDIT_DSO' }).set(auth(u().controller)).expect(200);
    expect(cands.body.roleLabel).toMatch(/credit control/i);
    expect(cands.body.people.map((c: { id: string }) => c.id)).toEqual([creditManager.id]);
    const first = await http.post('/api/v1/fop/owners').set(auth(u().controller)).send({ companyId: cid(), kpiCode: 'CREDIT_DSO', userId: creditManager.id, effectiveFrom: '2026-11-01' }).expect(201);

    const second = await person('CREDIT_CONTROL_MANAGER', 'Sam Credit Control Manager');
    await http.post('/api/v1/fop/owners').set(auth(u().controller)).send({ companyId: cid(), kpiCode: 'CREDIT_DSO', userId: second.id, effectiveFrom: '2026-11-01' }).expect(409); // same start date
    await http.post('/api/v1/fop/owners').set(auth(u().controller)).send({ companyId: cid(), kpiCode: 'CREDIT_DSO', userId: second.id, effectiveFrom: '2027-01-01' }).expect(201);
    const prev = await ctx.prisma.fopOwner.findUniqueOrThrow({ where: { id: first.body.id } });
    expect(prev.effectiveTo?.toISOString().slice(0, 10)).toBe('2026-12-31');

    // Company-wide KPIs cannot be owned per facility
    await http.post('/api/v1/fop/owners').set(auth(u().controller)).send({ companyId: cid(), facilityId: ctx.ref.facilities.nbo.id, kpiCode: 'GL_CLOSE_DAYS', userId: u().controller.id, effectiveFrom: '2026-11-01' }).expect(422);
    await http.post('/api/v1/fop/owners').set(auth(u().controller)).send({ companyId: cid(), kpiCode: 'BILL_ERROR_RATE', userId: kpiOwner.id, effectiveFrom: '2026-11-01' }).expect(201);
  });

  it('targets: proposed by one person, approved by another; a reason is needed to reject', async () => {
    const t = await http.post('/api/v1/fop/targets').set(auth(u().controller)).send({ companyId: cid(), kpiCode: 'CLAIM_REJECTION_RATE', target: '3', amber: '2', effectiveFrom: '2026-11-01' }).expect(201);
    expect(t.body.status).toBe('DRAFT');
    await http.post('/api/v1/fop/targets').set(auth(u().controller)).send({ companyId: cid(), kpiCode: 'CLAIM_FIRST_PASS', target: '120', amber: '5', effectiveFrom: '2026-11-01' }).expect(422); // over 100%
    await http.post('/api/v1/fop/targets').set(auth(u().claimsManager)).send({ companyId: cid(), kpiCode: 'CLAIM_FIRST_PASS', target: '95', amber: '5', effectiveFrom: '2026-11-01' }).expect(403);

    const own = await http.post(`/api/v1/fop/targets/${t.body.id}/approve`).set(auth(u().controller)).send({}).expect(403);
    expect(own.body.code).toBe('SOD_VIOLATION');
    await http.post(`/api/v1/fop/targets/${t.body.id}/reject`).set(auth(u().checker)).send({}).expect(422);
    await http.post(`/api/v1/fop/targets/${t.body.id}/approve`).set(auth(u().checker)).send({ note: 'Agreed at finance committee' }).expect(200);
    await http.post(`/api/v1/fop/targets/${t.body.id}/approve`).set(auth(u().checker)).send({}).expect(409);

    // Defaults for the rest; a revised approved target for the same date supersedes the old one
    const defs = await http.post('/api/v1/fop/targets/defaults').set(auth(u().controller)).send({ companyId: cid(), effectiveFrom: '2026-11-01' }).expect(201);
    expect(defs.body).toEqual({ proposed: 23, skipped: 1 });
    const revised = await http.post('/api/v1/fop/targets').set(auth(u().controller)).send({ companyId: cid(), kpiCode: 'CLAIM_REJECTION_RATE', target: '4', amber: '2', effectiveFrom: '2026-11-01' }).expect(201);
    await http.post(`/api/v1/fop/targets/${revised.body.id}/reject`).set(auth(u().checker)).send({ note: 'Keep 3%' }).expect(200);
    expect((await ctx.prisma.fopTarget.findUniqueOrThrow({ where: { id: t.body.id } })).status).toBe('APPROVED');
    const fp = await ctx.prisma.fopTarget.findFirstOrThrow({ where: { companyId: cid(), kpiCode: 'CLAIM_FIRST_PASS', status: 'DRAFT' } });
    await http.post(`/api/v1/fop/targets/${fp.id}/approve`).set(auth(u().checker)).send({}).expect(200);
  });

  it('computes claim KPIs from adjudicated claims, with the claims behind them', async () => {
    const rej = await http.get('/api/v1/fop/kpis/CLAIM_REJECTION_RATE').query({ companyId: cid(), period: '2026-11' }).set(auth(u().claimsManager)).expect(200);
    expect(rej.body.result).toMatchObject({ status: 'COMPUTED', numerator: '2000.0000', denominator: '20000.0000', target: '3', amber: '2', rag: 'RED', frozen: false });
    expect(Number(rej.body.result.value)).toBe(10);
    expect(rej.body.result.rows[0]).toMatchObject({ ref: `${K}-CLM-B`, ok: false });

    const fp = await http.get('/api/v1/fop/kpis/CLAIM_FIRST_PASS').query({ companyId: cid(), frequency: 'MONTHLY', period: '2026-11' }).set(auth(u().claimsManager)).expect(200);
    expect(fp.body.result).toMatchObject({ status: 'COMPUTED', numerator: '0', denominator: '1', rag: 'RED' });

    // DSO: the only billing in the 365 days is still open, so 365 days; the open item is listed
    const dso = await http.get('/api/v1/fop/kpis/CREDIT_DSO').query({ companyId: cid(), period: '2026-11' }).set(auth(creditManager)).expect(200);
    expect(dso.body.result).toMatchObject({ status: 'COMPUTED', numerator: '20000.0000', denominator: '20000.0000', ownerName: 'Rose Credit Control Manager' });
    expect(Number(dso.body.result.value)).toBe(365);
    expect(dso.body.result.rows.reduce((a: number, r: { value: string }) => a + Number(r.value), 0)).toBe(20000);
    expect(dso.body.result.rows[0].ref).toContain(`${K}-B`);

    // Nothing adjudicated in October: no data rather than zero
    const oct = await http.get('/api/v1/fop/kpis/CLAIM_REJECTION_RATE').query({ companyId: cid(), period: '2026-10' }).set(auth(u().claimsManager)).expect(200);
    expect(oct.body.result).toMatchObject({ status: 'NO_DATA', value: null, rag: 'NO_DATA' });

    await http.get('/api/v1/fop/kpis/CLAIM_REJECTION_RATE').query({ companyId: cid(), period: '2026-W48' }).set(auth(u().claimsManager)).expect(422); // monthly KPI
    await http.get('/api/v1/fop/kpis/GL_CLOSE_DAYS').query({ companyId: cid(), facilityId: ctx.ref.facilities.nbo.id }).set(auth(u().controller)).expect(422); // company-wide only
  });

  it('every computed KPI runs for each of its frequencies, company-wide and per facility', async () => {
    const cat = (await http.get('/api/v1/fop/catalogue').set(auth(u().controller)).expect(200)).body.kpis as { code: string; frequencies: string[]; facilityScoped: boolean; source: { status: string } }[];
    for (const k of cat.filter((x) => x.source.status === 'COMPUTED')) {
      for (const frequency of k.frequencies) {
        const r = await http.get(`/api/v1/fop/kpis/${k.code}`).query({ companyId: cid(), frequency }).set(auth(u().controller));
        expect([k.code, frequency, r.status]).toEqual([k.code, frequency, 200]);
        expect(['COMPUTED', 'NO_DATA']).toContain(r.body.result.status);
        if (k.facilityScoped) await http.get(`/api/v1/fop/kpis/${k.code}`).query({ companyId: cid(), frequency, facilityId: ctx.ref.facilities.ksm.id }).set(auth(u().controller)).expect(200);
      }
    }
  });

  it('measures close days from the period end to the soft close (or today while still open)', async () => {
    const r = await http.get('/api/v1/fop/kpis/GL_CLOSE_DAYS').query({ companyId: cid(), period: '2026-11' }).set(auth(u().controller)).expect(200);
    expect(r.body.result.status).toBe('COMPUTED');
    expect(Number(r.body.result.value)).toBe(businessDaysAfter('2026-11-30', today()));
  });

  it('shows no data for a feed that has not arrived yet, naming the source', async () => {
    const reg = await http.get('/api/v1/fop/register').query({ companyId: cid() }).set(auth(u().controller)).expect(200);
    expect(reg.body.kpis).toHaveLength(24);
    const bc = reg.body.kpis.find((k: { definition: { code: string } }) => k.definition.code === 'BILL_COMPLETENESS');
    expect(bc.current).toMatchObject({ rag: 'NO_DATA' });
    expect(bc.current.status).not.toBe('AWAITING');
    expect(bc.current.note).toMatch(/CliniTrack/);
    const dso = reg.body.kpis.find((k: { definition: { code: string } }) => k.definition.code === 'CREDIT_DSO');
    expect(dso.owner).toMatchObject({ userId: creditManager.id, name: 'Rose Credit Control Manager' });
  });

  it('people see only the KPIs they own or whose module they can read', async () => {
    const mine = await http.get('/api/v1/fop/register').query({ companyId: cid() }).set(auth(kpiOwner)).expect(200);
    expect(mine.body.kpis.map((k: { definition: { code: string } }) => k.definition.code)).toEqual(['BILL_ERROR_RATE']);
    await http.get('/api/v1/fop/kpis/CREDIT_DSO').query({ companyId: cid() }).set(auth(kpiOwner)).expect(403);
    await http.get('/api/v1/fop/kpis/BILL_ERROR_RATE').query({ companyId: cid() }).set(auth(kpiOwner)).expect(200);

    const all = await http.get('/api/v1/fop/register').query({ companyId: cid() }).set(auth(u().auditor)).expect(200);
    expect(all.body.kpis).toHaveLength(24);
  });

  it('freezes ended periods once past their grace days; frozen results never change', async () => {
    // As at 5 December the November month is still in its 10-day grace period, so only earlier months freeze.
    await fop.freezeCompany(SYSTEM_ACTOR_ID, cid(), '2026-12-05', 1);
    expect(await ctx.prisma.fopResult.count({ where: { companyId: cid(), kpiCode: 'CLAIM_REJECTION_RATE', periodKey: '2026-11' } })).toBe(0);

    const first = await fop.freezeCompany(SYSTEM_ACTOR_ID, cid(), '2026-12-15', 1);
    expect(first.frozen).toBeGreaterThan(0);
    const again = await fop.freezeCompany(SYSTEM_ACTOR_ID, cid(), '2026-12-15', 1);
    expect(again.frozen).toBe(0); // idempotent

    const row = await ctx.prisma.fopResult.findFirstOrThrow({ where: { companyId: cid(), scopeKey: 'ALL', kpiCode: 'CLAIM_REJECTION_RATE', frequency: 'MONTHLY', periodKey: '2026-11' } });
    expect(row).toMatchObject({ status: 'COMPUTED', rag: 'RED', frozenBy: SYSTEM_ACTOR_ID });
    expect(row.target?.toString()).toBe('3');
    // Per-facility results for facility-scoped KPIs
    expect(await ctx.prisma.fopResult.count({ where: { companyId: cid(), scopeKey: ctx.ref.facilities.nbo.id, kpiCode: 'CLAIM_REJECTION_RATE', periodKey: '2026-11' } })).toBe(1);
    expect(await ctx.prisma.fopResult.count({ where: { companyId: cid(), scopeKey: { not: 'ALL' }, kpiCode: 'GL_CLOSE_DAYS' } })).toBe(0);
    // No approved target yet (3.1's default is still a draft): the result stays live rather than freezing as "no target"
    expect(await ctx.prisma.fopResult.count({ where: { companyId: cid(), kpiCode: 'CREDIT_DSO' } })).toBe(0);

    await expect(ctx.prisma.fopResult.update({ where: { id: row.id }, data: { value: '0' } })).rejects.toThrow(/FT_FOP_RESULT_FROZEN/);
    await expect(ctx.prisma.fopResult.delete({ where: { id: row.id } })).rejects.toThrow(/FT_FOP_RESULT_FROZEN/);

    // A later target change does not alter the frozen result
    const t = await http.post('/api/v1/fop/targets').set(auth(u().controller)).send({ companyId: cid(), kpiCode: 'CLAIM_REJECTION_RATE', target: '15', amber: '2', effectiveFrom: '2026-11-01' }).expect(201);
    await http.post(`/api/v1/fop/targets/${t.body.id}/approve`).set(auth(u().checker)).send({}).expect(200);
    const d = await http.get('/api/v1/fop/kpis/CLAIM_REJECTION_RATE').query({ companyId: cid(), period: '2026-11' }).set(auth(u().controller)).expect(200);
    expect(d.body.result).toMatchObject({ frozen: true, target: '3', rag: 'RED' });
    expect(d.body.result.rows[0].ref).toBe(`${K}-CLM-B`);
    expect(d.body.history.find((h: { periodKey: string }) => h.periodKey === '2026-11')).toMatchObject({ frozen: true, rag: 'RED' });

    const audit = await ctx.prisma.auditLog.findFirst({ where: { companyId: cid(), action: 'FOP_RESULTS_FROZEN' } });
    expect(audit).not.toBeNull();
    await http.post('/api/v1/fop/freeze').set(auth(u().checker)).send({ companyId: cid() }).expect(403); // approver, not manager
  });

  it('adds a finance operations KPIs section to management packs', async () => {
    const pack = await ctx.app.get(PacksService).buildPack(ctx.authUser(u().controller), { companyId: cid(), sections: ['FOP_KPIS'], asOf: '2026-11-30', from: '2026-11-01', to: '2026-11-30', name: 'FOP' });
    const s = pack.sections[0];
    expect(s.code).toBe('FOP_KPIS');
    expect(s.tables[0].rows).toHaveLength(24);
    expect(s.tables[0].rows.find((r) => r.ref === '2.3')).toMatchObject({ owner: 'Not named' });
  });
});
