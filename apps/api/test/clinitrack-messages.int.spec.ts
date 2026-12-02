import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';

/** CliniTrack's SynergyOne feed: FHIR envelopes POSTed to `<FINTRACK_URL>/messages`, translated into FinTrack events. */
describe('CliniTrack SynergyOne messages', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  let inbox: InboxService;
  const TOKEN = 'clini-messages-test-token';

  beforeAll(async () => {
    process.env.CLINITRACK_MESSAGES_TOKEN = TOKEN;
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
    inbox = ctx.app.get(InboxService);
  });
  afterAll(async () => {
    delete process.env.CLINITRACK_MESSAGES_TOKEN;
    await ctx.app.close();
  });

  /** A payment.received message as CliniTrack's finance feed builds it. */
  function payment(over: { method?: string; reference?: string; amount?: number; facilityCode?: string; resourceType?: string } = {}) {
    const id = randomUUID();
    const extension = [
      { url: 'method', valueString: over.method ?? 'MPESA' },
      ...(over.reference ? [{ url: 'reference', valueString: over.reference }] : []),
      { url: 'cashierShift', valueString: 'shift-7' },
    ];
    return {
      messageId: randomUUID(),
      type: 'payment.received',
      version: 1,
      sentAt: '2026-12-02T09:15:00.000Z',
      source: 'clinitrack',
      correlation: { orderId: null, encounterId: randomUUID(), patientId: 'pt-0042', facilityCode: over.facilityCode ?? ctx.ref.facilities.nbo.externalId },
      resource: {
        resourceType: over.resourceType ?? 'PaymentNotice',
        id,
        identifier: [{ value: `NBO/RCT/2026/${id.slice(0, 7)}` }],
        status: 'active',
        created: '2026-12-02T09:14:00.000Z',
        paymentDate: '2026-12-02',
        amount: { value: over.amount ?? 1500, currency: 'KES' },
        payee: { reference: 'Account/a-1', display: 'ACC-0042' },
        paymentStatus: { coding: [{ code: 'paid' }] },
        extension,
      },
    };
  }
  const post = (msg: unknown, token = TOKEN) =>
    http.post('/api/v1/integration/clinitrack/messages').set('authorization', `Bearer ${token}`).set('content-type', 'application/fhir+json').send(JSON.stringify(msg));

  it('turns a paybill payment into clinitrack.payment.received, with the M-PESA code as the payment reference', async () => {
    const msg = payment({ reference: 'SGH7K2LM9P', amount: 1500 });
    const r = await post(msg).expect(202);
    expect(r.body).toMatchObject({ messageId: msg.messageId, eventType: 'clinitrack.payment.received', status: 'ACCEPTED' });
    expect(await inbox.process(r.body.id)).toBe('PROCESSED');

    const rem = await ctx.prisma.remittance.findFirstOrThrow({ where: { sourceSystem: 'CLINITRACK', sourceEntityId: msg.resource.id } });
    // The receipt number stays CliniTrack's own; the code is kept apart as the payment reference.
    expect(rem).toMatchObject({ reference: msg.resource.identifier[0].value, paymentReference: 'SGH7K2LM9P', method: 'MPESA', patientRef: 'pt-0042', cashierSessionRef: 'shift-7' });
    expect(rem.amount.toFixed(2)).toBe('1500.00');

    // CliniTrack redelivers until it hears a 2xx: the same message is kept once.
    expect((await post(msg).expect(200)).body).toMatchObject({ status: 'DUPLICATE', id: r.body.id });
  });

  it('maps bank to bank transfer, and takes cash without a reference', async () => {
    const bank = payment({ method: 'BANK', reference: 'SLIP-881' });
    const b = await post(bank).expect(202);
    expect(await inbox.process(b.body.id)).toBe('PROCESSED');
    expect(await ctx.prisma.remittance.findFirstOrThrow({ where: { sourceEntityId: bank.resource.id } })).toMatchObject({ method: 'BANK_TRANSFER', paymentReference: 'SLIP-881' });

    const cash = payment({ method: 'CASH', amount: 250.5 });
    const c = await post(cash).expect(202);
    expect(await inbox.process(c.body.id)).toBe('PROCESSED');
    const rem = await ctx.prisma.remittance.findFirstOrThrow({ where: { sourceEntityId: cash.resource.id } });
    expect(rem).toMatchObject({ method: 'CASH', paymentReference: null });
    expect(rem.amount.toFixed(2)).toBe('250.50');
  });

  it('acknowledges message types FinTrack does not take yet, so later payments are not held up', async () => {
    const r = await post({ ...payment(), type: 'charge.posted', resource: { resourceType: 'ChargeItem', id: randomUUID() } }).expect(200);
    expect(r.body).toMatchObject({ status: 'NOT_TAKEN' });
  });

  it('refuses a bad token, an unknown facility and a payment it cannot read', async () => {
    await post(payment(), 'wrong-token').expect(401);
    await http.post('/api/v1/integration/clinitrack/messages').set('content-type', 'application/fhir+json').send(JSON.stringify(payment())).expect(401);
    await post(payment({ facilityCode: 'NOWHERE' })).expect(422);
    await post(payment({ method: 'CHEQUE' })).expect(422);
    await post(payment({ resourceType: 'Invoice' })).expect(422);
  });
});
