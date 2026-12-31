import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp, TestCtx } from './helpers';

/** Long lists answer with one page of rows and the total, so the oldest record can still be reached. */
describe('Lists in pages (integration, real PostgreSQL)', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });
  const cid = () => ctx.ref.company.id;

  beforeAll(async () => {
    ctx = await createTestApp();
    http = request(ctx.app.getHttpServer());
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('walks every journal exactly once, also when dates and creation times are the same', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      const r = await http.post('/api/v1/journals').set(auth(ctx.ref.users.maker)).set('Idempotency-Key', randomUUID()).send({
        companyId: cid(), facilityId: ctx.ref.facilities.nbo.id, journalDate: '2026-11-10', description: `Page test ${i}`,
        lines: [{ accountId: ctx.ref.accounts['6100'], currency: 'KES', debit: '10.00', credit: '0' }, { accountId: ctx.ref.accounts['2300'], currency: 'KES', debit: '0', credit: '10.00' }],
      }).expect(201);
      ids.push(r.body.journal.id);
    }
    await ctx.prisma.journal.updateMany({ where: { id: { in: ids } }, data: { createdAt: new Date('2026-11-10T08:00:00Z') } });
    const seen: string[] = [];
    for (const skip of [0, 3, 6, 9]) {
      const { body } = await http.get('/api/v1/journals').query({ companyId: cid(), take: 3, skip }).set(auth(ctx.ref.users.auditor)).expect(200);
      expect(body.total).toBe(7);
      expect(body.items).toHaveLength(Math.max(0, Math.min(3, 7 - skip)));
      seen.push(...body.items.map((j: { id: string }) => j.id));
    }
    expect(seen.sort()).toEqual([...ids].sort());

    const found = await http.get('/api/v1/journals').query({ companyId: cid(), search: ' page TEST 4 ' }).set(auth(ctx.ref.users.auditor)).expect(200);
    expect(found.body).toMatchObject({ total: 1, items: [{ id: ids[4] }] });
  });

  it('pages the audit trail, newest first', async () => {
    const get = async (skip: number) => (await http.get('/api/v1/audit').query({ entityType: 'journal', take: 3, skip }).set(auth(ctx.ref.users.auditor)).expect(200)).body;
    const [a, b] = [await get(0), await get(3)];
    expect(a.total).toBeGreaterThanOrEqual(7);
    const seqs = [...a.items, ...b.items].map((r: { seq: string }) => Number(r.seq));
    expect(seqs).toHaveLength(6);
    expect(seqs).toEqual([...new Set(seqs)].sort((x, y) => y - x));
  });

  it('counts and totals the whole commitment list, not only the page shown', async () => {
    const commitment = (n: number, over: object) => ({
      companyId: cid(), facilityId: ctx.ref.facilities.nbo.id, source: 'REQUISITION' as const, sourceRef: `PAGE-${n}`, documentNo: `PR-PAGE-${n}`, description: 'Page test',
      currency: 'KES', commitDate: new Date('2026-11-10'), amount: '100.00', fxRate: '1', ...over,
    });
    await ctx.prisma.commitment.createMany({ data: [
      commitment(1, { relieved: '40.00' }), commitment(2, {}), commitment(3, { released: '100.00' }),
      commitment(4, { currency: 'USD', amount: '10.00', fxRate: '129.50' }), commitment(5, { currency: 'USD', fxRate: null }), commitment(6, { currency: 'USD', fxRate: null, released: '100.00' }),
    ] });
    const { body } = await http.get('/api/v1/budgets/commitments').query({ companyId: cid(), status: 'OPEN', take: 2 }).set(auth(ctx.ref.users.auditor)).expect(200);
    expect(body.items).toHaveLength(2);
    expect(body).toMatchObject({ total: 6, openBase: '1455.0000', waitingForRate: 1 });
  });

  it('answers with rows and a total on every paged list, and refuses a bad page', async () => {
    const lists: [string, keyof typeof ctx.ref.users, string][] = [
      ['/journals', 'auditor', 'items'], ['/audit', 'auditor', 'items'], ['/integration/inbox', 'controller', 'items'], ['/ap/invoices', 'auditor', 'items'], ['/ar/invoices', 'auditor', 'items'],
      ['/ar/claims', 'auditor', 'items'], ['/ar/remittances', 'auditor', 'items'], ['/budgets/commitments', 'auditor', 'items'], ['/privacy/access-log', 'auditor', 'entries'],
    ];
    for (const [path, who, rows] of lists) {
      const get = (q: object) => http.get(`/api/v1${path}`).query({ companyId: cid(), ...q }).set(auth(ctx.ref.users[who]));
      const { body } = await get({ take: 1, skip: 0 }).expect(200);
      expect(Array.isArray(body[rows])).toBe(true);
      expect(body[rows].length).toBeLessThanOrEqual(1);
      expect(typeof body.total).toBe('number');
      await get({ take: 'all' }).expect(400);
      await get({ skip: '-1' }).expect(400);
    }
  });
});
