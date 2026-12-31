import { Injectable } from '@nestjs/common';
import { Prisma, TariffCostKind } from '@prisma/client';
import { costOf, d, effectiveOnApproval, marginOf, Permission, resolvePrice, TARIFF_PUBLISHED_EVENT, TariffPublishedPayload } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { RulesService } from '../treasury/rules.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { Conflict, DomainError, Forbidden, isUniqueViolation, NotFound } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { nextDocNo } from '../payroll/payroll-common';
import { CatalogueService, today } from './catalogue.service';
import { cliniTrackTarget } from './clinitrack-connection';

const iso = (x: Date) => x.toISOString().slice(0, 10);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT = /^\d{1,16}(\.\d{1,4})?$/;

export interface CostInput { kind: TariffCostKind; ref: string; description?: string; quantity: string; unitCost?: string }
export interface LineInput { serviceId: string; payerId?: string | null; schemeCode?: string | null; proposedPrice: string; note?: string; costs?: CostInput[] }

/**
 * Price change requests (Increment 25). The Tariff & Costing team drafts a request with the proposed fee and its direct
 * costs per service and payer; the Tariff Committee approves it. Prices are written only when the last required
 * committee approval arrives, start on the requested date (or the approval date when that has passed) and are published
 * to CliniTrack through the outbox in the same transaction.
 *
 * With CliniTrack connected (clinitrack-connection.ts) CliniTrack owns the price list, so the approved prices are
 * written only when it accepts them (TariffSyncService sends them); if it refuses, FinTrack's prices stay as they are.
 */
