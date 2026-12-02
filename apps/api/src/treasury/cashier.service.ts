import { Injectable } from '@nestjs/common';
import { InboxEvent, Prisma } from '@prisma/client';
import { CashierSessionClosedPayload, d, Decimal, Permission, TENDERS, Tender, varianceKind } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { dec, iso, s4 } from '../cash/cash-common';
import { RulesService } from './rules.service';

/** Statement accounts each tender lands in. Cash is banked later, so it is balanced at the drawer only. */
const TENDER_ACCOUNT_KIND: Partial<Record<Tender, 'MPESA' | 'CARD'>> = { MPESA: 'MPESA', CARD: 'CARD' };

/**
 * Cashier drawer and M-PESA till balancing. CliniTrack sends each cashier session's closing totals by tender: what its
 * system expected and what the cashier counted. FinTrack compares the count with the expected total (drawer), and the
 * expected total with the patient receipts FinTrack holds for that session (receipts). Per facility and day, M-PESA
 * and card receipts are compared with the till and card statement lines. Differences beyond the tolerance in the rules
 * table are listed as shortages or overages.
 */
@Injectable()
export class CashierService {
  constructor(private readonly prisma: PrismaService, private readonly rules: RulesService, private readonly audit: AuditService) {}

  async ingest(tx: Tx, ev: InboxEvent, f: { id: string; companyId: string; company: { baseCurrency: string } }, p: CashierSessionClosedPayload): Promise<HandlerResult> {
    if (p.closed_at < p.opened_at) throw new NonRetryableError('The session closed before it opened');
    const version = ev.sourceVersion ?? 1;
    const existing = await tx.cashierSession.findUnique({ where: { companyId_sourceId: { companyId: f.companyId, sourceId: p.session_id } } });
    if (existing && existing.facilityId !== f.id) throw new NonRetryableError(`Session ${p.session_id} belongs to another facility`);
    if (existing && existing.version >= version) return { traces: [{ targetType: 'CASHIER_SESSION', targetId: existing.id }] };
    const data = { cashierRef: p.cashier_ref, cashierName: p.cashier_name ?? null, tillRef: p.till_ref ?? null, businessDate: new Date(p.business_date), openedAt: new Date(p.opened_at), closedAt: new Date(p.closed_at), currency: p.currency.toUpperCase(), version };
    const s = existing
      ? await tx.cashierSession.update({ where: { id: existing.id }, data: { ...data, reviewedBy: null, reviewedAt: null, reviewNote: null } })
      : await tx.cashierSession.create({ data: { ...data, companyId: f.companyId, facilityId: f.id, sourceId: p.session_id } });
    if (existing) await tx.cashierSessionTender.deleteMany({ where: { sessionId: s.id } });
    await tx.cashierSessionTender.createMany({ data: p.totals.map((t) => ({ sessionId: s.id, tender: t.tender, expected: t.expected, counted: t.counted, receipts: t.receipts ?? null })) });
    return { traces: [{ targetType: 'CASHIER_SESSION', targetId: s.id }] };
  }

  private async receiptsBySession(db: Tx | PrismaService, companyId: string, refs: string[]) {
    if (!refs.length) return new Map<string, Map<string, Decimal>>();
    const rows = await db.$queryRaw<{ ref: string; method: string; total: Prisma.Decimal; n: number }[]>`
      SELECT cashier_session_ref AS ref, method::text AS method, SUM(amount) AS total, COUNT(*)::int AS n
        FROM ar_remittances WHERE company_id = ${companyId}::uuid AND party = 'PATIENT' AND cashier_session_ref = ANY(${refs})
       GROUP BY cashier_session_ref, method`;
    const out = new Map<string, Map<string, Decimal>>();
    for (const r of rows) {
      const m = out.get(r.ref) ?? new Map<string, Decimal>();
      m.set(r.method, dec(r.total));
      out.set(r.ref, m);
    }
    return out;
  }

