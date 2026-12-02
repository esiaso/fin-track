import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  d, FOP_AREAS, FOP_CATALOGUE, FOP_FREEZE_AFTER_DAYS, FopFrequency, FopKpiDefinition, FopPeriod, fopByCode, fopPeriodFromKey, fopPeriodOf, fopPeriodsBack, fopPreviousPeriod, fopRag,
  addDaysIso, Permission, ROLE_LABEL, Role,
} from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { Conflict, DomainError, Forbidden, NotFound } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { FopMeasure, FopMetricsService, FopRow } from './fop-metrics.service';

const iso = (x: Date | null | undefined) => (x ? x.toISOString().slice(0, 10) : null);
const today = () => new Date().toISOString().slice(0, 10);
const scopeKeyOf = (facilityId: string | null | undefined) => facilityId ?? 'ALL';
const COMPUTED = new Set<string>(FopMetricsService.COMPUTED);
/** Records kept with a frozen result for the drill-down. */
const FROZEN_ROWS = 200;
const HISTORY = 12;

export interface FopResultView {
  kpiCode: string;
  frequency: FopFrequency;
  periodKey: string;
  periodStart: string;
  periodEnd: string;
  scope: string;
  /** COMPUTED, NO_DATA (nothing to measure) or AWAITING (the data does not exist yet). */
  status: 'COMPUTED' | 'NO_DATA' | 'AWAITING';
  frozen: boolean;
  frozenAt: string | null;
  numerator: string | null;
  denominator: string | null;
  value: string | null;
  target: string | null;
  amber: string | null;
  targetId: string | null;
  rag: string;
  ownerUserId: string | null;
  note: string | null;
  counts: Record<string, string | number>;
  rows?: FopRow[];
}

export interface TargetInput { companyId: string; facilityId?: string; kpiCode: string; target: string; amber: string; effectiveFrom: string; note?: string }

/**
 * Finance operations KPI register (Increment 21): the 24 Financial Operations Framework KPIs, each with a named owner
 * and a target approved by a second person. Results are computed live for the current period and frozen once a
 * period has ended (plus a grace period), after which they never change.
 */