@Injectable()
export class TariffChangesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly rules: RulesService,
    private readonly catalogue: CatalogueService,
  ) {}

  async list(user: AuthUser, companyId: string, status?: string) {
    assertScope(user, Permission.TARIFF_READ, companyId);
    const rows = await this.prisma.trfChangeRequest.findMany({
      where: { companyId, ...(status ? { status: status as never } : {}) },
      include: { _count: { select: { lines: true } }, approvals: { select: { userId: true, decision: true } } },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const names = await this.catalogue.names(rows.map((r) => r.requestedBy));
    return {
      canManage: hasScopedPermission(user, Permission.TARIFF_MANAGE, companyId),
      canApprove: hasScopedPermission(user, Permission.TARIFF_APPROVE, companyId),
      requests: rows.map((r) => ({
        id: r.id, requestNo: r.requestNo, title: r.title, status: r.status, currency: r.currency, effectiveFrom: iso(r.effectiveFrom), appliedFrom: r.appliedFrom ? iso(r.appliedFrom) : null,
        clinitrackStatus: r.clinitrackStatus, lines: r._count.lines, approvals: r.approvals.filter((a) => a.decision === 'APPROVE').length, approvalsRequired: r.approvalsRequired,
        requestedBy: names.get(r.requestedBy) ?? r.requestedBy, createdAt: r.createdAt, submittedAt: r.submittedAt, decidedAt: r.decidedAt, publishedAt: r.publishedAt,
        awaitingMe: r.status === 'SUBMITTED' && r.requestedBy !== user.id && !r.approvals.some((a) => a.userId === user.id) && hasScopedPermission(user, Permission.TARIFF_APPROVE, companyId),
      })),
    };
  }

  async create(user: AuthUser, x: { companyId: string; title: string; reason: string; effectiveFrom: string; currency?: string; reviewId?: string | null }) {
    assertScope(user, Permission.TARIFF_MANAGE, x.companyId);
    if (!DATE.test(x.effectiveFrom)) throw new DomainError('VALIDATION', 'The effective date must be YYYY-MM-DD', 422);
    if (x.effectiveFrom < today()) throw new DomainError('VALIDATION', 'A price change starts today or later', 422);
    if (!x.title?.trim() || !x.reason?.trim()) throw new DomainError('VALIDATION', 'A title and a reason are needed', 422);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: x.companyId }, select: { baseCurrency: true } });
    if (x.reviewId) {
      const rv = await this.prisma.trfReview.findUnique({ where: { id: x.reviewId } });
      if (!rv || rv.companyId !== x.companyId) throw NotFound('Review', x.reviewId);
    }
    return this.prisma.tx(async (tx) => {
      const requestNo = await nextDocNo(tx, x.companyId, 'TARIFF_CHANGE', 'TCR');
      const r = await tx.trfChangeRequest.create({
        data: { companyId: x.companyId, requestNo, title: x.title.trim(), reason: x.reason.trim(), currency: (x.currency ?? company.baseCurrency).toUpperCase(), effectiveFrom: new Date(x.effectiveFrom), reviewId: x.reviewId ?? null, requestedBy: user.id },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_CHANGE_CREATED', entityType: 'trf_change_request', entityId: r.id, companyId: x.companyId, data: { requestNo, effectiveFrom: x.effectiveFrom } });
      return { id: r.id, requestNo };
    });
  }

  async get(user: AuthUser, id: string) {
    const r = await this.prisma.trfChangeRequest.findUnique({
      where: { id },
      include: { lines: { include: { costs: { orderBy: { kind: 'asc' } } } }, approvals: { orderBy: { decidedAt: 'asc' } } },
    });
    if (!r) throw NotFound('Change request', id);
    assertScope(user, Permission.TARIFF_READ, r.companyId);
    const services = new Map((await this.prisma.trfService.findMany({ where: { id: { in: r.lines.map((l) => l.serviceId) } } })).map((s) => [s.id, s]));
    const payers = await this.catalogue.payerCodes(r.companyId);
    const names = await this.catalogue.names([r.requestedBy, ...r.approvals.map((a) => a.userId)]);
    const canManage = hasScopedPermission(user, Permission.TARIFF_MANAGE, r.companyId);
    const canApprove = hasScopedPermission(user, Permission.TARIFF_APPROVE, r.companyId);
    const approvals = r.approvals.filter((a) => a.decision === 'APPROVE').length;
    const required = r.approvalsRequired ?? (await this.rules.value(this.prisma, r.companyId, 'TARIFF_COMMITTEE_APPROVALS')).toNumber();
    const lines = r.lines
      .map((l) => {
        const s = services.get(l.serviceId)!;
        const costs = l.costs.map((c) => ({ id: c.id, kind: c.kind, ref: c.ref, description: c.description, quantity: c.quantity.toString(), unitCost: c.unitCost.toFixed(2), cost: costOf({ kind: c.kind, quantity: c.quantity.toString(), unitCost: c.unitCost.toString() }).toFixed(2) }));
        const m = marginOf(l.proposedPrice.toString(), l.costs.map((c) => ({ kind: c.kind, quantity: c.quantity.toString(), unitCost: c.unitCost.toString() })));
        const change = l.currentPrice ? d(l.proposedPrice.toString()).minus(l.currentPrice.toString()) : null;
        return {
          id: l.id, serviceId: s.id, serviceCode: s.code, serviceName: s.name, category: s.category,
          payer: l.payerId ? payers.get(l.payerId) ?? null : null, schemeCode: l.schemeCode,
          currentPrice: l.currentPrice?.toFixed(2) ?? null, proposedPrice: l.proposedPrice.toFixed(2),
          change: change?.toFixed(2) ?? null, changePct: change && !d(l.currentPrice!.toString()).isZero() ? change.div(l.currentPrice!.toString()).times(100).toFixed(2) : null,
          note: l.note, costs, ...m,
        };
      })
      .sort((a, b) => a.serviceCode.localeCompare(b.serviceCode) || (a.payer?.code ?? '').localeCompare(b.payer?.code ?? ''));
    const mine = r.requestedBy === user.id;
    const decidedByMe = r.approvals.some((a) => a.userId === user.id);
    return {
      id: r.id, companyId: r.companyId, requestNo: r.requestNo, title: r.title, reason: r.reason, currency: r.currency, status: r.status,
      effectiveFrom: iso(r.effectiveFrom), appliedFrom: r.appliedFrom ? iso(r.appliedFrom) : null, reviewId: r.reviewId,
      requestedBy: names.get(r.requestedBy) ?? r.requestedBy, createdAt: r.createdAt, submittedAt: r.submittedAt, decidedAt: r.decidedAt, publishedAt: r.publishedAt, returnNote: r.returnNote,
      clinitrackStatus: r.clinitrackStatus, clinitrackNote: r.clinitrackNote, canResend: r.clinitrackStatus === 'REFUSED' && canManage,
      approvalsRequired: required, approvalsSoFar: approvals,
      approvals: r.approvals.map((a) => ({ name: names.get(a.userId) ?? a.userId, decision: a.decision, note: a.note, decidedAt: a.decidedAt })),
      lines,
      payers: [...payers.values()].sort((a, b) => a.code.localeCompare(b.code)),
      canEdit: r.status === 'DRAFT' && canManage,
      canSubmit: r.status === 'DRAFT' && canManage && r.lines.length > 0,
      canWithdraw: (r.status === 'DRAFT' || r.status === 'SUBMITTED') && (mine || canManage),
      canDecide: r.status === 'SUBMITTED' && canApprove && !mine && !decidedByMe,
      whyNotDecide: r.status !== 'SUBMITTED' || !canApprove ? null : mine ? 'You proposed this change, so another committee member decides it' : decidedByMe ? 'You have already recorded your decision' : null,
    };
  }

  private async load(id: string) {
    const r = await this.prisma.trfChangeRequest.findUnique({ where: { id } });
    if (!r) throw NotFound('Change request', id);
    return r;
  }

  private draftOnly(r: { status: string; requestNo: string }) {
    if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `${r.requestNo} is ${r.status.toLowerCase()}; only a draft can change`, 409);
  }

  /** Adds a service price line with its direct costs. Item and staff costs default to the cost list in force on the effective date. */
  async addLine(user: AuthUser, id: string, x: LineInput) {
    const r = await this.load(id);
    assertScope(user, Permission.TARIFF_MANAGE, r.companyId);
    this.draftOnly(r);
    if (!AMOUNT.test(x.proposedPrice ?? '')) throw new DomainError('VALIDATION', 'The proposed price must be an amount', 422);
    const s = await this.prisma.trfService.findUnique({ where: { id: x.serviceId } });
    if (!s || s.companyId !== r.companyId) throw NotFound('Service', x.serviceId);
    if (!s.active) throw new DomainError('VALIDATION', `${s.code} is inactive in the chargemaster`, 422);
    if (x.schemeCode && !x.payerId) throw new DomainError('VALIDATION', 'A scheme price needs a payer', 422);
    if (x.payerId) {
      const p = await this.prisma.payer.findUnique({ where: { id: x.payerId } });
      if (!p || p.companyId !== r.companyId) throw NotFound('Payer', x.payerId);
    }
    if (cliniTrackTarget()) await this.assertInCliniTrack(s, x);
    const date = iso(r.effectiveFrom);
    const costs: { kind: TariffCostKind; ref: string; description: string; quantity: string; unitCost: string }[] = [];
    for (const [i, c] of (x.costs ?? []).entries()) {
      if (!['ITEM', 'STAFF', 'OTHER'].includes(c.kind)) throw new DomainError('VALIDATION', `Cost ${i + 1}: unknown kind`, 422);
      if (!c.ref?.trim()) throw new DomainError('VALIDATION', `Cost ${i + 1}: a reference is needed`, 422);
      if (!/^\d{1,12}(\.\d{1,4})?$/.test(c.quantity ?? '') || d(c.quantity).lte(0)) throw new DomainError('VALIDATION', `Cost ${i + 1}: quantity must be more than zero`, 422);
      if (c.unitCost != null && c.unitCost !== '' && !AMOUNT.test(c.unitCost)) throw new DomainError('VALIDATION', `Cost ${i + 1}: unit cost must be an amount`, 422);
      let unitCost = c.unitCost || null;
      let description = c.description?.trim() || '';
      if (c.kind === 'ITEM' && !unitCost) {
        const ic = await this.catalogue.itemCost(this.prisma, r.companyId, c.ref, date);
        if (!ic) throw new DomainError('NO_COST', `Cost ${i + 1}: item ${c.ref} has no cost on ${date}; add it to the item cost list or enter a unit cost`, 422);
        unitCost = ic.unitCost.toString();
        description ||= `${ic.name} (${ic.unit})`;
      }
      if (c.kind === 'STAFF' && !unitCost) {
        const sr = await this.catalogue.staffRate(this.prisma, r.companyId, c.ref, date);
        if (!sr) throw new DomainError('NO_COST', `Cost ${i + 1}: no approved hourly rate for ${c.ref} on ${date}`, 422);
        unitCost = sr.hourlyRate.toString();
        description ||= `${sr.name} (minutes)`;
      }
      if (!unitCost) throw new DomainError('VALIDATION', `Cost ${i + 1}: a unit cost is needed`, 422);
      costs.push({ kind: c.kind, ref: c.ref.trim(), description: description || c.ref.trim(), quantity: c.quantity, unitCost });
    }
    const views = (await this.catalogue.priceViews(this.prisma, r.companyId, [s.id])).get(s.id) ?? [];
    const current = resolvePrice(views.filter((v) => v.currency === r.currency), { payerId: x.payerId ?? null, schemeCode: x.schemeCode ?? null, date });
    try {
      return await this.prisma.tx(async (tx) => {
        const line = await tx.trfChangeLine.create({
          data: { requestId: r.id, serviceId: s.id, payerId: x.payerId ?? null, schemeCode: x.schemeCode?.trim() || null, currentPrice: current?.unitPrice ?? null, proposedPrice: x.proposedPrice, note: x.note?.trim() || null },
        });
        for (const c of costs) await tx.trfCostLine.create({ data: { lineId: line.id, ...c } });
        await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_CHANGE_LINE_ADDED', entityType: 'trf_change_request', entityId: r.id, companyId: r.companyId, data: { service: s.code, payerId: x.payerId ?? null, schemeCode: x.schemeCode ?? null, proposedPrice: x.proposedPrice, costs: costs.length } });
        return { id: line.id };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw Conflict('DUPLICATE_LINE', `${s.code} already has a line for that payer and scheme in ${r.requestNo}`);
      throw e;
    }
  }

  /** What CliniTrack would refuse is said now, before the committee spends time on it. */
  private async assertInCliniTrack(s: { id: string; code: string; companyId: string; pricesAsOf: Date | null }, x: LineInput) {
    if (!/^\d{1,9}(\.\d{1,2})?$/.test(x.proposedPrice)) throw new DomainError('VALIDATION', 'CliniTrack takes prices with at most 2 decimals', 422);
    if (!s.pricesAsOf) throw new DomainError('NOT_IN_CLINITRACK', `${s.code} is not on CliniTrack's price list, so its price cannot change there. Add it in CliniTrack first`, 422);
    if (!x.payerId) return;
    const schemeCode = x.schemeCode?.trim() || null;
    if (await this.prisma.trfPrice.count({ where: { companyId: s.companyId, payerId: x.payerId, schemeCode, source: 'CLINITRACK' } })) return;
    const p = await this.prisma.payer.findUniqueOrThrow({ where: { id: x.payerId }, select: { code: true } });
    throw new DomainError('NOT_IN_CLINITRACK', schemeCode ? `CliniTrack has no separate tariff for ${p.code} scheme ${schemeCode}; leave the scheme empty to change ${p.code}'s price` : `${p.code} has no tariff of its own in CliniTrack and pays the cash prices. Create its tariff in CliniTrack first`, 422);
  }

  async removeLine(user: AuthUser, lineId: string) {
    const l = await this.prisma.trfChangeLine.findUnique({ where: { id: lineId }, include: { request: true } });
    if (!l) throw NotFound('Change line', lineId);
    assertScope(user, Permission.TARIFF_MANAGE, l.request.companyId);
    this.draftOnly(l.request);
    return this.prisma.tx(async (tx) => {
      await tx.trfCostLine.deleteMany({ where: { lineId } });
      await tx.trfChangeLine.delete({ where: { id: lineId } });
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_CHANGE_LINE_REMOVED', entityType: 'trf_change_request', entityId: l.requestId, companyId: l.request.companyId, data: { lineId } });
      return { removed: true };
    });
  }

  /** Sends a draft to the Tariff Committee. The number of approvals needed is fixed from the rules table now. */
  async submit(user: AuthUser, id: string) {
    const r = await this.load(id);
    assertScope(user, Permission.TARIFF_MANAGE, r.companyId);
    this.draftOnly(r);
    if (iso(r.effectiveFrom) < today()) throw new DomainError('VALIDATION', 'The effective date has passed; start a new request from today or later', 422);
    const lines = await this.prisma.trfChangeLine.count({ where: { requestId: id } });
    if (!lines) throw new DomainError('VALIDATION', 'Add at least one price before sending to the committee', 422);
    const required = (await this.rules.value(this.prisma, r.companyId, 'TARIFF_COMMITTEE_APPROVALS')).toNumber();
    return this.prisma.tx(async (tx) => {
      await tx.trfChangeRequest.update({ where: { id }, data: { status: 'SUBMITTED', submittedAt: new Date(), approvalsRequired: required, returnNote: null } });
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_CHANGE_SUBMITTED', entityType: 'trf_change_request', entityId: id, companyId: r.companyId, data: { requestNo: r.requestNo, lines, approvalsRequired: required } });
      return { id, status: 'SUBMITTED', approvalsRequired: required };
    });
  }

  async withdraw(user: AuthUser, id: string, note?: string) {
    const r = await this.load(id);
    assertScope(user, Permission.TARIFF_READ, r.companyId);
    if (r.requestedBy !== user.id && !hasScopedPermission(user, Permission.TARIFF_MANAGE, r.companyId)) throw Forbidden('Only the requester or the tariff team can withdraw a request');
    if (r.status !== 'DRAFT' && r.status !== 'SUBMITTED') throw new DomainError('INVALID_STATUS', `${r.requestNo} is already ${r.status.toLowerCase()}`, 409);
    return this.prisma.tx(async (tx) => {
      await tx.$queryRaw`SELECT id FROM trf_change_requests WHERE id = ${id}::uuid FOR UPDATE`;
      const fresh = await tx.trfChangeRequest.findUniqueOrThrow({ where: { id } });
      if (fresh.status !== 'DRAFT' && fresh.status !== 'SUBMITTED') throw new DomainError('INVALID_STATUS', `${r.requestNo} is already ${fresh.status.toLowerCase()}`, 409);
      await tx.trfChangeRequest.update({ where: { id }, data: { status: 'WITHDRAWN', decidedAt: new Date(), returnNote: note?.trim() || null } });
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_CHANGE_WITHDRAWN', entityType: 'trf_change_request', entityId: id, companyId: r.companyId, data: { requestNo: r.requestNo, note: note ?? null } });
      return { id, status: 'WITHDRAWN' };
    });
  }

  /**
   * A committee member's decision. A rejection is final and needs a note. When the approvals reach the number fixed at
   * submission, the prices are written and published to CliniTrack in the same transaction.
   */
  async decide(user: AuthUser, id: string, decision: 'APPROVE' | 'REJECT', note?: string) {
    const r = await this.load(id);
    assertScope(user, Permission.TARIFF_APPROVE, r.companyId);
    if (r.requestedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who proposed a price change cannot decide it', 403);
    if (decision === 'REJECT' && !note?.trim()) throw new DomainError('VALIDATION', 'Say why the change is rejected', 422);
    return this.prisma.tx(async (tx) => {
      await tx.$queryRaw`SELECT id FROM trf_change_requests WHERE id = ${id}::uuid FOR UPDATE`;
      const fresh = await tx.trfChangeRequest.findUniqueOrThrow({ where: { id }, include: { lines: true, approvals: true } });
      if (fresh.status !== 'SUBMITTED') throw new DomainError('INVALID_STATUS', `${r.requestNo} is ${fresh.status.toLowerCase()}, not waiting for the committee`, 409);
      if (fresh.approvals.some((a) => a.userId === user.id)) throw Conflict('ALREADY_DECIDED', 'You have already recorded your decision on this request');
      await tx.trfApproval.create({ data: { requestId: id, userId: user.id, decision, note: note?.trim() || null } });
      const now = new Date();
      if (decision === 'REJECT') {
        await tx.trfChangeRequest.update({ where: { id }, data: { status: 'REJECTED', decidedAt: now, returnNote: note!.trim() } });
        await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_CHANGE_REJECTED', entityType: 'trf_change_request', entityId: id, companyId: r.companyId, data: { requestNo: r.requestNo, note } });
        return { id, status: 'REJECTED' as const, approvals: fresh.approvals.filter((a) => a.decision === 'APPROVE').length };
      }
      const approvals = fresh.approvals.filter((a) => a.decision === 'APPROVE').length + 1;
      const required = fresh.approvalsRequired ?? 2;
      await this.audit.record(tx, { actorId: user.id, action: 'TARIFF_CHANGE_APPROVAL', entityType: 'trf_change_request', entityId: id, companyId: r.companyId, data: { requestNo: r.requestNo, approvals, required, note: note ?? null } });
      if (approvals < required) return { id, status: 'SUBMITTED' as const, approvals };
      const applied = await this.apply(tx, fresh, now);
      return { id, status: 'APPROVED' as const, approvals, appliedFrom: applied };
    });
  }

  private async writePrices(tx: Tx, r: Prisma.TrfChangeRequestGetPayload<{ include: { lines: true } }>, appliedFrom: string) {
    for (const l of r.lines) {
      await tx.trfPrice.create({ data: { companyId: r.companyId, serviceId: l.serviceId, payerId: l.payerId, schemeCode: l.schemeCode, currency: r.currency, unitPrice: l.proposedPrice, effectiveFrom: new Date(appliedFrom), changeRequestId: r.id, createdAt: new Date() } });
    }
  }

  /** CliniTrack accepted the change: its prices now count in FinTrack too. */
  async confirmed(id: string) {
    return this.prisma.tx(async (tx) => {
      const { companyId } = await tx.trfChangeRequest.findUniqueOrThrow({ where: { id }, select: { companyId: true } });
      // The same lock as CliniTrack's own price updates, one of which may be bringing this change back.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`trf-prices|${companyId}`}, 0))`;
      const r = await tx.trfChangeRequest.findUniqueOrThrow({ where: { id }, include: { lines: true } });
      if (r.clinitrackStatus !== 'PENDING') return;
      const appliedFrom = effectiveOnApproval(iso(r.appliedFrom ?? r.effectiveFrom), today());
      await this.writePrices(tx, r, appliedFrom);
      await tx.trfChangeRequest.update({ where: { id }, data: { clinitrackStatus: 'ACCEPTED', clinitrackNote: null, publishedAt: new Date(), appliedFrom: new Date(appliedFrom) } });
      await this.audit.record(tx, { actorId: SYSTEM_ACTOR_ID, action: 'TARIFF_PUBLISHED', entityType: 'trf_change_request', entityId: id, companyId, data: { requestNo: r.requestNo, appliedFrom, prices: r.lines.length, acceptedBy: 'CLINITRACK' } });
    });
  }

  /** CliniTrack will not make the change: nothing changes in FinTrack either, and the tariff team sees why. */
  async refused(id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const n = await tx.trfChangeRequest.updateMany({ where: { id, clinitrackStatus: 'PENDING' }, data: { clinitrackStatus: 'REFUSED', clinitrackNote: reason } });
      if (!n.count) return;
      const r = await tx.trfChangeRequest.findUniqueOrThrow({ where: { id }, select: { companyId: true, requestNo: true } });
      await this.audit.record(tx, { actorId: SYSTEM_ACTOR_ID, action: 'TARIFF_CHANGE_REFUSED', entityType: 'trf_change_request', entityId: id, companyId: r.companyId, data: { requestNo: r.requestNo, reason } });
    });
  }

  /** CliniTrack could not be reached: the change stays waiting, with the last problem shown. */
  async waiting(id: string, reason: string) {
    await this.prisma.trfChangeRequest.updateMany({ where: { id, clinitrackStatus: 'PENDING' }, data: { clinitrackNote: reason } });
  }

  /** Writes the approved prices and publishes them; with CliniTrack connected, leaves them for it to accept first. */
  private async apply(tx: Tx, r: Prisma.TrfChangeRequestGetPayload<{ include: { lines: true } }>, now: Date) {
    const appliedFrom = effectiveOnApproval(iso(r.effectiveFrom), today());
    if (cliniTrackTarget()) {
      await tx.trfChangeRequest.update({ where: { id: r.id }, data: { status: 'APPROVED', decidedAt: now, appliedFrom: new Date(appliedFrom), clinitrackStatus: 'PENDING' } });
      return appliedFrom;
    }
    await this.writePrices(tx, r, appliedFrom);
    const [company, services, payers] = await Promise.all([
      tx.company.findUniqueOrThrow({ where: { id: r.companyId }, select: { code: true } }),
      tx.trfService.findMany({ where: { id: { in: r.lines.map((l) => l.serviceId) } }, select: { id: true, code: true } }),
      tx.payer.findMany({ where: { id: { in: r.lines.map((l) => l.payerId).filter((x): x is string => !!x) } }, select: { id: true, code: true } }),
    ]);
    const svc = new Map(services.map((s) => [s.id, s.code]));
    const pay = new Map(payers.map((p) => [p.id, p.code]));
    const payload: TariffPublishedPayload = {
      company_code: company.code,
      change_request: r.requestNo,
      effective_from: appliedFrom,
      approved_at: now.toISOString(),
      prices: r.lines.map((l) => ({ service_code: svc.get(l.serviceId)!, payer_code: l.payerId ? pay.get(l.payerId) ?? null : null, scheme_code: l.schemeCode, currency: r.currency, unit_price: l.proposedPrice.toFixed(2) })),
    };
    await this.outbox.add(tx, { aggregateType: 'trf_change_request', aggregateId: r.id, eventType: TARIFF_PUBLISHED_EVENT, payload: payload as unknown as Record<string, unknown> });
    await tx.trfChangeRequest.update({ where: { id: r.id }, data: { status: 'APPROVED', decidedAt: now, appliedFrom: new Date(appliedFrom), publishedAt: now } });
    await this.audit.record(tx, { actorId: SYSTEM_ACTOR_ID, action: 'TARIFF_PUBLISHED', entityType: 'trf_change_request', entityId: r.id, companyId: r.companyId, data: { requestNo: r.requestNo, appliedFrom, prices: r.lines.length } });
    return appliedFrom;
  }
}