  private async shape(db: Tx | PrismaService, companyId: string, sessions: (Prisma.CashierSessionGetPayload<{ include: { tenders: true } }>)[]) {
    const receipts = await this.receiptsBySession(db, companyId, sessions.map((s) => s.sourceId));
    const facilities = new Map((await db.facility.findMany({ where: { companyId }, select: { id: true, code: true, name: true } })).map((f) => [f.id, f]));
    const tol = new Map<string, Decimal>();
    for (const fid of new Set(sessions.map((s) => s.facilityId))) tol.set(fid, await this.rules.value(db, companyId, 'CASHIER_VARIANCE_TOLERANCE', fid));
    return sessions.map((s) => {
      const t = tol.get(s.facilityId)!;
      const tenders = TENDERS.filter((x) => s.tenders.some((y) => y.tender === x)).map((tender) => {
        const row = s.tenders.find((y) => y.tender === tender)!;
        const expected = dec(row.expected);
        const counted = dec(row.counted);
        const inFinTrack = receipts.get(s.sourceId)?.get(tender) ?? d(0);
        const drawer = counted.minus(expected);
        const rec = inFinTrack.minus(expected);
        return { tender, expected: s4(expected), counted: s4(counted), receipts: row.receipts, inFinTrack: s4(inFinTrack), drawerDifference: s4(drawer), drawer: varianceKind(drawer, t), receiptsDifference: s4(rec), receiptsCheck: varianceKind(rec, t) };
      });
      const short = tenders.filter((x) => x.drawer === 'SHORT').reduce((a, x) => a.plus(d(x.drawerDifference)), d(0));
      const over = tenders.filter((x) => x.drawer === 'OVER').reduce((a, x) => a.plus(d(x.drawerDifference)), d(0));
      return {
        id: s.id, sessionId: s.sourceId, facility: facilities.get(s.facilityId) ?? null, cashierRef: s.cashierRef, cashierName: s.cashierName, tillRef: s.tillRef,
        businessDate: iso(s.businessDate), openedAt: s.openedAt, closedAt: s.closedAt, currency: s.currency, version: s.version, tolerance: s4(t),
        tenders, shortage: s4(short), overage: s4(over),
        status: tenders.some((x) => x.drawer !== 'OK' || x.receiptsCheck !== 'OK') ? 'EXCEPTION' : 'BALANCED',
        reviewedBy: s.reviewedBy, reviewedAt: s.reviewedAt, reviewNote: s.reviewNote,
      };
    });
  }