@Injectable()
export class FopService {
  private readonly log = new Logger(FopService.name);
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly metrics: FopMetricsService) {}

  catalogue() {
    return { areas: FOP_AREAS, kpis: FOP_CATALOGUE.map((k) => ({ ...k, ownerRoleLabel: ROLE_LABEL[k.ownerRole] })), freezeAfterDays: FOP_FREEZE_AFTER_DAYS };
  }

  private def(code: string): FopKpiDefinition {
    const k = fopByCode(code);
    if (!k) throw NotFound('KPI', code);
    return k;
  }

  private async assertFacility(companyId: string, facilityId?: string | null) {
    if (!facilityId) return;
    const f = await this.prisma.facility.findUnique({ where: { id: facilityId }, select: { companyId: true } });
    if (!f || f.companyId !== companyId) throw NotFound('Facility', facilityId);
  }

  // ───────────── who sees what ─────────────

  private seesAll(user: AuthUser, companyId: string) {
    return [Permission.FOP_MANAGE, Permission.FOP_APPROVE, Permission.AUDIT_READ].some((p) => hasScopedPermission(user, p, companyId));
  }

  /** A KPI is visible to people who manage or approve the register or audit it, hold its module's read access, or own it. */
  private async visibleCodes(user: AuthUser, companyId: string): Promise<Set<string>> {
    if (this.seesAll(user, companyId)) return new Set(FOP_CATALOGUE.map((k) => k.code));
    const owned = await this.prisma.fopOwner.findMany({ where: { companyId, userId: user.id }, select: { kpiCode: true } });
    const mine = new Set(owned.map((o) => o.kpiCode));
    return new Set(FOP_CATALOGUE.filter((k) => mine.has(k.code) || hasScopedPermission(user, k.detailPermission, companyId)).map((k) => k.code));
  }

  // ───────────── owners ─────────────

  private async ownerOn(companyId: string, facilityId: string | null, kpiCode: string, on: string) {
    const rows = await this.prisma.fopOwner.findMany({
      where: { companyId, kpiCode, effectiveFrom: { lte: new Date(on) }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(on) } }], AND: [{ OR: [{ facilityId }, { facilityId: null }] }] },
      orderBy: { effectiveFrom: 'desc' },
    });
    return rows.find((r) => r.facilityId === facilityId) ?? rows.find((r) => r.facilityId === null) ?? null;
  }

  async listOwners(user: AuthUser, companyId: string) {
    assertScope(user, Permission.FOP_READ, companyId);
    const visible = await this.visibleCodes(user, companyId);
    const rows = await this.prisma.fopOwner.findMany({ where: { companyId, kpiCode: { in: [...visible] } }, orderBy: [{ kpiCode: 'asc' }, { effectiveFrom: 'desc' }] });
    const names = await this.userNames(rows.flatMap((r) => [r.userId, r.assignedBy]));
    return rows.map((r) => ({ ...r, user: names.get(r.userId) ?? null, name: names.get(r.userId)?.name ?? null, assignedByName: names.get(r.assignedBy)?.name ?? null }));
  }

  /** People who may own a KPI: active users holding its owner role over the company. */
  async ownerCandidates(user: AuthUser, companyId: string, kpiCode: string) {
    assertScope(user, Permission.FOP_READ, companyId);
    const k = this.def(kpiCode);
    const rows = await this.prisma.roleAssignment.findMany({ where: { role: k.ownerRole, OR: [{ companyId }, { companyId: null }], user: { active: true } }, include: { user: { select: { id: true, displayName: true, email: true } } } });
    const seen = new Map<string, { id: string; name: string; email: string }>();
    for (const r of rows) seen.set(r.userId, { id: r.user.id, name: r.user.displayName, email: r.user.email });
    return { role: k.ownerRole, roleLabel: ROLE_LABEL[k.ownerRole], people: [...seen.values()].sort((a, b) => a.name.localeCompare(b.name)) };
  }

  /** Name the owner of a KPI from a date. The previous owner for the same scope is ended the day before. */
  async assignOwner(user: AuthUser, x: { companyId: string; facilityId?: string; kpiCode: string; userId: string; effectiveFrom: string }) {
    assertScope(user, Permission.FOP_MANAGE, x.companyId, x.facilityId);
    const k = this.def(x.kpiCode);
    await this.assertFacility(x.companyId, x.facilityId);
    if (x.facilityId && !k.facilityScoped) throw new DomainError('VALIDATION', `${k.ref} ${k.name} is measured for the whole company only`, 422);
    const holder = await this.prisma.roleAssignment.findFirst({ where: { userId: x.userId, role: k.ownerRole, OR: [{ companyId: x.companyId }, { companyId: null }], user: { active: true } } });
    if (!holder) throw new DomainError('OWNER_ROLE_REQUIRED', `The owner of ${k.ref} ${k.name} must be an active user with the ${ROLE_LABEL[k.ownerRole]} role for this company`, 422);
    const facilityId = x.facilityId ?? null;
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`fop-owner:${x.companyId}:${x.kpiCode}`}))`;
      const open = await tx.fopOwner.findMany({ where: { companyId: x.companyId, facilityId, kpiCode: x.kpiCode, OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(x.effectiveFrom) } }] } });
      for (const o of open) {
        if (iso(o.effectiveFrom)! >= x.effectiveFrom) throw Conflict('OWNER_OVERLAP', `An owner is already named from ${iso(o.effectiveFrom)}; end that one first`);
        await tx.fopOwner.update({ where: { id: o.id }, data: { effectiveTo: new Date(addDaysIso(x.effectiveFrom, -1)) } });
      }
      const row = await tx.fopOwner.create({ data: { companyId: x.companyId, facilityId, kpiCode: x.kpiCode, userId: x.userId, effectiveFrom: new Date(x.effectiveFrom), assignedBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'FOP_OWNER_ASSIGNED', entityType: 'fop_owner', entityId: row.id, companyId: x.companyId, data: { kpiCode: x.kpiCode, userId: x.userId, facilityId, effectiveFrom: x.effectiveFrom, replaced: open.map((o) => o.id) } });
      return row;
    });
  }

  async endOwner(user: AuthUser, id: string, effectiveTo: string) {
    const o = await this.prisma.fopOwner.findUnique({ where: { id } });
    if (!o) throw NotFound('KPI owner', id);
    assertScope(user, Permission.FOP_MANAGE, o.companyId, o.facilityId);
    if (effectiveTo < iso(o.effectiveFrom)!) throw new DomainError('VALIDATION', 'The end date is before the start date', 422);
    return this.prisma.$transaction(async (tx) => {
      const out = await tx.fopOwner.update({ where: { id }, data: { effectiveTo: new Date(effectiveTo) } });
      await this.audit.record(tx, { actorId: user.id, action: 'FOP_OWNER_ENDED', entityType: 'fop_owner', entityId: id, companyId: o.companyId, data: { kpiCode: o.kpiCode, effectiveTo } });
      return out;
    });
  }

  // ───────────── targets ─────────────

  private validateTarget(k: FopKpiDefinition, target: string, amber: string) {
    const t = d(target);
    if (t.lt(0)) throw new DomainError('VALIDATION', 'A target cannot be negative', 422);
    if (k.unit === 'PCT' && t.gt(100)) throw new DomainError('VALIDATION', 'A percentage target cannot be above 100', 422);
    if (d(amber).lt(0)) throw new DomainError('VALIDATION', 'The amber band cannot be negative', 422);
  }

  /** The approved target in force on a date: a facility's own target wins over the company-wide one. */
  private async targetOn(companyId: string, facilityId: string | null, kpiCode: string, on: string) {
    const rows = await this.prisma.fopTarget.findMany({
      where: { companyId, kpiCode, status: 'APPROVED', effectiveFrom: { lte: new Date(on) }, OR: [{ facilityId }, { facilityId: null }] },
      orderBy: [{ effectiveFrom: 'desc' }, { decidedAt: 'desc' }],
    });
    return rows.find((r) => r.facilityId === facilityId) ?? rows.find((r) => r.facilityId === null) ?? null;
  }

  async listTargets(user: AuthUser, companyId: string, status?: string) {
    assertScope(user, Permission.FOP_READ, companyId);
    const visible = await this.visibleCodes(user, companyId);
    const rows = await this.prisma.fopTarget.findMany({ where: { companyId, kpiCode: { in: [...visible] }, status: status ? (status as never) : undefined }, orderBy: [{ proposedAt: 'desc' }], take: 500 });
    const names = await this.userNames(rows.flatMap((r) => [r.proposedBy, r.decidedBy]).filter((x): x is string => !!x));
    return rows.map((r) => ({ ...r, proposedByName: names.get(r.proposedBy)?.name ?? null, decidedByName: r.decidedBy ? names.get(r.decidedBy)?.name ?? null : null }));
  }

  async proposeTarget(user: AuthUser, x: TargetInput) {
    assertScope(user, Permission.FOP_MANAGE, x.companyId, x.facilityId);
    const k = this.def(x.kpiCode);
    await this.assertFacility(x.companyId, x.facilityId);
    if (x.facilityId && !k.facilityScoped) throw new DomainError('VALIDATION', `${k.ref} ${k.name} is measured for the whole company only`, 422);
    this.validateTarget(k, x.target, x.amber);
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.fopTarget.create({ data: { companyId: x.companyId, facilityId: x.facilityId ?? null, kpiCode: x.kpiCode, target: x.target, amber: x.amber, effectiveFrom: new Date(x.effectiveFrom), note: x.note, proposedBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'FOP_TARGET_PROPOSED', entityType: 'fop_target', entityId: row.id, companyId: x.companyId, data: { kpiCode: x.kpiCode, target: x.target, amber: x.amber, effectiveFrom: x.effectiveFrom, facilityId: x.facilityId ?? null } });
      return row;
    });
  }

  /** Propose the framework's default target for every KPI that has no approved or pending company-wide target. */
  async proposeDefaults(user: AuthUser, companyId: string, effectiveFrom: string) {
    assertScope(user, Permission.FOP_MANAGE, companyId);
    const existing = await this.prisma.fopTarget.findMany({ where: { companyId, facilityId: null, status: { in: ['DRAFT', 'APPROVED'] } }, select: { kpiCode: true } });
    const has = new Set(existing.map((e) => e.kpiCode));
    const created = [];
    for (const k of FOP_CATALOGUE.filter((x) => !has.has(x.code))) {
      created.push(await this.proposeTarget(user, { companyId, kpiCode: k.code, target: k.defaultTarget, amber: k.defaultAmber, effectiveFrom, note: 'Framework default' }));
    }
    return { proposed: created.length, skipped: has.size };
  }

  /** A second person approves (supersedes any approved target for the same KPI, scope and start date) or rejects. */
  async decideTarget(user: AuthUser, id: string, approve: boolean, note?: string) {
    return this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM fop_targets WHERE id = ${id}::uuid FOR UPDATE`;
      if (!row) throw NotFound('Target', id);
      const t = await tx.fopTarget.findUniqueOrThrow({ where: { id } });
      assertScope(user, Permission.FOP_APPROVE, t.companyId, t.facilityId);
      if (t.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `This target is ${t.status.toLowerCase()}`);
      if (t.proposedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who proposed a target cannot approve or reject it', 403);
      if (!approve && (!note || note.trim().length < 3)) throw new DomainError('VALIDATION', 'Give a reason for rejecting', 422);
      if (approve) await tx.fopTarget.updateMany({ where: { companyId: t.companyId, facilityId: t.facilityId, kpiCode: t.kpiCode, effectiveFrom: t.effectiveFrom, status: 'APPROVED' }, data: { status: 'SUPERSEDED' } });
      const out = await tx.fopTarget.update({ where: { id }, data: { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), decisionNote: note } });
      await this.audit.record(tx, { actorId: user.id, action: approve ? 'FOP_TARGET_APPROVED' : 'FOP_TARGET_REJECTED', entityType: 'fop_target', entityId: id, companyId: t.companyId, data: { kpiCode: t.kpiCode, target: t.target.toString(), amber: t.amber.toString(), note: note ?? null } });
      return out;
    });
  }

  // ───────────── results ─────────────

  private async compute(k: FopKpiDefinition, companyId: string, facilityId: string | null, p: FopPeriod, now: string): Promise<FopResultView> {
    const [target, owner] = await Promise.all([this.targetOn(companyId, facilityId, k.code, p.end), this.ownerOn(companyId, facilityId, k.code, p.end < now ? p.end : now)]);
    let m: FopMeasure | null = null;
    if (COMPUTED.has(k.code)) m = await this.metrics.measure(k.code, { companyId, facilityId, period: p, today: now });
    const value = m?.value ?? null;
    return {
      kpiCode: k.code, frequency: p.frequency, periodKey: p.key, periodStart: p.start, periodEnd: p.end, scope: scopeKeyOf(facilityId),
      status: m ? m.status : 'AWAITING', frozen: false, frozenAt: null,
      numerator: m?.numerator ?? null, denominator: m?.denominator ?? null, value,
      target: target?.target.toString() ?? null, amber: target?.amber.toString() ?? null, targetId: target?.id ?? null,
      rag: m ? fopRag(value, target?.target.toString() ?? null, target?.amber.toString() ?? null, k.direction) : 'NO_DATA',
      ownerUserId: owner?.userId ?? null, note: m ? m.note ?? null : k.source.note, counts: m?.counts ?? {}, rows: m?.rows ?? [],
    };
  }

  private fromRow(r: { kpiCode: string; frequency: string; periodKey: string; periodStart: Date; periodEnd: Date; scopeKey: string; status: string; frozenAt: Date; numerator: Prisma.Decimal | null; denominator: Prisma.Decimal | null; value: Prisma.Decimal | null; target: Prisma.Decimal | null; amber: Prisma.Decimal | null; targetId: string | null; rag: string; ownerUserId: string | null; detail: Prisma.JsonValue }): FopResultView {
    const det = (r.detail ?? {}) as { note?: string | null; counts?: Record<string, string | number>; rows?: FopRow[] };
    const n = (x: Prisma.Decimal | null) => (x === null ? null : x.toString());
    return {
      kpiCode: r.kpiCode, frequency: r.frequency as FopFrequency, periodKey: r.periodKey, periodStart: iso(r.periodStart)!, periodEnd: iso(r.periodEnd)!, scope: r.scopeKey,
      status: r.status as FopResultView['status'], frozen: true, frozenAt: r.frozenAt.toISOString(),
      numerator: n(r.numerator), denominator: n(r.denominator), value: r.value === null ? null : r.value.toDecimalPlaces(2).toFixed(2),
      target: n(r.target), amber: n(r.amber), targetId: r.targetId, rag: r.rag, ownerUserId: r.ownerUserId, note: det.note ?? null, counts: det.counts ?? {}, rows: det.rows ?? [],
    };
  }

  private async frozen(companyId: string, facilityId: string | null, kpiCode: string, frequency: FopFrequency, keys: string[]) {
    const rows = await this.prisma.fopResult.findMany({ where: { companyId, scopeKey: scopeKeyOf(facilityId), kpiCode, frequency, periodKey: { in: keys } } });
    return new Map(rows.map((r) => [r.periodKey, this.fromRow(r)]));
  }

  /** The register: every KPI the user may see, with the current period (live) and the last completed one. */
  async register(user: AuthUser, q: { companyId: string; facilityId?: string }) {
    assertScope(user, Permission.FOP_READ, q.companyId, q.facilityId);
    await this.assertFacility(q.companyId, q.facilityId);
    const facilityId = q.facilityId ?? null;
    const now = today();
    const visible = await this.visibleCodes(user, q.companyId);
    const out = [];
    for (const k of FOP_CATALOGUE.filter((x) => visible.has(x.code))) {
      const frequency = k.frequencies[0];
      const applies = !facilityId || k.facilityScoped;
      const current = fopPeriodOf(frequency, now);
      const periods = fopPeriodsBack(current, HISTORY);
      const frozen = applies ? await this.frozen(q.companyId, facilityId, k.code, frequency, periods.map((p) => p.key)) : new Map<string, FopResultView>();
      const previous = fopPreviousPeriod(current);
      const strip = (r: FopResultView | null) => (r ? { ...r, rows: undefined } : null);
      const cur = applies ? await this.compute(k, q.companyId, facilityId, current, now) : null;
      const prev = applies ? frozen.get(previous.key) ?? (await this.compute(k, q.companyId, facilityId, previous, now)) : null;
      const owner = applies ? await this.ownerOn(q.companyId, facilityId, k.code, now) : null;
      const pending = await this.prisma.fopTarget.count({ where: { companyId: q.companyId, kpiCode: k.code, status: 'DRAFT' } });
      out.push({
        definition: { ...k, ownerRoleLabel: ROLE_LABEL[k.ownerRole] }, frequency, applies,
        owner: owner ? { userId: owner.userId, since: iso(owner.effectiveFrom) } : null,
        current: strip(cur), previous: strip(prev), pendingTargets: pending,
        trend: periods.slice(0, -1).map((p) => { const r = frozen.get(p.key); return { periodKey: p.key, value: r?.value ?? null, rag: r?.rag ?? null }; }),
      });
    }
    const names = await this.userNames(out.map((o) => o.owner?.userId).filter((x): x is string => !!x));
    return { asOf: now, facilityId, kpis: out.map((o) => ({ ...o, owner: o.owner ? { ...o.owner, name: names.get(o.owner.userId)?.name ?? null } : null })) };
  }

  /** One KPI: its result for a period (frozen if it is, else live) with the records behind it, history, owners and targets. */
  async detail(user: AuthUser, code: string, q: { companyId: string; facilityId?: string; frequency?: string; period?: string }) {
    assertScope(user, Permission.FOP_READ, q.companyId, q.facilityId);
    const k = this.def(code);
    await this.assertFacility(q.companyId, q.facilityId);
    if (!(await this.visibleCodes(user, q.companyId)).has(code)) throw Forbidden(`You need ${k.detailPermission}, or to own this KPI, to see it`);
    if (q.facilityId && !k.facilityScoped) throw new DomainError('VALIDATION', `${k.ref} ${k.name} is measured for the whole company only`, 422);
    const frequency = (q.frequency ?? k.frequencies[0]) as FopFrequency;
    if (!k.frequencies.includes(frequency)) throw new DomainError('VALIDATION', `${k.ref} is measured ${k.frequencies.join(' and ').toLowerCase()}`, 422);
    const now = today();
    let period: FopPeriod;
    try {
      period = q.period ? fopPeriodFromKey(frequency, q.period) : fopPeriodOf(frequency, now);
    } catch (e) {
      throw new DomainError('VALIDATION', (e as Error).message, 422);
    }
    const facilityId = q.facilityId ?? null;
    const history = fopPeriodsBack(fopPeriodOf(frequency, now), 24);
    const frozen = await this.frozen(q.companyId, facilityId, code, frequency, [...history.map((p) => p.key), period.key]);
    const result = frozen.get(period.key) ?? (await this.compute(k, q.companyId, facilityId, period, now));
    const [owners, targets] = await Promise.all([
      this.prisma.fopOwner.findMany({ where: { companyId: q.companyId, kpiCode: code }, orderBy: { effectiveFrom: 'desc' } }),
      this.prisma.fopTarget.findMany({ where: { companyId: q.companyId, kpiCode: code }, orderBy: { proposedAt: 'desc' }, take: 50 }),
    ]);
    const names = await this.userNames([result.ownerUserId, ...owners.flatMap((o) => [o.userId, o.assignedBy]), ...targets.flatMap((t) => [t.proposedBy, t.decidedBy])].filter((x): x is string => !!x));
    return {
      definition: { ...k, ownerRoleLabel: ROLE_LABEL[k.ownerRole] },
      result: { ...result, ownerName: result.ownerUserId ? names.get(result.ownerUserId)?.name ?? null : null },
      history: history.map((p) => { const r = frozen.get(p.key); return { periodKey: p.key, periodEnd: p.end, value: r?.value ?? null, target: r?.target ?? null, rag: r?.rag ?? null, frozen: !!r }; }),
      owners: owners.map((o) => ({ ...o, name: names.get(o.userId)?.name ?? null, assignedByName: names.get(o.assignedBy)?.name ?? null })),
      targets: targets.map((t) => ({ ...t, proposedByName: names.get(t.proposedBy)?.name ?? null, decidedByName: t.decidedBy ? names.get(t.decidedBy)?.name ?? null : null })),
    };
  }

  // ───────────── freezing ─────────────

  /**
   * Freeze every computed KPI's result for periods that ended at least FOP_FREEZE_AFTER_DAYS ago (looking back up to
   * `lookback` periods per frequency), for the whole company and each facility where the KPI applies. A result freezes
   * only once an approved target applies to its period, so go-live does not lock months in as "no target". Already
   * frozen periods are skipped, so this is safe to run repeatedly and from several workers.
   */
  async freezeCompany(actorId: string, companyId: string, now = today(), lookback = 3) {
    const facilities = await this.prisma.facility.findMany({ where: { companyId }, select: { id: true } });
    let frozen = 0;
    for (const k of FOP_CATALOGUE.filter((x) => COMPUTED.has(x.code))) {
      for (const frequency of k.frequencies) {
        let last = fopPreviousPeriod(fopPeriodOf(frequency, now));
        while (addDaysIso(last.end, FOP_FREEZE_AFTER_DAYS[frequency]) > now) last = fopPreviousPeriod(last);
        const periods = fopPeriodsBack(last, lookback);
        for (const facilityId of [null, ...(k.facilityScoped ? facilities.map((f) => f.id) : [])]) {
          const done = await this.frozen(companyId, facilityId, k.code, frequency, periods.map((p) => p.key));
          for (const p of periods.filter((x) => !done.has(x.key))) {
            const r = await this.compute(k, companyId, facilityId, p, now);
            if (!r.targetId) continue; // stays live until a target is approved, so nothing is frozen as "no target"
            const res = await this.prisma.fopResult.createMany({
              data: [{
                companyId, scopeKey: scopeKeyOf(facilityId), kpiCode: k.code, frequency, periodKey: p.key, periodStart: new Date(p.start), periodEnd: new Date(p.end), status: r.status,
                numerator: r.numerator, denominator: r.denominator, value: r.value, target: r.target, amber: r.amber, targetId: r.targetId, rag: r.rag, ownerUserId: r.ownerUserId,
                detail: { note: r.note, counts: r.counts, rows: (r.rows ?? []).slice(0, FROZEN_ROWS) } as unknown as Prisma.InputJsonValue, frozenBy: actorId,
              }],
              skipDuplicates: true,
            });
            frozen += res.count;
          }
        }
      }
    }
    if (frozen) await this.prisma.tx((tx) => this.audit.record(tx, { actorId, action: 'FOP_RESULTS_FROZEN', entityType: 'company', entityId: companyId, companyId, data: { count: frozen, asOf: now } }));
    return { frozen };
  }

  async freeze(user: AuthUser, companyId: string) {
    assertScope(user, Permission.FOP_MANAGE, companyId);
    return this.freezeCompany(user.id, companyId);
  }

  /** Worker: freeze due results for every active company; one failing company does not stop the others. */
  async freezeAll() {
    for (const c of await this.prisma.company.findMany({ where: { active: true }, select: { id: true } })) {
      try {
        await this.freezeCompany(SYSTEM_ACTOR_ID, c.id);
      } catch (err) {
        this.log.error(err);
      }
    }
  }

  private async userNames(ids: string[]) {
    const rows = await this.prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, displayName: true, email: true } });
    return new Map(rows.map((u) => [u.id, { id: u.id, name: u.displayName, email: u.email }]));
  }
}

export const ownerRoleLabel = (r: Role) => ROLE_LABEL[r];
