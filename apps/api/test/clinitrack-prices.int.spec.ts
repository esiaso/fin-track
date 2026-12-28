import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';
import { TariffSyncService } from '../src/tariff/price-sync.service';

/** CliniTrack owns the price list: FinTrack follows it, and sends the changes its Tariff Committee approves to it. */
describe('Prices shared with CliniTrack', () => {
  const TOKEN = 'test-messages-token';
  const T = '/api/v1/tariff';
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  let sync: TariffSyncService;
  let stub: Server;
  let answer: { status: number; body: unknown } = { status: 200, body: { status: 'processed' } };
  const received: { auth: string; body: Record<string, unknown> & { messageId: string; correlation: unknown; resource: Record<string, unknown> } }[] = [];
  type U = { id: string; roles: { role: string; companyId: string; facilityId: string | null }[] };
  const auth = (u: U) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const cid = () => ctx.ref.company.id;
  const day = (n: number) => new Date(Date.now() + 3 * 3600_000 + n * 86_400_000).toISOString().slice(0, 10);
  const utcToday = new Date().toISOString().slice(0, 10);
  let mgr: U; let m1: U; let m2: U;
  let clock = Date.now() - 60_000;

  const mkUser = async (name: string, role: string): Promise<U> => {
    const u = await ctx.prisma.user.create({ data: { email: `${randomUUID().slice(0, 8)}@prices.test`, displayName: name } });
    await ctx.prisma.roleAssignment.create({ data: { userId: u.id, role, companyId: cid() } });
    return { id: u.id, roles: [{ role, companyId: cid(), facilityId: null }] };
  };
  type P = { payer?: string; scheme?: string; from: string; kes: number | null };
  const item = (code: string, prices: P[], x: { status?: string; type?: string; name?: string } = {}) => ({
    resource: {
      resourceType: 'ChargeItemDefinition', status: x.status ?? 'active', title: x.name ?? `Service ${code}`, code: { coding: [{ code }] },
      extension: [{ url: 'serviceType', valueString: x.type ?? 'LAB_TEST' }, { url: 'department', valueString: 'Laboratory' }],
      propertyGroup: prices.map((p) => ({
        extension: [...(p.payer ? [{ url: 'payer', valueString: p.payer }] : []), ...(p.scheme ? [{ url: 'scheme', valueString: p.scheme }] : []), { url: 'effectiveFrom', valueString: p.from }],
        ...(p.kes === null ? {} : { priceComponent: [{ type: 'base', amount: { value: p.kes, currency: 'KES' } }] }),
      })),
    },
  });
  async function fromCliniTrack(entry: unknown[], sentAt = new Date((clock += 1000)).toISOString()) {
    const r = await http.post('/api/v1/integration/clinitrack/messages').set({ Authorization: `Bearer ${TOKEN}` })
      .send({ messageId: randomUUID(), type: 'prices.updated', version: 1, sentAt, source: 'clinitrack', correlation: { facilityCode: ctx.ref.facilities.nbo.externalId }, resource: { resourceType: 'Bundle', type: 'collection', entry } });
    expect(r.status).toBe(202);
    const status = await inbox.process(r.body.id);
    expect({ status, e: (await ctx.prisma.inboxEvent.findUniqueOrThrow({ where: { id: r.body.id } })).lastError }).toEqual({ status: 'PROCESSED', e: null });
  }
  const price = async (code: string, q = '') => (await http.get(`${T}/price?companyId=${cid()}&serviceCode=${code}${q}`).set(auth(mgr)).expect(200)).body.unitPrice;
  const versions = (code: string) => ctx.prisma.trfPrice.count({ where: { companyId: cid(), service: { code } } });
  const svc = async (code: string) => (await ctx.prisma.trfService.findUniqueOrThrow({ where: { companyId_code: { companyId: cid(), code } } })).id;
  const line = (id: string, body: Record<string, unknown>) => http.post(`${T}/changes/${id}/lines`).set(auth(mgr)).send(body);
  async function approved(lines: Record<string, unknown>[], effectiveFrom = utcToday) {
    const id = (await http.post(`${T}/changes`).set(auth(mgr)).send({ companyId: cid(), title: 'Change', reason: 'Costs', effectiveFrom }).expect(201)).body.id as string;
    for (const l of lines) await line(id, l).expect(201);
    await http.post(`${T}/changes/${id}/submit`).set(auth(mgr)).expect(200);
    await http.post(`${T}/changes/${id}/decide`).set(auth(m1)).send({ decision: 'APPROVE' }).expect(200);
    await http.post(`${T}/changes/${id}/decide`).set(auth(m2)).send({ decision: 'APPROVE' }).expect(200);
    return id;
  }
  const change = async (id: string) => (await http.get(`${T}/changes/${id}`).set(auth(mgr)).expect(200)).body;

  beforeAll(async () => {
    process.env.CLINITRACK_MESSAGES_TOKEN = TOKEN;
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
    sync = ctx.app.get(TariffSyncService);
    mgr = await mkUser('Tina Tariff', 'TARIFF_COSTING_MANAGER');
    m1 = await mkUser('Dr Grace', 'TARIFF_COMMITTEE_MEMBER');
    m2 = await mkUser('Peter', 'TARIFF_COMMITTEE_MEMBER');
    stub = createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c)).on('end', () => {
        received.push({ auth: req.headers.authorization ?? '', body: JSON.parse(b) });
        res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((ok) => stub.listen(0, '127.0.0.1', ok));
    process.env.CLINITRACK_INBOUND_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/in`;
    process.env.CLINITRACK_INBOUND_TOKEN = 'to-clinitrack';
  });
  afterAll(async () => {
    delete process.env.CLINITRACK_MESSAGES_TOKEN;
    delete process.env.CLINITRACK_INBOUND_URL;
    delete process.env.CLINITRACK_INBOUND_TOKEN;
    await new Promise((ok) => stub.close(ok));
    await ctx.app.close();
  });

  it('copies CliniTrack’s services and prices, from the date they started', async () => {
    await fromCliniTrack([
      item('PL-FBC', [{ from: '2026-01-01', kes: 800 }, { payer: 'SHA', from: '2026-06-01', kes: 650.5 }, { payer: 'SHA', from: day(20), kes: 700 }, { payer: 'NOT-HERE', from: '2026-01-01', kes: 1 }]),
      item('BAD CODE/1', [{ from: '2026-01-01', kes: 5 }]),
      item('PL-BED', [{ from: '2026-01-01', kes: 3000 }], { type: 'BED_DAY' }),
    ]);
    const sha = `&payerId=${ctx.ref.payers.SHA}`;
    expect([await price('PL-FBC'), await price('PL-FBC', '&date=2026-02-01'), await price('PL-FBC', sha), await price('PL-FBC', `${sha}&date=${day(20)}`), await price('PL-FBC', `${sha}&date=2026-03-01`)]).toEqual(['800.00', '800.00', '650.50', '700.00', '800.00']);
    const s = (await http.get(`${T}/services/${await svc('PL-FBC')}`).set(auth(mgr)).expect(200)).body;
    expect(s).toMatchObject({ category: 'LABORATORY', source: 'CLINITRACK', active: true });
    expect(s.prices.find((p: { payer: unknown }) => !p.payer).history).toEqual([expect.objectContaining({ unitPrice: '800.00', source: 'CLINITRACK', requestNo: null, inForce: true })]);
    expect((await ctx.prisma.trfService.findUniqueOrThrow({ where: { id: await svc('PL-BED') } })).category).toBe('BED');
    expect(await ctx.prisma.trfService.count({ where: { companyId: cid(), code: { startsWith: 'BAD' } } })).toBe(0);
  });

  it('follows later changes from the day they are made, ends prices CliniTrack drops, and ignores old messages', async () => {
    const n = await versions('PL-FBC');
    const same = [{ from: '2026-01-01', kes: 800 }, { payer: 'SHA', from: '2026-06-01', kes: 650.5 }, { payer: 'SHA', from: day(20), kes: 700 }];
    await fromCliniTrack([item('PL-FBC', same)]);
    expect(await versions('PL-FBC')).toBe(n);

    await fromCliniTrack([item('PL-FBC', [{ from: '2026-01-01', kes: 850 }])]); // new cash price; SHA's tariff is gone
    const sha = `&payerId=${ctx.ref.payers.SHA}`;
    expect([await price('PL-FBC', `&date=${day(0)}`), await price('PL-FBC', `&date=${day(-1)}`)]).toEqual(['850.00', '800.00']);
    expect([await price('PL-FBC', `${sha}&date=${day(0)}`), await price('PL-FBC', `${sha}&date=${day(25)}`), await price('PL-FBC', `${sha}&date=${day(-1)}`)]).toEqual(['850.00', '850.00', '650.50']);

    // Twice on one day: the last one counts. A message from before it does nothing.
    await fromCliniTrack([item('PL-FBC', [{ from: '2026-01-01', kes: 860 }, { payer: 'SHA', from: '2026-06-01', kes: 660 }])]);
    await fromCliniTrack([item('PL-FBC', [{ from: '2026-01-01', kes: 1 }])], new Date(clock - 5000).toISOString());
    expect([await price('PL-FBC', `&date=${day(0)}`), await price('PL-FBC', `${sha}&date=${day(0)}`)]).toEqual(['860.00', '660.00']);
  });

  it('sends an approved change to CliniTrack and counts it only when CliniTrack accepts it', async () => {
    const id = await approved([{ serviceId: await svc('PL-FBC'), proposedPrice: '900.50' }, { serviceId: await svc('PL-FBC'), payerId: ctx.ref.payers.SHA, proposedPrice: '700' }]);
    expect(await change(id)).toMatchObject({ status: 'APPROVED', clinitrackStatus: 'PENDING', publishedAt: null });
    expect(await price('PL-FBC', `&date=${day(0)}`)).toBe('860.00');

    answer = { status: 503, body: { message: 'restarting' } };
    expect(await sync.sweep()).toEqual({ accepted: 0, refused: 0, waiting: 1 });
    expect((await change(id)).clinitrackNote).toContain('CliniTrack answered 503');

    answer = { status: 200, body: { status: 'processed' } };
    expect(await sync.sweep()).toEqual({ accepted: 1, refused: 0, waiting: 0 });
    expect(await sync.sweep()).toEqual({ accepted: 0, refused: 0, waiting: 0 });
    const c = await change(id);
    expect(c).toMatchObject({ clinitrackStatus: 'ACCEPTED', clinitrackNote: null });
    expect(c.publishedAt).toBeTruthy();
    const sent = received[received.length - 1];
    expect(sent.auth).toBe('Bearer to-clinitrack');
    expect(sent.body).toMatchObject({ messageId: `tariff-change-${id}`, type: 'prices.changed', correlation: { facilityCode: ctx.ref.facilities.nbo.externalId } });
    expect(sent.body.messageId).toBe(received[received.length - 2].body.messageId);
    expect(sent.body.resource).toMatchObject({ identifier: { value: c.requestNo }, extension: [{ url: 'effectiveFrom', valueString: utcToday }, { url: 'approvedBy', valueString: expect.stringContaining('Dr Grace') }] });
    expect(await price('PL-FBC', `&date=${day(0)}`)).toBe('900.50');

    // CliniTrack's own message then says the same: today's prices stay the committee's, and SHA's earlier later-dated
    // version (day 20) gives way to the new price. Saying it again adds nothing.
    const now = [{ from: '2026-01-01', kes: 900.5 }, { payer: 'SHA', from: '2026-06-01', kes: 700 }];
    await fromCliniTrack([item('PL-FBC', now)]);
    const s = (await http.get(`${T}/services/${await svc('PL-FBC')}`).set(auth(mgr)).expect(200)).body;
    expect(s.prices.map((p: { history: { inForce: boolean; requestNo: string | null }[] }) => p.history.find((h) => h.inForce)?.requestNo)).toEqual([c.requestNo, c.requestNo]);
    expect(await price('PL-FBC', `&payerId=${ctx.ref.payers.SHA}&date=${day(25)}`)).toBe('700.00');
    const n = await versions('PL-FBC');
    await fromCliniTrack([item('PL-FBC', now)]);
    expect(await versions('PL-FBC')).toBe(n);
    await expect(ctx.prisma.trfChangeRequest.update({ where: { id }, data: { clinitrackStatus: 'REFUSED' } })).rejects.toThrow(/FT_TARIFF_HISTORY_IMMUTABLE/);
  });

  it('leaves prices alone when CliniTrack refuses, says why, and can send the change again', async () => {
    answer = { status: 422, body: { statusCode: 422, message: 'Nothing was changed. PL-BED is not in use in CliniTrack.' } };
    const id = await approved([{ serviceId: await svc('PL-BED'), proposedPrice: '3500' }]);
    expect(await sync.sweep()).toMatchObject({ refused: 1 });
    expect(await change(id)).toMatchObject({ clinitrackStatus: 'REFUSED', clinitrackNote: 'Nothing was changed. PL-BED is not in use in CliniTrack.', publishedAt: null, canResend: true });
    expect(await price('PL-BED')).toBe('3000.00');
    expect(await sync.sweep()).toEqual({ accepted: 0, refused: 0, waiting: 0 });

    answer = { status: 200, body: { status: 'processed' } };
    await http.post(`${T}/changes/${id}/resend`).set(auth(m1)).expect(403);
    await http.post(`${T}/changes/${id}/resend`).set(auth(mgr)).expect(200);
    expect(await sync.sweep()).toMatchObject({ accepted: 1 });
    expect(await price('PL-BED', `&date=${day(0)}`)).toBe('3500.00');
    await http.post(`${T}/changes/${id}/resend`).set(auth(mgr)).expect(409);
  });

  it('says before the committee is asked what CliniTrack would refuse', async () => {
    const own = (await http.post(`${T}/services`).set(auth(mgr)).send({ companyId: cid(), code: 'PL-OWN', name: 'Only in FinTrack', category: 'OTHER' })).body;
    const id = (await http.post(`${T}/changes`).set(auth(mgr)).send({ companyId: cid(), title: 'Refusals', reason: 'Costs', effectiveFrom: utcToday }).expect(201)).body.id;
    expect((await line(id, { serviceId: own.id, proposedPrice: '5' }).expect(422)).body.message).toContain('not on CliniTrack');
    const fbc = await svc('PL-FBC');
    expect((await line(id, { serviceId: fbc, payerId: ctx.ref.payers.AAR, proposedPrice: '5' }).expect(422)).body.message).toContain('AAR has no tariff of its own in CliniTrack');
    expect((await line(id, { serviceId: fbc, payerId: ctx.ref.payers.SHA, schemeCode: 'X', proposedPrice: '5' }).expect(422)).body.message).toContain('leave the scheme empty');
    await line(id, { serviceId: fbc, proposedPrice: '5.005' }).expect(422);
  });
});