  async list(user: AuthUser, q: { companyId: string; from?: string; to?: string; facilityId?: string; exceptionsOnly?: boolean }) {
    assertScope(user, Permission.CASH_READ, q.companyId, q.facilityId ?? null);
    const rows = await this.prisma.cashierSession.findMany({
      where: { companyId: q.companyId, facilityId: q.facilityId, businessDate: { gte: q.from ? new Date(q.from) : undefined, lte: q.to ? new Date(q.to) : undefined } },
      include: { tenders: true }, orderBy: [{ businessDate: 'desc' }, { closedAt: 'desc' }], take: 500,
    });
    const out = await this.shape(this.prisma, q.companyId, rows);
    const names = new Map((await this.prisma.user.findMany({ where: { id: { in: out.map((s) => s.reviewedBy).filter((x): x is string => !!x) } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    return out.map((s) => ({ ...s, reviewedByName: s.reviewedBy ? names.get(s.reviewedBy) ?? null : null })).filter((s) => !q.exceptionsOnly || s.status === 'EXCEPTION');
  }

  async review(user: AuthUser, id: string, note: string) {
    const s = await this.prisma.cashierSession.findUnique({ where: { id }, include: { tenders: true } });
    if (!s) throw NotFound('Cashier session', id);
    assertScope(user, Permission.CASH_MANAGE, s.companyId, s.facilityId);
    if (!note || note.trim().length < 3) throw new DomainError('VALIDATION', 'Say what was found', 422);
    return this.prisma.tx(async (tx) => {
      const [view] = await this.shape(tx, s.companyId, [s]);
      await this.audit.record(tx, { actorId: user.id, action: 'CASHIER_SESSION_REVIEWED', entityType: 'tr_cashier_session', entityId: id, companyId: s.companyId, data: { sessionId: s.sourceId, status: view.status, shortage: view.shortage, overage: view.overage, note } });
      return tx.cashierSession.update({ where: { id }, data: { reviewedBy: user.id, reviewedAt: new Date(), reviewNote: note } });
    });
  }

  /** Per facility and day: M-PESA and card counted at the tills, receipts in FinTrack, and money on the statements. */
  async tills(user: AuthUser, q: { companyId: string; from: string; to: string; facilityId?: string }) {
    assertScope(user, Permission.CASH_READ, q.companyId, q.facilityId ?? null);
    const [counted, receipts, statements, facilities] = await Promise.all([
      this.prisma.$queryRaw<{ facility_id: string; day: Date; tender: string; counted: Prisma.Decimal; sessions: number }[]>`
        SELECT s.facility_id, s.business_date AS day, t.tender, SUM(t.counted) AS counted, COUNT(DISTINCT s.id)::int AS sessions
          FROM tr_cashier_sessions s JOIN tr_cashier_session_tenders t ON t.session_id = s.id
         WHERE s.company_id = ${q.companyId}::uuid AND s.business_date BETWEEN ${q.from}::date AND ${q.to}::date AND t.tender IN ('MPESA', 'CARD')
         GROUP BY s.facility_id, s.business_date, t.tender`,
      this.prisma.$queryRaw<{ facility_id: string; day: Date; tender: string; total: Prisma.Decimal }[]>`
        SELECT facility_id, received_date AS day, method::text AS tender, SUM(amount) AS total
          FROM ar_remittances WHERE company_id = ${q.companyId}::uuid AND party = 'PATIENT' AND method IN ('MPESA', 'CARD') AND facility_id IS NOT NULL
           AND received_date BETWEEN ${q.from}::date AND ${q.to}::date
         GROUP BY facility_id, received_date, method`,
      this.prisma.$queryRaw<{ facility_id: string; day: Date; tender: string; total: Prisma.Decimal }[]>`
        SELECT b.facility_id, l.txn_date AS day, b.kind::text AS tender, SUM(l.amount) AS total
          FROM cb_statement_lines l JOIN cb_bank_accounts b ON b.id = l.bank_account_id
         WHERE b.company_id = ${q.companyId}::uuid AND b.kind IN ('MPESA', 'CARD') AND b.facility_id IS NOT NULL AND l.amount > 0
           AND l.txn_date BETWEEN ${q.from}::date AND ${q.to}::date
         GROUP BY b.facility_id, l.txn_date, b.kind`,
      this.prisma.facility.findMany({ where: { companyId: q.companyId }, select: { id: true, code: true, name: true } }),
    ]);
    const key = (f: string, day: Date, t: string) => `${f}|${iso(day)}|${t}`;
    const all = new Map<string, { facilityId: string; day: string; tender: string; counted: Decimal; sessions: number; receipts: Decimal; statement: Decimal; hasStatement: boolean }>();
    const get = (f: string, day: Date, t: string) => {
      const k = key(f, day, t);
      if (!all.has(k)) all.set(k, { facilityId: f, day: iso(day), tender: t, counted: d(0), sessions: 0, receipts: d(0), statement: d(0), hasStatement: false });
      return all.get(k)!;
    };
    for (const r of counted) { const x = get(r.facility_id, r.day, r.tender); x.counted = dec(r.counted); x.sessions = r.sessions; }
    for (const r of receipts) get(r.facility_id, r.day, r.tender).receipts = dec(r.total);
    for (const r of statements) { const x = get(r.facility_id, r.day, r.tender); x.statement = dec(r.total); x.hasStatement = true; }
    const fm = new Map(facilities.map((f) => [f.id, f]));
    const rows = [];
    for (const x of [...all.values()].filter((v) => !q.facilityId || v.facilityId === q.facilityId).sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.tender < b.tender ? -1 : 1))) {
      const tol = await this.rules.value(this.prisma, q.companyId, 'CASHIER_VARIANCE_TOLERANCE', x.facilityId);
      const diff = x.statement.minus(x.receipts);
      rows.push({
        facility: fm.get(x.facilityId) ?? null, day: x.day, tender: x.tender, sessions: x.sessions, counted: s4(x.counted), receipts: s4(x.receipts),
        statement: x.hasStatement ? s4(x.statement) : null, statementDifference: x.hasStatement ? s4(diff) : null, check: x.hasStatement ? varianceKind(diff, tol) : 'NO_STATEMENT',
      });
    }
    return rows;
  }
}
