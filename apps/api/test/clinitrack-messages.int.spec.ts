import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp, TestCtx } from './helpers';
import { InboxService } from '../src/integration/inbox.service';
import { kenyaDate, netLines, prorate } from '../src/integration/clinitrack-messages';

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

  /** What CliniTrack's finance feed sends for an invoice: one lineItem per charge, with its service type. */
  function invoiceMsg(o: { number: string; payer?: { code: string; type: string }; member?: string; lines: Array<{ charge: string; type: string; cents: number; code?: string }>; issued?: string }) {
    const issued = o.issued ?? '2026-12-02T08:00:00.000Z';
    return {
      messageId: randomUUID(), type: 'invoice.issued', version: 1, sentAt: issued, source: 'clinitrack',
      correlation: { orderId: null, encounterId: 'enc-1', patientId: 'pt-0042', facilityCode: ctx.ref.facilities.nbo.externalId },
      resource: {
        resourceType: 'Invoice', id: randomUUID(), identifier: [{ value: o.number }], status: 'issued',
        subject: { reference: 'Patient/pt-0042' },
        recipient: o.payer ? { identifier: { value: o.payer.code }, display: o.payer.code } : { reference: 'Patient/pt-0042' },
        ...(o.member ? { participant: [{ role: { text: 'member' }, actor: { identifier: { value: o.member } } }] } : {}),
        date: issued,
        lineItem: o.lines.map((l, n) => ({
          sequence: n + 1, chargeItemReference: { reference: `ChargeItem/${l.charge}` },
          priceComponent: [{ type: 'base', code: { coding: [{ code: l.code ?? l.type }], text: `${l.type} ${n + 1}` }, factor: 1, amount: { value: l.cents / 100, currency: 'KES' } }],
          extension: [{ url: 'serviceType', valueString: l.type }],
        })),
        totalGross: { value: o.lines.reduce((a, l) => a + l.cents, 0) / 100, currency: 'KES' },
        extension: [{ url: 'issuedDate', valueString: kenyaDate(issued) }, ...(o.payer ? [{ url: 'payerType', valueString: o.payer.type }] : [])],
      },
    };
  }

  /** A claim message: every status carries the invoice lines as items, and the first claim's number. */
  function claimMsg(o: { number: string; original?: string; submission?: number; invoice: string; status: string; lines: Array<{ charge: string; type: string; cents: number }>; submittedCents?: number; benefitCents?: number; error?: string }) {
    return {
      messageId: randomUUID(), type: o.status === 'SUBMITTED' ? 'claim.submitted' : 'claim.outcome', version: 1, sentAt: '2026-12-03T07:00:00.000Z', source: 'clinitrack',
      correlation: { orderId: null, encounterId: 'enc-1', patientId: 'pt-0042', facilityCode: ctx.ref.facilities.nbo.externalId },
      resource: {
        resourceType: o.status === 'SUBMITTED' ? 'Claim' : 'ClaimResponse', id: randomUUID(), identifier: [{ value: o.number }, { system: 'payer', value: `AAR-${o.number}` }],
        status: 'active', created: '2026-12-03T07:00:00.000Z', insurer: { identifier: { value: 'AAR' }, display: 'AAR' },
        extension: [
          { url: 'claimStatus', valueString: o.status }, { url: 'invoice', valueString: o.invoice }, { url: 'eventDate', valueString: '2026-12-03' },
          { url: 'originalClaim', valueString: o.original ?? o.number }, { url: 'submission', valueInteger: o.submission ?? 1 },
        ],
        total: [
          { category: { text: 'submitted' }, amount: { value: (o.submittedCents ?? o.lines.reduce((a, l) => a + l.cents, 0)) / 100, currency: 'KES' } },
          ...(o.benefitCents != null ? [{ category: { text: 'benefit' }, amount: { value: o.benefitCents / 100, currency: 'KES' } }] : []),
        ],
        item: o.lines.map((l, n) => ({ sequence: n + 1, net: { value: l.cents / 100, currency: 'KES' }, extension: [{ url: 'chargeItem', valueString: l.charge }, { url: 'serviceType', valueString: l.type }] })),
        ...(o.error ? { error: [{ code: { coding: [{ code: o.error }], text: 'Not covered' } }] } : {}),
      },
    };
  }
  async function take(msg: unknown) {
    const r = await post(msg).expect(202);
    const status = await inbox.process(r.body.id);
    const ev = await ctx.prisma.inboxEvent.findUniqueOrThrow({ where: { id: r.body.id } });
    if (status !== 'PROCESSED') throw new Error(`${ev.eventType} ${status}: ${ev.lastError}`);
    return r.body;
  }

  it('books a patient invoice, netting a dispensing credit into the line it reduces', async () => {
    const number = `INV-${randomUUID().slice(0, 6)}`;
    const [c1, c2, c3] = [randomUUID(), randomUUID(), randomUUID()];
    const r = await take(invoiceMsg({ number, lines: [{ charge: c1, type: 'CONSULTATION', cents: 50000 }, { charge: c2, type: 'DRUG', cents: 20000 }, { charge: c3, type: 'DRUG', cents: -1600 }] }));
    expect(r.eventType).toBe('clinitrack.invoice.finalized');
    const inv = await ctx.prisma.arInvoice.findFirstOrThrow({ where: { invoiceNumber: number }, include: { lines: { orderBy: { lineNo: 'asc' } } } });
    expect(inv).toMatchObject({ debtorType: 'PATIENT' });
    expect(inv.total.toFixed(2)).toBe('684.00');
    expect(inv.lines.map((l) => [l.sourceLineId, l.revenueKey, l.amount.toFixed(2)])).toEqual([[c1, 'CONSULTATION', '500.00'], [c2, 'PHARMACY', '184.00']]);
  });

  it('books an insurer invoice and follows its claim through submission, acknowledgement, part approval and resubmission', async () => {
    const number = `INV-${randomUUID().slice(0, 6)}`;
    const claimNo = `CLM-${randomUUID().slice(0, 6)}`;
    const lines = [{ charge: randomUUID(), type: 'CONSULTATION', cents: 300000 }, { charge: randomUUID(), type: 'LAB_TEST', cents: 100000 }];
    await take(invoiceMsg({ number, payer: { code: 'AAR', type: 'INSURER' }, member: 'AAR-7781', lines }));
    expect(await ctx.prisma.arInvoice.findFirstOrThrow({ where: { invoiceNumber: number } })).toMatchObject({ debtorType: 'PRIVATE_INSURER', payerId: ctx.ref.payers.AAR });

    await take(claimMsg({ number: claimNo, invoice: number, status: 'SUBMITTED', lines }));
    const claim = () => ctx.prisma.claim.findFirstOrThrow({ where: { claimNumber: claimNo }, include: { lines: true } });
    expect((await claim()).claimedAmount.toFixed(2)).toBe('4000.00');
    await take(claimMsg({ number: claimNo, invoice: number, status: 'ACKNOWLEDGED', lines }));
    expect((await claim()).status).toBe('ACKNOWLEDGED');

    // CliniTrack keeps one benefit for the claim; FinTrack gets it spread over the lines.
    await take(claimMsg({ number: claimNo, invoice: number, status: 'PARTIALLY_APPROVED', lines, benefitCents: 300000 }));
    const part = await claim();
    expect(part.status).toBe('PARTIALLY_APPROVED');
    expect([part.approvedAmount.toFixed(2), part.rejectedAmount.toFixed(2)]).toEqual(['3000.00', '1000.00']);

    // Replaced in CliniTrack by a claim with a new number: FinTrack resubmits its one claim.
    const second = `CLM-${randomUUID().slice(0, 6)}`;
    expect((await post(claimMsg({ number: claimNo, invoice: number, status: 'RESUBMITTED', lines })).expect(200)).body.status).toBe('NOT_TAKEN');
    await take(claimMsg({ number: second, original: claimNo, submission: 2, invoice: number, status: 'SUBMITTED', lines }));
    expect((await claim()).status).toBe('RESUBMITTED');
    await take(claimMsg({ number: second, original: claimNo, submission: 2, invoice: number, status: 'APPROVED', lines }));
    expect((await claim()).status).toBe('APPROVED');
    expect(await ctx.prisma.claim.count({ where: { claimNumber: second } })).toBe(0);
  });

  it('rejects a whole claim with the payer’s code, and closes a cancelled one', async () => {
    const number = `INV-${randomUUID().slice(0, 6)}`;
    const lines = [{ charge: randomUUID(), type: 'IMAGING', cents: 250000 }];
    // IMAGING has no revenue mapping in the fixtures until one is added.
    await ctx.prisma.accountMapping.create({ data: { companyId: ctx.ref.company.id, mappingKey: 'REVENUE:IMAGING', accountId: ctx.ref.accounts['4010'] } });
    await take(invoiceMsg({ number, payer: { code: 'AAR', type: 'INSURER' }, lines }));
    const a = `CLM-${randomUUID().slice(0, 6)}`;
    await take(claimMsg({ number: a, invoice: number, status: 'SUBMITTED', lines }));
    await take(claimMsg({ number: a, invoice: number, status: 'REJECTED', lines, error: 'NOT_COVERED' }));
    const rejected = await ctx.prisma.claim.findFirstOrThrow({ where: { claimNumber: a }, include: { lines: true } });
    expect(rejected.status).toBe('REJECTED');
    expect(rejected.lines[0]).toMatchObject({ status: 'REJECTED' });
    await take(claimMsg({ number: a, invoice: number, status: 'CANCELLED', lines }));
    expect((await ctx.prisma.claim.findFirstOrThrow({ where: { claimNumber: a } })).status).toBe('CLOSED');
  });

  it('splits amounts to the cent and nets credits the same way every time', () => {
    expect(prorate([{ cents: 1 }, { cents: 1 }, { cents: 1 }], 100)).toEqual([34, 33, 33]);
    expect(prorate([{ cents: 300000 }, { cents: 100000 }], 300000)).toEqual([225000, 75000]);
    const l = (id: string, type: string, cents: number) => ({ lineId: id, code: '', text: '', serviceType: type, cents });
    expect(netLines([l('a', 'LAB_TEST', 1000), l('b', 'DRUG', 500), l('c', 'DRUG', -200)], 'x').map((x) => x.cents)).toEqual([1000, 300]);
    expect(() => netLines([l('a', 'DRUG', 100), l('b', 'DRUG', -200)], 'x')).toThrow(/credits exceed/);
    expect(kenyaDate('2026-12-01T22:30:00.000Z')).toBe('2026-12-02');
  });

  it('acknowledges message types FinTrack does not take, so later payments are not held up', async () => {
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
