import { Injectable, Logger } from '@nestjs/common';
import { CreditStatus as DbCreditStatus } from '@prisma/client';
import { CREDIT_STATUS_EVENT, CreditSettings, creditStatus, CreditStatusChangedEvent, d, Decimal, DEFAULT_CREDIT_SETTINGS, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { Conflict, DomainError, NotFound } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { assertApprovalLimit, daysBetween, dec, iso, itemOpen, s4 } from '../ar/ar-common';

const today = () => new Date().toISOString().slice(0, 10);
const OPEN_STATES = ['POSTED', 'PARTIALLY_SETTLED'] as const;

/**
 * Credit control (Increment 22): payer credit accounts with approved limits and review dates, the company's credit
 * thresholds, and the account status (active, on watch, suspended) from exposure and ageing. Every status change is
 * published for CliniTrack, which decides what to do with it (C7); FinTrack itself blocks nothing.
 */
@Injectable()
export class CreditService {
  private readonly log = new Logger(CreditService.name);
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly outbox: OutboxService) {}

  // ───────────── settings ─────────────

  async settingsFor(db: Tx | PrismaService, companyId: string): Promise<CreditSettings> {
    const r = await db.creditSettingsRow.findUnique({ where: { companyId } });
    if (!r) return { ...DEFAULT_CREDIT_SETTINGS };
    return { watchUtilisationPct: r.watchUtilisationPct.toString(), watchOverdueDays: r.watchOverdueDays, suspendOverdueDays: r.suspendOverdueDays, writeOffSecondApprovalAbove: r.writeOffSecondApprovalAbove.toString() };
  }

  async getSettings(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_READ, companyId);
    const row = await this.prisma.creditSettingsRow.findUnique({ where: { companyId } });
    return { ...(await this.settingsFor(this.prisma, companyId)), isDefault: !row, updatedAt: row?.updatedAt ?? null, updatedBy: row?.updatedBy ?? null };
  }

  async saveSettings(user: AuthUser, companyId: string, s: CreditSettings) {
    assertScope(user, Permission.CREDIT_ADMIN, companyId);
    if (s.suspendOverdueDays < s.watchOverdueDays) throw new DomainError('VALIDATION', 'Suspension days must be at least the watch days', 422);
    const pct = d(s.watchUtilisationPct);
    if (pct.lte(0) || pct.gt(100)) throw new DomainError('VALIDATION', 'Watch percentage must be above 0 and at most 100', 422);
    return this.prisma.tx(async (tx) => {
      const before = await this.settingsFor(tx, companyId);
      const data = { watchUtilisationPct: s.watchUtilisationPct, watchOverdueDays: s.watchOverdueDays, suspendOverdueDays: s.suspendOverdueDays, writeOffSecondApprovalAbove: s.writeOffSecondApprovalAbove, updatedBy: user.id, updatedAt: new Date() };
      await tx.creditSettingsRow.upsert({ where: { companyId }, update: data, create: { companyId, ...data } });
      await this.audit.record(tx, { actorId: user.id, action: 'CREDIT_SETTINGS_CHANGED', entityType: 'company', entityId: companyId, companyId, data: { before, after: s } });
      return this.settingsFor(tx, companyId);
    });
  }

  // ───────────── accounts ─────────────

  /** Every payer has a credit account; missing ones are created (no limit, not yet evaluated). */
  async ensureAccounts(db: Tx | PrismaService, companyId: string) {
    const payers = await db.payer.findMany({ where: { companyId }, select: { id: true } });
    if (payers.length) await db.creditAccount.createMany({ data: payers.map((p) => ({ companyId, payerId: p.id })), skipDuplicates: true });
  }

  async accounts(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_READ, companyId);
    await this.ensureAccounts(this.prisma, companyId);
    // A payer added since the last sweep is measured now rather than showing as active with nothing owed.
    if (await this.prisma.creditAccount.count({ where: { companyId, evaluatedAt: null } })) await this.evaluateCompany(companyId);
    const [rows, payers, pending, company] = await Promise.all([
      this.prisma.creditAccount.findMany({ where: { companyId } }),
      this.prisma.payer.findMany({ where: { companyId }, select: { id: true, code: true, name: true, type: true, creditTermsDays: true, active: true } }),
      this.prisma.creditReview.groupBy({ by: ['payerId'], where: { companyId, status: 'DRAFT' }, _count: true }),
      this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } }),
    ]);
    const pm = new Map(payers.map((p) => [p.id, p]));
    const pend = new Map(pending.map((p) => [p.payerId, p._count]));
    const now = today();
    return rows
      .map((a) => ({
        ...this.view(a, company.baseCurrency),
        payer: pm.get(a.payerId)!,
        pendingReviews: pend.get(a.payerId) ?? 0,
        reviewOverdue: !!a.reviewDate && iso(a.reviewDate) < now,
      }))
      .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || Number(b.exposure) - Number(a.exposure));
  }

  private view(a: { id: string; payerId: string; creditLimit: Decimal | { toString(): string } | null; reviewDate: Date | null; assessment: string | null; contactName: string | null; contactEmail: string | null; postalAddress: string | null; unbilledWip: { toString(): string }; unbilledWipAsOf: Date | null; status: DbCreditStatus; statusReason: string; statusSince: Date; exposure: { toString(): string }; oldestDaysPastDue: number; evaluatedAt: Date | null }, currency: string) {
    const limit = a.creditLimit === null ? null : dec(a.creditLimit as never);
    const exposure = dec(a.exposure as never);
    return {
      id: a.id, payerId: a.payerId, currency, creditLimit: limit ? s4(limit) : null, reviewDate: a.reviewDate ? iso(a.reviewDate) : null, assessment: a.assessment,
      contactName: a.contactName, contactEmail: a.contactEmail, postalAddress: a.postalAddress,
      unbilledWip: a.unbilledWip.toString(), unbilledWipAsOf: a.unbilledWipAsOf,
      status: a.status, statusReason: a.statusReason, statusSince: a.statusSince, exposure: s4(exposure), oldestDaysPastDue: a.oldestDaysPastDue, evaluatedAt: a.evaluatedAt,
      utilisationPct: limit && limit.gt(0) ? exposure.div(limit).times(100).toFixed(1) : null,
    };
  }

  async account(user: AuthUser, payerId: string) {
    const payer = await this.prisma.payer.findUnique({ where: { id: payerId } });
    if (!payer) throw NotFound('Payer', payerId);
    assertScope(user, Permission.AR_READ, payer.companyId);
    await this.ensureAccounts(this.prisma, payer.companyId);
    const [a, company, reviews, letters, plans] = await Promise.all([
      this.prisma.creditAccount.findUniqueOrThrow({ where: { companyId_payerId: { companyId: payer.companyId, payerId } } }),
      this.prisma.company.findUniqueOrThrow({ where: { id: payer.companyId }, select: { baseCurrency: true } }),
      this.prisma.creditReview.findMany({ where: { payerId }, orderBy: { proposedAt: 'desc' }, take: 50 }),
      this.prisma.arLetter.findMany({ where: { payerId }, orderBy: { createdAt: 'desc' }, take: 50, select: { id: true, letterNo: true, ruleCode: true, step: true, totalOverdue: true, currency: true, channel: true, status: true, toEmail: true, sentAt: true, printedAt: true, createdAt: true, lastError: true } }),
      this.prisma.paymentPlan.findMany({ where: { payerId }, orderBy: { proposedAt: 'desc' }, include: { instalments: { orderBy: { seq: 'asc' } } } }),
    ]);
    const names = await this.names([...reviews.flatMap((r) => [r.proposedBy, r.decidedBy])]);
    return {
      payer: { id: payer.id, code: payer.code, name: payer.name, type: payer.type, creditTermsDays: payer.creditTermsDays },
      account: this.view(a, company.baseCurrency),
      reviews: reviews.map((r) => ({ ...r, proposedByName: names.get(r.proposedBy) ?? null, decidedByName: r.decidedBy ? names.get(r.decidedBy) ?? null : null })),
      letters,
      plans,
    };
  }

  async updateContact(user: AuthUser, payerId: string, x: { contactName?: string | null; contactEmail?: string | null; postalAddress?: string | null }) {
    const payer = await this.prisma.payer.findUnique({ where: { id: payerId } });
    if (!payer) throw NotFound('Payer', payerId);
    assertScope(user, Permission.AR_MANAGE, payer.companyId);
    await this.ensureAccounts(this.prisma, payer.companyId);
    return this.prisma.tx(async (tx) => {
      const before = await tx.creditAccount.findUniqueOrThrow({ where: { companyId_payerId: { companyId: payer.companyId, payerId } } });
      const data = { contactName: x.contactName ?? null, contactEmail: x.contactEmail?.trim().toLowerCase() || null, postalAddress: x.postalAddress ?? null };
      const a = await tx.creditAccount.update({ where: { id: before.id }, data });
      await this.audit.record(tx, { actorId: user.id, action: 'CREDIT_CONTACT_CHANGED', entityType: 'ar_credit_account', entityId: a.id, companyId: payer.companyId, data: { payerCode: payer.code, before: { contactName: before.contactName, contactEmail: before.contactEmail, postalAddress: before.postalAddress }, after: data } });
      return a;
    });
  }

  // ───────────── reviews: limit, review date, assessment (maker-checker) ─────────────

  async proposeReview(user: AuthUser, x: { payerId: string; creditLimit: string; reviewDate: string; assessment: string }) {
    const payer = await this.prisma.payer.findUnique({ where: { id: x.payerId } });
    if (!payer) throw NotFound('Payer', x.payerId);
    assertScope(user, Permission.AR_MANAGE, payer.companyId);
    if (x.reviewDate <= today()) throw new DomainError('VALIDATION', 'The next review date must be in the future', 422);
    return this.prisma.tx(async (tx) => {
      const r = await tx.creditReview.create({ data: { companyId: payer.companyId, payerId: payer.id, creditLimit: x.creditLimit, reviewDate: new Date(x.reviewDate), assessment: x.assessment, proposedBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'CREDIT_REVIEW_PROPOSED', entityType: 'ar_credit_review', entityId: r.id, companyId: payer.companyId, data: { payerCode: payer.code, creditLimit: x.creditLimit, reviewDate: x.reviewDate } });
      return r;
    });
  }

  async reviews(user: AuthUser, companyId: string, status?: string) {
    assertScope(user, Permission.AR_READ, companyId);
    const rows = await this.prisma.creditReview.findMany({ where: { companyId, status: status as never }, orderBy: { proposedAt: 'desc' }, take: 200 });
    const payers = new Map((await this.prisma.payer.findMany({ where: { companyId }, select: { id: true, code: true, name: true } })).map((p) => [p.id, p]));
    const names = await this.names(rows.flatMap((r) => [r.proposedBy, r.decidedBy]));
    return rows.map((r) => ({ ...r, payer: payers.get(r.payerId) ?? null, proposedByName: names.get(r.proposedBy) ?? null, decidedByName: r.decidedBy ? names.get(r.decidedBy) ?? null : null }));
  }

  /** Approve (within the approver's AR_CREDIT_LIMIT approval limit) or reject; the proposer cannot decide. */
  async decideReview(user: AuthUser, id: string, approve: boolean, note?: string) {
    return this.prisma.tx(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM ar_credit_reviews WHERE id = ${id}::uuid FOR UPDATE`;
      if (!row) throw NotFound('Credit review', id);
      const r = await tx.creditReview.findUniqueOrThrow({ where: { id } });
      assertScope(user, Permission.AR_APPROVE, r.companyId);
      if (r.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `This review is ${r.status.toLowerCase()}`);
      if (r.proposedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who proposed a credit limit cannot approve or reject it', 403);
      if (!approve && (!note || note.trim().length < 3)) throw new DomainError('VALIDATION', 'Give a reason for rejecting', 422);
      const payer = await tx.payer.findUniqueOrThrow({ where: { id: r.payerId } });
      if (!approve) {
        await this.audit.record(tx, { actorId: user.id, action: 'CREDIT_REVIEW_REJECTED', entityType: 'ar_credit_review', entityId: id, companyId: r.companyId, data: { payerCode: payer.code, note } });
        return tx.creditReview.update({ where: { id }, data: { status: 'REJECTED', decidedBy: user.id, decidedAt: new Date(), decisionNote: note } });
      }
      await assertApprovalLimit(tx, user, r.companyId, 'AR_CREDIT_LIMIT', dec(r.creditLimit));
      await this.ensureAccounts(tx, r.companyId);
      await tx.creditAccount.update({ where: { companyId_payerId: { companyId: r.companyId, payerId: r.payerId } }, data: { creditLimit: r.creditLimit, reviewDate: r.reviewDate, assessment: r.assessment, approvedReviewId: r.id } });
      const out = await tx.creditReview.update({ where: { id }, data: { status: 'APPROVED', decidedBy: user.id, decidedAt: new Date(), decisionNote: note } });
      await this.audit.record(tx, { actorId: user.id, action: 'CREDIT_REVIEW_APPROVED', entityType: 'ar_credit_review', entityId: id, companyId: r.companyId, data: { payerCode: payer.code, creditLimit: r.creditLimit.toString(), reviewDate: iso(r.reviewDate), note: note ?? null } });
      await this.evaluateIn(tx, r.companyId, r.payerId, today(), user.id);
      return out;
    });
  }

  // ───────────── status ─────────────

  /** Exposure (open payer items at their booking rate plus reported unbilled work) and the oldest days past due (items not in dispute). */
  async measure(db: Tx | PrismaService, companyId: string, payerId: string, asOf: string) {
    const items = await db.arItem.findMany({ where: { companyId, party: 'PAYER', payerId, status: { in: [...OPEN_STATES] } }, select: { amount: true, amountSettled: true, amountCredited: true, amountWrittenOff: true, amountTransferred: true, fxRate: true, dueDate: true, controlState: true } });
    let open = d(0);
    let oldest = 0;
    const at = new Date(asOf);
    for (const i of items) {
      const o = itemOpen(i);
      if (o.lte(0)) continue;
      open = open.plus(o.times(dec(i.fxRate)));
      if (i.controlState !== 'DISPUTED') oldest = Math.max(oldest, daysBetween(i.dueDate, at));
    }
    return { open: open.toDecimalPlaces(4), oldest };
  }

  /** Re-evaluate one account inside a transaction; publishes fintrack.credit_status.changed when the status changes. */
  async evaluateIn(tx: Tx, companyId: string, payerId: string, asOf: string, actorId: string) {
    const [lock] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM ar_credit_accounts WHERE company_id = ${companyId}::uuid AND payer_id = ${payerId}::uuid FOR UPDATE`;
    if (!lock) return null;
    const a = await tx.creditAccount.findUniqueOrThrow({ where: { id: lock.id } });
    const settings = await this.settingsFor(tx, companyId);
    const m = await this.measure(tx, companyId, payerId, asOf);
    const exposure = m.open.plus(dec(a.unbilledWip));
    const limit = a.creditLimit === null ? null : dec(a.creditLimit);
    const st = creditStatus({ exposure, limit, maxOverdueDays: m.oldest, settings });
    const changed = st.status !== a.status;
    await tx.creditAccount.update({
      where: { id: a.id },
      data: { exposure: s4(exposure), oldestDaysPastDue: m.oldest, statusReason: st.reason, evaluatedAt: new Date(), ...(changed ? { status: st.status, statusSince: new Date() } : {}) },
    });
    if (changed) {
      const [payer, company] = await Promise.all([tx.payer.findUniqueOrThrow({ where: { id: payerId } }), tx.company.findUniqueOrThrow({ where: { id: companyId } })]);
      const payload: CreditStatusChangedEvent = CreditStatusChangedEvent.parse({
        company_code: company.code, payer_code: payer.code, payer_name: payer.name, status: st.status, previous_status: a.status, reason: st.reason,
        exposure: s4(exposure), credit_limit: limit ? s4(limit) : null, currency: company.baseCurrency, oldest_days_past_due: m.oldest, effective_at: new Date().toISOString(),
      });
      await this.outbox.add(tx, { aggregateType: 'payer_credit', aggregateId: payerId, eventType: CREDIT_STATUS_EVENT, payload: payload as unknown as Record<string, unknown> });
      await this.audit.record(tx, { actorId, action: 'CREDIT_STATUS_CHANGED', entityType: 'ar_credit_account', entityId: a.id, companyId, data: { payerCode: payer.code, from: a.status, to: st.status, reason: st.reason, exposure: s4(exposure) } });
    }
    return { status: st.status, previous: a.status, changed, reason: st.reason, exposure: s4(exposure), oldestDaysPastDue: m.oldest };
  }

  async evaluateCompany(companyId: string, asOf = today(), actorId = SYSTEM_ACTOR_ID) {
    await this.ensureAccounts(this.prisma, companyId);
    const accounts = await this.prisma.creditAccount.findMany({ where: { companyId }, select: { payerId: true } });
    let changed = 0;
    for (const a of accounts) {
      const r = await this.prisma.tx((tx) => this.evaluateIn(tx, companyId, a.payerId, asOf, actorId));
      if (r?.changed) changed++;
    }
    return { accounts: accounts.length, changed };
  }

  async evaluate(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_MANAGE, companyId);
    return this.evaluateCompany(companyId, today(), user.id);
  }

  /** Worker: every active company; one failing company does not stop the others. */
  async evaluateAll() {
    for (const c of await this.prisma.company.findMany({ where: { active: true }, select: { id: true } })) {
      try {
        await this.evaluateCompany(c.id);
      } catch (err) {
        this.log.error(err);
      }
    }
  }

  private async names(ids: (string | null)[]) {
    const list = [...new Set(ids.filter((x): x is string => !!x))];
    const rows = await this.prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, displayName: true } });
    return new Map(rows.map((u) => [u.id, u.displayName]));
  }
}

const STATUS_ORDER: Record<string, number> = { SUSPENDED: 0, WATCH: 1, ACTIVE: 2 };
