import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp, invoiceEvent, signedEvent, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';
import { PacksService } from '../src/reports/packs.service';

/**
 * KPIs (targets maker-checker, attribution, payer-delay exclusion, review, publish, appeals), the claim-to-cash
 * funnel, the cash forecast, and management packs (PDF/Excel, access-limited, scheduled once per slot).
 */
describe('KPIs, reporting packs & cash forecast', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const u = () => ctx.ref.users;
  const cid = () => ctx.ref.company.id;
  const P = { from: '2026-11-01', to: '2026-11-30' };
  const cards: Record<string, string> = {};
  const K = `K${randomUUID().slice(0, 4).toUpperCase()}`; // entity ids are unique per source system, so each run gets its own

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
  });
  afterAll(async () => ctx.app.close());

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
  const officerEmail = async () => (await ctx.prisma.user.findUniqueOrThrow({ where: { id: u().claimsOfficer.id } })).email;
  const targetSet = (who: { id: string; roles: unknown[] }, role: string, extra: Record<string, unknown> = {}) =>
    http.post('/api/v1/kpis/target-sets').set(auth(who)).send({ companyId: cid(), role, periodFrom: P.from, periodTo: P.to, ...extra });

  it('ingests claims with the submitting officer, line count and rejection dates', async () => {
    // A: SHA, invoiced in October, claim still with the payer (excluded from collection KPIs)
    await deliver(invoiceEvent(ctx.ref, { invoice: `${K}-A`, date: '2026-10-01', amounts: ['10000.00'] }));
    await deliver(envelope('clinitrack.claim.submitted', 'claim', `${K}-CLM-A`, { claim_number: `${K}-CLM-A`, payer_code: 'SHA', invoice_number: `${K}-A`, submitted_date: '2026-10-05', submitted_by: (await officerEmail()).toUpperCase(), lines: [{ line_id: `${K}-A-L1`, amount: '10000.00' }] }));
    // B: AAR, invoiced and claimed in November, partly rejected
    await deliver(invoiceEvent(ctx.ref, { invoice: `${K}-B`, date: '2026-11-02', debtorType: 'PRIVATE_INSURER', amounts: ['12000.00', '8000.00'] }));
    await deliver(envelope('clinitrack.claim.submitted', 'claim', `${K}-CLM-B`, { claim_number: `${K}-CLM-B`, payer_code: 'AAR', invoice_number: `${K}-B`, submitted_date: '2026-11-04', submitted_by: await officerEmail(), lines: [{ line_id: `${K}-B-L1`, amount: '12000.00' }, { line_id: `${K}-B-L2`, amount: '8000.00' }] }));
    await deliver(envelope('clinitrack.claim.adjudicated', 'claim', `${K}-CLM-B`, { claim_number: `${K}-CLM-B`, adjudicated_date: '2026-11-10', lines: [{ line_id: `${K}-B-L1`, approved_amount: '12000.00' }, { line_id: `${K}-B-L2`, approved_amount: '6000.00', rejected_amount: '2000.00', reason_code: 'TARIFF' }] }, 2));
    // C: corporate, no claim; paid in November
    await deliver(invoiceEvent(ctx.ref, { invoice: `${K}-C`, date: '2026-10-01', debtorType: 'CORPORATE', amounts: ['5000.00'] }));
    await http.post('/api/v1/ar/remittances').set(auth(u().arOfficer)).send({ companyId: cid(), payerId: ctx.ref.payers.KPC, reference: 'KPC-EFT-1', receivedDate: '2026-11-20', currency: 'KES', amount: '5000.00', lines: [{ invoiceNumber: `${K}-C`, amount: '5000.00' }] }).expect(201);

    const a = await ctx.prisma.claim.findFirstOrThrow({ where: { companyId: cid(), claimNumber: `${K}-CLM-A` } });
    expect(a).toMatchObject({ submittedBy: u().claimsOfficer.id, lineCount: 1, adjudicatedAt: null });
    expect(a.firstSubmittedDate.toISOString().slice(0, 10)).toBe('2026-10-05');
    const b = await ctx.prisma.claim.findFirstOrThrow({ where: { companyId: cid(), claimNumber: `${K}-CLM-B` } });
    expect(b.lineCount).toBe(2);
    expect(b.rejectedAt?.toISOString().slice(0, 10)).toBe('2026-11-10');
    expect(b.rejectionResolvedAt).toBeNull();
  });

  it('targets: defaults are proposals; weights must total 100; a second person approves', async () => {
    const cat = await http.get('/api/v1/kpis/catalogue').set(auth(u().debtManager)).expect(200);
    expect(cat.body.kpis.length).toBe(24);
    for (const role of cat.body.roles) expect(cat.body.kpis.filter((k: { role: string }) => k.role === role).reduce((s: number, k: { defaultWeight: number }) => s + k.defaultWeight, 0)).toBe(100);

    await targetSet(u().controller, 'DEBT_OFFICER').expect(403); // no kpi:manage
    const bad = await targetSet(u().debtManager, 'DEBT_OFFICER', { targets: cat.body.kpis.filter((k: { role: string }) => k.role === 'DEBT_OFFICER').map((k: { code: string; defaultTarget: string }) => ({ kpiCode: k.code, target: k.defaultTarget, weight: 10 })) }).expect(422);
    expect(bad.body.code).toBe('WEIGHTS_NOT_100');

    // Nothing scores against an unapproved set
    const draft = await targetSet(u().debtManager, 'DEBT_OFFICER').expect(201);
    expect(draft.body).toMatchObject({ status: 'DRAFT', fromDefaults: true });
    const none = await http.post('/api/v1/kpis/scorecards/generate').set(auth(u().debtManager)).send({ companyId: cid(), role: 'DEBT_OFFICER', periodFrom: P.from, periodTo: P.to }).expect(422);
    expect(none.body.code).toBe('NO_APPROVED_TARGETS');

    // Lower the collection target for this small data set; editing clears the "defaults" flag
    const targets = draft.body.targets.map((t: { kpiCode: string; target: string; weight: number }) => ({ kpiCode: t.kpiCode, target: t.kpiCode === 'DO_COLLECTED' ? '10000' : t.target.toString(), weight: t.weight }));
    const upd = await http.patch(`/api/v1/kpis/target-sets/${draft.body.id}`).set(auth(u().debtManager)).send({ targets }).expect(200);
    expect(upd.body.fromDefaults).toBe(false);
    await http.post(`/api/v1/kpis/target-sets/${draft.body.id}/approve`).set(auth(u().debtManager)).send({}).expect(403);
    await http.post(`/api/v1/kpis/target-sets/${draft.body.id}/reject`).set(auth(u().controller)).send({}).expect(422);
    await http.post(`/api/v1/kpis/target-sets/${draft.body.id}/approve`).set(auth(u().controller)).send({}).expect(200);
    await http.patch(`/api/v1/kpis/target-sets/${draft.body.id}`).set(auth(u().debtManager)).send({ targets }).expect(409);

    // A newer approved set for the same role and period supersedes the old one
    const second = await targetSet(u().debtManager, 'DEBT_OFFICER', { targets }).expect(201);
    await http.post(`/api/v1/kpis/target-sets/${second.body.id}/approve`).set(auth(u().checker)).send({ note: 'Revised' }).expect(200);
    expect((await ctx.prisma.kpiTargetSet.findUniqueOrThrow({ where: { id: draft.body.id } })).status).toBe('SUPERSEDED');

    for (const role of ['DEBT_MANAGER', 'CLAIMS_OFFICER']) {
      const s = await targetSet(u().claimsManager, role).expect(201);
      await http.post(`/api/v1/kpis/target-sets/${s.body.id}/approve`).set(auth(u().checker)).send({}).expect(200);
    }
  });

  it('team scorecard leaves out items still with the payer', async () => {
    const r = await http.post('/api/v1/kpis/scorecards/generate').set(auth(u().debtManager)).send({ companyId: cid(), role: 'DEBT_MANAGER', periodFrom: P.from, periodTo: P.to }).expect(200);
    const c = await http.get(`/api/v1/kpis/scorecards/${r.body.results[0].scorecardId}`).set(auth(u().debtManager)).expect(200);
    const cei = c.body.lines.find((l: { kpiCode: string }) => l.kpiCode === 'DM_CEI');
    expect(cei.excluded).toBeGreaterThanOrEqual(1); // K-A is with SHA
    expect(cei.evidence.counts.collected).toBe('5000.0000');
    expect(c.body.history.map((h: { action: string }) => h.action)).toContain('KPI_SCORECARD_COMPUTED');
  });

  it('claims officer: attribution by submitter, complexity-weighted throughput and accuracy', async () => {
    const r = await http.post('/api/v1/kpis/scorecards/generate').set(auth(u().claimsManager)).send({ companyId: cid(), role: 'CLAIMS_OFFICER', periodFrom: P.from, periodTo: P.to }).expect(200);
    const mine = r.body.results.find((x: { subjectUserId: string }) => x.subjectUserId === u().claimsOfficer.id);
    cards.co = mine.scorecardId;
    const c = await http.get(`/api/v1/kpis/scorecards/${cards.co}`).set(auth(u().claimsOfficer)).expect(200);
    const line = (k: string) => c.body.lines.find((l: { kpiCode: string }) => l.kpiCode === k);
    expect(Number(line('CO_THROUGHPUT').numerator)).toBe(1.25); // one 2-line claim first submitted in November
    expect(Number(line('CO_ACCURACY').actual)).toBe(90);
    expect(c.body.status).toBe('DRAFT');
  });

  it('debt officer: portfolio attribution, manual review, publish by a second person, appeal', async () => {
    await http.post('/api/v1/kpis/assignments').set(auth(u().debtManager)).send({ companyId: cid(), userId: u().debtOfficer.id, role: 'DEBT_OFFICER', payerId: ctx.ref.payers.KPC, debtorType: 'CORPORATE', effectiveFrom: '2026-10-01' }).expect(422);
    await http.post('/api/v1/kpis/assignments').set(auth(u().debtManager)).send({ companyId: cid(), userId: u().debtOfficer.id, role: 'DEBT_OFFICER', payerId: ctx.ref.payers.KPC, effectiveFrom: '2026-10-01' }).expect(201);
    const r = await http.post('/api/v1/kpis/scorecards/generate').set(auth(u().debtManager)).send({ companyId: cid(), role: 'DEBT_OFFICER', periodFrom: P.from, periodTo: P.to }).expect(200);
    const id = r.body.results.find((x: { subjectUserId: string }) => x.subjectUserId === u().debtOfficer.id).scorecardId;
    cards.do = id;
    const c = (await http.get(`/api/v1/kpis/scorecards/${id}`).set(auth(u().debtOfficer)).expect(200)).body;
    expect(Number(c.lines.find((l: { kpiCode: string }) => l.kpiCode === 'DO_COLLECTED').actual)).toBe(5000);
    // The other officer sees only their own cards
    const theirs = await http.get(`/api/v1/kpis/scorecards?companyId=${cid()}`).set(auth(u().debtOfficer2)).expect(200);
    expect(theirs.body.every((s: { subjectUserId: string }) => s.subjectUserId === u().debtOfficer2.id)).toBe(true);
    await http.get(`/api/v1/kpis/scorecards/${id}`).set(auth(u().debtOfficer2)).expect(403);

    // Manual KPI must be scored first; the preparer cannot publish
    expect((await http.post(`/api/v1/kpis/scorecards/${id}/publish`).set(auth(u().controller)).expect(422)).body.code).toBe('MANUAL_SCORE_MISSING');
    await http.post(`/api/v1/kpis/scorecards/${id}/review`).set(auth(u().debtManager)).send({ manual: [{ kpiCode: 'DO_COLLECTED', actual: '50' }] }).expect(422);
    await http.post(`/api/v1/kpis/scorecards/${id}/review`).set(auth(u().debtManager)).send({ manual: [{ kpiCode: 'DO_DOCUMENTATION', actual: '90' }], reviewNote: 'File sample' }).expect(200);
    await http.post(`/api/v1/kpis/scorecards/${id}/publish`).set(auth(u().debtManager)).expect(403);
    const pub = await http.post(`/api/v1/kpis/scorecards/${id}/publish`).set(auth(u().controller)).expect(200);
    expect(pub.body.status).toBe('PUBLISHED');
    await http.post(`/api/v1/kpis/scorecards/${id}/review`).set(auth(u().debtManager)).send({ reviewNote: 'late' }).expect(409);
    // Regenerating leaves a published card alone
    const again = await http.post('/api/v1/kpis/scorecards/generate').set(auth(u().debtManager)).send({ companyId: cid(), role: 'DEBT_OFFICER', periodFrom: P.from, periodTo: P.to }).expect(200);
    expect(again.body.results.find((x: { scorecardId: string }) => x.scorecardId === id).skipped).toBe('already published');

    // Appeals: only the person scored, one open per line, decided by an approver
    await http.post(`/api/v1/kpis/scorecards/${id}/appeals`).set(auth(u().debtOfficer2)).send({ kpiCode: 'DO_COLLECTED', reason: 'Not my card at all really' }).expect(403);
    const ap = await http.post(`/api/v1/kpis/scorecards/${id}/appeals`).set(auth(u().debtOfficer)).send({ kpiCode: 'DO_COLLECTED', reason: 'A KPC receipt dated 30 Nov was posted in December', proposedActual: '12000' }).expect(201);
    expect((await http.post(`/api/v1/kpis/scorecards/${id}/appeals`).set(auth(u().debtOfficer)).send({ kpiCode: 'DO_COLLECTED', reason: 'Same line raised a second time' }).expect(409)).body.code).toBe('APPEAL_OPEN');
    await http.post(`/api/v1/kpis/appeals/${ap.body.id}/decide`).set(auth(u().debtManager)).send({ accept: true, note: 'ok' }).expect(403);
    const before = (await http.get(`/api/v1/kpis/scorecards/${id}`).set(auth(u().controller))).body.totalScore;
    const dec = await http.post(`/api/v1/kpis/appeals/${ap.body.id}/decide`).set(auth(u().controller)).send({ accept: true, note: 'Bank statement confirms 30 Nov' }).expect(200);
    expect(dec.body.status).toBe('ACCEPTED');
    expect([Number(dec.body.beforeActual), Number(dec.body.afterActual)]).toEqual([5000, 12000]);
    const after = (await http.get(`/api/v1/kpis/scorecards/${id}`).set(auth(u().controller))).body;
    expect(Number(after.totalScore)).toBeGreaterThan(Number(before));
    expect(after.lines.find((l: { kpiCode: string }) => l.kpiCode === 'DO_COLLECTED')).toMatchObject({ adjusted: true });
    expect(after.history.map((h: { action: string }) => h.action)).toEqual(expect.arrayContaining(['KPI_SCORECARD_REVIEWED', 'KPI_SCORECARD_PUBLISHED', 'KPI_APPEAL_RAISED', 'KPI_APPEAL_ACCEPTED']));
  });

  it('claim-to-cash funnel follows the cohort from billing to cash', async () => {
    const r = await http.get(`/api/v1/reports/claim-to-cash?companyId=${cid()}&from=2026-10-01&to=2026-11-30`).set(auth(u().arOfficer)).expect(200);
    const stage = (k: string) => r.body.stages.find((s: { key: string }) => s.key === k).amount;
    expect(stage('BILLED')).toBe('30000.0000');
    expect(stage('CLAIMED')).toBe('30000.0000');
    expect(stage('ADJUDICATED')).toBe('20000.0000');
    expect(stage('APPROVED')).toBe('18000.0000');
    expect(r.body.leakage.rejected).toBe('2000.0000');
    expect(r.body.direct).toMatchObject({ billed: '5000.0000', collected: '5000.0000' });
    await http.get(`/api/v1/reports/claim-to-cash?companyId=${cid()}&from=2026-11-30&to=2026-11-01`).set(auth(u().arOfficer)).expect(400);
  });

  it('cash forecast buckets receivables by week and includes manual items', async () => {
    await http.post('/api/v1/cash/forecast/items').set(auth(u().debtManager)).send({ companyId: cid(), expectedOn: '2026-12-15', direction: 'IN', amount: '1000.00', description: 'Grant' }).expect(403);
    await http.post('/api/v1/cash/forecast/items').set(auth(u().maker)).send({ companyId: cid(), expectedOn: '2026-12-15', direction: 'IN', amount: '250000.00', description: 'County capitation grant' }).expect(201);
    const f = await http.get(`/api/v1/cash/forecast?companyId=${cid()}&asOf=2026-12-01`).set(auth(u().treasury)).expect(200);
    expect(f.body.weeks).toHaveLength(13);
    expect(f.body.weeks[0].from).toBe('2026-12-01');
    expect(f.body.weeks[2].inflows.MANUAL_IN).toBe('250000.0000');
    const totalIn = f.body.weeks.reduce((a: number, w: { totalIn: string }) => a + Number(w.totalIn), 0) + Number(f.body.beyondHorizon.totalIn);
    expect(totalIn).toBeGreaterThan(250000); // open receivables are in too
    const last = f.body.weeks[12];
    expect(Number(last.closing)).toBeCloseTo(Number(f.body.opening) + f.body.weeks.reduce((a: number, w: { net: string }) => a + Number(w.net), 0), 2);
    await http.get(`/api/v1/cash/forecast?companyId=${cid()}&weeks=40`).set(auth(u().treasury)).expect(400);
  });

  it('packs render PDF and Excel, stay within the requester\'s access and are fingerprinted', async () => {
    const sections = ['TRIAL_BALANCE', 'AR_AGEING', 'CLAIM_TO_CASH', 'CASH_FORECAST', 'KPI_SCORECARDS'];
    const pdf = await http.post('/api/v1/reports/packs/run').set(auth(u().controller)).send({ companyId: cid(), sections, format: 'PDF', asOf: '2026-11-30', name: 'Board pack' }).expect(201);
    expect(pdf.body).toMatchObject({ status: 'DONE', format: 'PDF', error: null });
    expect(pdf.body.content).toBeUndefined();
    const file = await http.get(`/api/v1/reports/runs/${pdf.body.id}/download`).set(auth(u().controller)).buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (c: Buffer) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); }).expect(200);
    expect(file.headers['content-type']).toBe('application/pdf');
    expect((file.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect(file.headers['x-content-sha256']).toBe(pdf.body.sha256);
    // someone else cannot open it; an auditor can
    await http.get(`/api/v1/reports/runs/${pdf.body.id}/download`).set(auth(u().checker)).expect(403);
    await http.get(`/api/v1/reports/runs/${pdf.body.id}/download`).set(auth(u().auditor)).expect(200);

    // An AR officer's pack leaves out what they cannot see
    const ar = await http.post('/api/v1/reports/packs/run').set(auth(u().arOfficer)).send({ companyId: cid(), sections: ['AR_AGEING', 'CASH_FORECAST'], format: 'XLSX' }).expect(201);
    expect(ar.body.error).toMatch(/Cash forecast.*you do not have access/);
    const x = await http.get(`/api/v1/reports/runs/${ar.body.id}/download`).set(auth(u().arOfficer)).buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (c: Buffer) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); }).expect(200);
    expect((x.body as Buffer).subarray(0, 2).toString()).toBe('PK');
    // Single-section export refuses outright
    await http.get(`/api/v1/reports/export?companyId=${cid()}&section=CASH_FORECAST&format=PDF`).set(auth(u().arOfficer)).expect(403);
    await http.get(`/api/v1/reports/export?companyId=${cid()}&section=AR_AGEING&format=XLSX`).set(auth(u().arOfficer)).expect(200);
    await http.post('/api/v1/reports/packs/run').set(auth(u().controller)).send({ companyId: cid(), sections: ['NOPE'], format: 'PDF' }).expect(400);
    expect(await ctx.prisma.outboxEvent.count({ where: { eventType: 'fintrack.report.pack.generated', aggregateId: pdf.body.id } })).toBe(1);
  });

  it('schedules run once per slot with the owner\'s access and suspend when the owner loses it', async () => {
    const packs = ctx.app.get(PacksService);
    await http.post('/api/v1/reports/schedules').set(auth(u().arOfficer)).send({ companyId: cid(), name: 'x', sections: ['AR_AGEING'], formats: ['PDF'], frequency: 'DAILY' }).expect(403);
    await http.post('/api/v1/reports/schedules').set(auth(u().controller)).send({ companyId: cid(), name: 'Weekly', sections: ['AR_AGEING'], formats: ['PDF'], frequency: 'WEEKLY', recipients: [u().payrollAccountant.id, randomUUID()] }).expect(422);
    const s = await http.post('/api/v1/reports/schedules').set(auth(u().controller)).send({ companyId: cid(), name: 'Weekly AR', sections: ['AR_AGEING', 'CLAIM_TO_CASH'], formats: ['PDF', 'XLSX'], frequency: 'WEEKLY', dayOfWeek: 1, timeOfDay: '07:00', recipients: [u().checker.id] }).expect(201);
    expect(new Date(s.body.nextRunAt).getUTCHours()).toBe(4); // 07:00 in Nairobi
    await http.patch(`/api/v1/reports/schedules/${s.body.id}`).set(auth(u().checker)).send({ active: false }).expect(403);

    const due = new Date(Date.now() - 60_000);
    await ctx.prisma.reportSchedule.update({ where: { id: s.body.id }, data: { nextRunAt: due } });
    const [r1, r2] = await Promise.all([packs.runDueSchedules(), packs.runDueSchedules()]);
    const mine = [...r1, ...r2].filter((r) => r.scheduleId === s.body.id);
    expect(mine.reduce((a, r) => a + r.runs, 0)).toBe(2);
    const runs = await ctx.prisma.reportRun.findMany({ where: { scheduleId: s.body.id }, omit: { content: true } });
    expect(runs.map((r) => r.format).sort()).toEqual(['PDF', 'XLSX']);
    expect(runs.every((r) => r.requestedBy === u().controller.id && r.status === 'DONE')).toBe(true);
    // A recipient may open the file; the next run is in the future
    await http.get(`/api/v1/reports/runs/${runs[0].id}/download`).set(auth(u().checker)).expect(200);
    expect((await ctx.prisma.reportSchedule.findUniqueOrThrow({ where: { id: s.body.id } })).nextRunAt.getTime()).toBeGreaterThan(Date.now());
    // The same slot again does nothing
    await ctx.prisma.reportSchedule.update({ where: { id: s.body.id }, data: { nextRunAt: due } });
    await packs.runDueSchedules();
    expect(await ctx.prisma.reportRun.count({ where: { scheduleId: s.body.id } })).toBe(2);

    // Owner deactivated: the schedule is suspended, not run
    await ctx.prisma.reportSchedule.update({ where: { id: s.body.id }, data: { nextRunAt: new Date(Date.now() - 8 * 86_400_000) } });
    await ctx.prisma.user.update({ where: { id: u().controller.id }, data: { active: false } });
    try {
      const res = await packs.runDueSchedules();
      expect(res.find((r) => r.scheduleId === s.body.id)?.error).toMatch(/suspended/);
      expect((await ctx.prisma.reportSchedule.findUniqueOrThrow({ where: { id: s.body.id } })).active).toBe(false);
    } finally {
      await ctx.prisma.user.update({ where: { id: u().controller.id }, data: { active: true } });
    }
  });
});
