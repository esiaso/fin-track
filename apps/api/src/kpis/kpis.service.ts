import { Injectable } from '@nestjs/common';
import { DebtorType, Prisma } from '@prisma/client';
import {
  DEFAULT_KPI_PARAMS, d, KPI_CATALOGUE, KPI_ROLES, kpiByCode, KpiParams, KpiRole, kpisForRole, Permission, ratingFor, scoreKpi, weightedTotal,
} from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { Conflict, DomainError, Forbidden, NotFound, isUniqueViolation } from '../common/errors';
import { KpiMetricsService } from './kpi-metrics.service';

type Tx = Prisma.TransactionClient;
const iso = (x: Date | null | undefined) => (x ? x.toISOString().slice(0, 10) : null);
const OFFICER_ROLES = ['DEBT_OFFICER', 'CLAIMS_OFFICER'] as const;
const APPEAL_DAYS = 14;

export interface TargetInput { kpiCode: string; target: string; weight: number; cap?: string }
export interface TargetSetInput {
  companyId: string;
  role: KpiRole;
  facilityId?: string;
  periodFrom: string;
  periodTo: string;
  name?: string;
  params?: Partial<KpiParams>;
  targets?: TargetInput[];
}

const today = () => new Date().toISOString().slice(0, 10);
const addDays = (s: string, n: number) => new Date(Date.parse(s + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);

/**
 * KPI targets (maker-checker), officer portfolios, scorecards (computed, reviewed, published by a second person)
 * and appeals. Scorecards are only ever computed against an approved target set.
 */
@Injectable()
export class KpisService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly metrics: KpiMetricsService) {}

  catalogue() {
    return { roles: KPI_ROLES, kpis: KPI_CATALOGUE, params: DEFAULT_KPI_PARAMS, appealDays: APPEAL_DAYS };
  }

  // ───────────── portfolios ─────────────

  async listAssignments(user: AuthUser, companyId: string) {
    assertScope(user, Permission.KPI_READ, companyId);
    const rows = await this.prisma.kpiAssignment.findMany({ where: { companyId }, orderBy: [{ role: 'asc' }, { effectiveFrom: 'desc' }] });
    const users = await this.userNames(rows.map((r) => r.userId));
    const payers = await this.prisma.payer.findMany({ where: { id: { in: rows.map((r) => r.payerId).filter((x): x is string => !!x) } }, select: { id: true, code: true, name: true } });
    return rows.map((r) => ({ ...r, user: users.get(r.userId) ?? null, payer: payers.find((p) => p.id === r.payerId) ?? null }));
  }

  async createAssignment(user: AuthUser, x: { companyId: string; userId: string; role: string; facilityId?: string; payerId?: string; debtorType?: DebtorType; patients?: boolean; effectiveFrom: string; effectiveTo?: string }) {
    assertScope(user, Permission.KPI_MANAGE, x.companyId, x.facilityId);
    if (!(OFFICER_ROLES as readonly string[]).includes(x.role)) throw new DomainError('VALIDATION', 'Portfolios are for DEBT_OFFICER or CLAIMS_OFFICER', 422);
    const scopes = [!!x.payerId, !!x.debtorType, !!x.patients].filter(Boolean).length;
    if (scopes !== 1) throw new DomainError('VALIDATION', 'Assign exactly one of: a payer, a debtor type, or patients', 422);
    if (x.role === 'CLAIMS_OFFICER' && !x.payerId) throw new DomainError('VALIDATION', 'A claims officer portfolio is by payer', 422);
    const target = await this.prisma.user.findUnique({ where: { id: x.userId } });
    if (!target) throw NotFound('User', x.userId);
    if (x.payerId) {
      const p = await this.prisma.payer.findUnique({ where: { id: x.payerId } });
      if (!p || p.companyId !== x.companyId) throw NotFound('Payer', x.payerId);
    }
    return this.prisma.$transaction(async (tx) => {
      const a = await tx.kpiAssignment.create({
        data: { companyId: x.companyId, userId: x.userId, role: x.role, facilityId: x.facilityId, payerId: x.payerId, debtorType: x.debtorType, patients: !!x.patients, effectiveFrom: new Date(x.effectiveFrom), effectiveTo: x.effectiveTo ? new Date(x.effectiveTo) : null, createdBy: user.id },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'KPI_ASSIGNMENT_CREATED', entityType: 'kpi_assignment', entityId: a.id, companyId: x.companyId, data: { userId: x.userId, role: x.role, payerId: x.payerId, debtorType: x.debtorType, patients: x.patients } });
      return a;
    });
  }

  async endAssignment(user: AuthUser, id: string, effectiveTo: string) {
    const a = await this.prisma.kpiAssignment.findUnique({ where: { id } });
    if (!a) throw NotFound('Portfolio assignment', id);
    assertScope(user, Permission.KPI_MANAGE, a.companyId, a.facilityId);
    if (effectiveTo < iso(a.effectiveFrom)!) throw new DomainError('VALIDATION', 'The end date is before the start date', 422);
    return this.prisma.$transaction(async (tx) => {
      const out = await tx.kpiAssignment.update({ where: { id }, data: { effectiveTo: new Date(effectiveTo) } });
      await this.audit.record(tx, { actorId: user.id, action: 'KPI_ASSIGNMENT_ENDED', entityType: 'kpi_assignment', entityId: id, companyId: a.companyId, data: { effectiveTo } });
      return out;
    });
  }

  // ───────────── target sets ─────────────

  async listTargetSets(user: AuthUser, companyId: string, role?: string) {
    assertScope(user, Permission.KPI_READ, companyId);
    return this.prisma.kpiTargetSet.findMany({ where: { companyId, role }, include: { targets: true }, orderBy: [{ periodFrom: 'desc' }, { role: 'asc' }, { createdAt: 'desc' }], take: 200 });
  }

  private validateTargets(role: KpiRole, targets: TargetInput[]) {
    const defs = kpisForRole(role);
    const codes = new Set(defs.map((k) => k.code));
    const seen = new Set<string>();
    for (const t of targets) {
      if (!codes.has(t.kpiCode)) throw new DomainError('VALIDATION', `${t.kpiCode} is not a ${role} KPI`, 422);
      if (seen.has(t.kpiCode)) throw new DomainError('VALIDATION', `${t.kpiCode} is listed twice`, 422);
      seen.add(t.kpiCode);
      const def = kpiByCode(t.kpiCode)!;
      if (d(t.target).lt(0) || (def.direction === 'LOWER' && d(t.target).lte(0))) throw new DomainError('VALIDATION', `${t.kpiCode}: target must be ${def.direction === 'LOWER' ? 'above zero' : 'zero or more'}`, 422);
      if (!Number.isInteger(t.weight) || t.weight < 0 || t.weight > 100) throw new DomainError('VALIDATION', `${t.kpiCode}: weight must be a whole number 0–100`, 422);
      if (t.cap && (d(t.cap).lt(100) || d(t.cap).gt(200))) throw new DomainError('VALIDATION', `${t.kpiCode}: cap must be between 100 and 200`, 422);
    }
    const missing = defs.filter((k) => !seen.has(k.code)).map((k) => k.code);
    if (missing.length) throw new DomainError('VALIDATION', `Targets missing for ${missing.join(', ')}`, 422);
    const total = targets.reduce((s, t) => s + t.weight, 0);
    if (total !== 100) throw new DomainError('WEIGHTS_NOT_100', `Weights add up to ${total}; they must add up to 100`, 422);
  }

  private mergeParams(p?: Partial<KpiParams>): KpiParams {
    const out = { ...DEFAULT_KPI_PARAMS, ...(p ?? {}) };
    for (const [k, v] of Object.entries(out)) if (!Number.isFinite(v) || v < 0 || v > 365) throw new DomainError('VALIDATION', `Parameter ${k} must be 0–365`, 422);
    if (out.scoreCap < 100 || out.scoreCap > 200) throw new DomainError('VALIDATION', 'scoreCap must be 100–200', 422);
    return out;
  }

  /** Draft a target set; without targets it starts from the proposed defaults (flagged as such until changed). */
  async createTargetSet(user: AuthUser, x: TargetSetInput) {
    assertScope(user, Permission.KPI_MANAGE, x.companyId, x.facilityId);
    if (!(KPI_ROLES as readonly string[]).includes(x.role)) throw new DomainError('VALIDATION', `Unknown KPI role ${x.role}`, 422);
    if (x.periodTo < x.periodFrom) throw new DomainError('VALIDATION', 'The period ends before it starts', 422);
    const params = this.mergeParams(x.params);
    const fromDefaults = !x.targets;
    const targets = x.targets ?? kpisForRole(x.role).map((k) => ({ kpiCode: k.code, target: k.defaultTarget, weight: k.defaultWeight, cap: String(params.scoreCap) }));
    this.validateTargets(x.role, targets);
    return this.prisma.$transaction(async (tx) => {
      const set = await tx.kpiTargetSet.create({
        data: {
          companyId: x.companyId, role: x.role, facilityId: x.facilityId, periodFrom: new Date(x.periodFrom), periodTo: new Date(x.periodTo), name: x.name ?? `${x.role.charAt(0)}${x.role.slice(1).replace('_', ' ').toLowerCase()} targets, ${x.periodFrom} to ${x.periodTo}`,
          params: params as unknown as Prisma.InputJsonValue, fromDefaults, createdBy: user.id,
          targets: { create: targets.map((t) => ({ kpiCode: t.kpiCode, target: t.target, weight: t.weight, cap: t.cap ?? String(params.scoreCap) })) },
        },
        include: { targets: true },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'KPI_TARGETS_DRAFTED', entityType: 'kpi_target_set', entityId: set.id, companyId: x.companyId, data: { role: x.role, fromDefaults, targets } });
      return set;
    });
  }

  async updateTargetSet(user: AuthUser, id: string, x: { name?: string; params?: Partial<KpiParams>; targets: TargetInput[] }) {
    const set = await this.prisma.kpiTargetSet.findUnique({ where: { id } });
    if (!set) throw NotFound('Target set', id);
    assertScope(user, Permission.KPI_MANAGE, set.companyId, set.facilityId);
    if (set.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `Only a draft target set can change (this one is ${set.status})`);
    this.validateTargets(set.role as KpiRole, x.targets);
    const params = this.mergeParams({ ...(set.params as Partial<KpiParams>), ...(x.params ?? {}) });
    return this.prisma.$transaction(async (tx) => {
      await tx.kpiTarget.deleteMany({ where: { setId: id } });
      const out = await tx.kpiTargetSet.update({
        where: { id },
        data: { name: x.name ?? set.name, params: params as unknown as Prisma.InputJsonValue, fromDefaults: false, targets: { create: x.targets.map((t) => ({ kpiCode: t.kpiCode, target: t.target, weight: t.weight, cap: t.cap ?? String(params.scoreCap) })) } },
        include: { targets: true },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'KPI_TARGETS_UPDATED', entityType: 'kpi_target_set', entityId: id, companyId: set.companyId, data: { targets: x.targets, params } });
      return out;
    });
  }

  /** Approval by someone other than the author; an approved set for the same role, facility and period is superseded. */
  async decideTargetSet(user: AuthUser, id: string, approve: boolean, note?: string) {
    return this.prisma.$transaction(async (tx) => {
      const [set] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM kpi_target_sets WHERE id = ${id}::uuid FOR UPDATE`;
      if (!set) throw NotFound('Target set', id);
      const s = await tx.kpiTargetSet.findUniqueOrThrow({ where: { id } });
      assertScope(user, Permission.KPI_APPROVE, s.companyId, s.facilityId);
      if (s.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `Target set is ${s.status}`);
      if (s.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who drafted the targets cannot approve them', 403);
      if (!approve && (!note || note.length < 3)) throw new DomainError('VALIDATION', 'Give a reason for rejecting', 422);
      if (approve) {
        await tx.kpiTargetSet.updateMany({
          where: { companyId: s.companyId, role: s.role, facilityId: s.facilityId, periodFrom: s.periodFrom, periodTo: s.periodTo, status: 'APPROVED' },
          data: { status: 'SUPERSEDED' },
        });
      }
      const out = await tx.kpiTargetSet.update({ where: { id }, data: { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), decisionNote: note }, include: { targets: true } });
      await this.audit.record(tx, { actorId: user.id, action: approve ? 'KPI_TARGETS_APPROVED' : 'KPI_TARGETS_REJECTED', entityType: 'kpi_target_set', entityId: id, companyId: s.companyId, data: { note, fromDefaults: s.fromDefaults } });
      return out;
    });
  }

  // ───────────── scorecards ─────────────

  /** The approved set for a role and facility covering the period: a facility-specific set wins over a company-wide one. */
  private async approvedSet(tx: Tx, companyId: string, role: string, facilityId: string | null, from: string, to: string) {
    const sets = await tx.kpiTargetSet.findMany({
      where: { companyId, role, status: 'APPROVED', periodFrom: { lte: new Date(from) }, periodTo: { gte: new Date(to) }, OR: [{ facilityId }, { facilityId: null }] },
      include: { targets: true },
      orderBy: [{ periodFrom: 'desc' }],
    });
    return sets.find((s) => s.facilityId === facilityId) ?? sets.find((s) => s.facilityId === null) ?? null;
  }

  /** Compute (or recompute) draft scorecards for every subject of a role. Published scorecards are never overwritten. */
  async generate(user: AuthUser, x: { companyId: string; role: KpiRole; facilityId?: string; periodFrom: string; periodTo: string }) {
    assertScope(user, Permission.KPI_MANAGE, x.companyId, x.facilityId);
    if (!(KPI_ROLES as readonly string[]).includes(x.role)) throw new DomainError('VALIDATION', `Unknown KPI role ${x.role}`, 422);
    if (x.periodTo < x.periodFrom) throw new DomainError('VALIDATION', 'The period ends before it starts', 422);
    const facilityId = x.facilityId ?? null;
    const set = await this.approvedSet(this.prisma as unknown as Tx, x.companyId, x.role, facilityId, x.periodFrom, x.periodTo);
    if (!set) throw new DomainError('NO_APPROVED_TARGETS', `No approved ${x.role} targets cover ${x.periodFrom} to ${x.periodTo}. Default targets are proposals and must be approved first.`, 422);
    const params = { ...DEFAULT_KPI_PARAMS, ...(set.params as Partial<KpiParams>) };
    const subjects: (string | null)[] = x.role.endsWith('_OFFICER') ? await this.metrics.officers(x.companyId, x.role as 'DEBT_OFFICER' | 'CLAIMS_OFFICER') : [null];
    if (!subjects.length) throw new DomainError('NO_SUBJECTS', `Nobody holds the ${x.role} role or a ${x.role} portfolio`, 422);
    const results = [];
    for (const subject of subjects) {
      const measures = await this.metrics.measure(x.role, { companyId: x.companyId, facilityId, from: x.periodFrom, to: x.periodTo, subjectUserId: subject, params, today: today() });
      results.push(await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'kpi:' + x.companyId}))`;
        const live = await tx.kpiScorecard.findFirst({
          where: { companyId: x.companyId, role: x.role, facilityId, periodFrom: new Date(x.periodFrom), periodTo: new Date(x.periodTo), subjectUserId: subject, status: { not: 'SUPERSEDED' } },
          include: { lines: true },
        });
        if (live?.status === 'PUBLISHED') return { scorecardId: live.id, subjectUserId: subject, skipped: 'already published' };
        const manualKept = new Map((live?.lines ?? []).filter((l) => l.manual && l.actual !== null).map((l) => [l.kpiCode, l]));
        const lines = set.targets.map((t) => {
          const def = kpiByCode(t.kpiCode)!;
          const kept = manualKept.get(t.kpiCode);
          const m = def.source === 'MANUAL'
            ? { numerator: kept?.actual?.toString() ?? null, denominator: kept ? '100' : null, actual: kept?.actual?.toString() ?? null, excluded: 0, evidence: { sample: [], counts: { note: 'Entered by the reviewer' } } }
            : measures.get(t.kpiCode) ?? { numerator: null, denominator: null, actual: null, excluded: 0, evidence: { sample: [] } };
          return {
            kpiCode: t.kpiCode, numerator: m.numerator, denominator: m.denominator, excluded: m.excluded, actual: m.actual, target: t.target, weight: t.weight, cap: t.cap,
            score: scoreKpi(m.actual, t.target.toString(), def.direction, Number(t.cap)), manual: def.source === 'MANUAL', note: kept?.note ?? null, evidence: m.evidence as unknown as Prisma.InputJsonValue,
          };
        });
        const total = weightedTotal(lines.map((l) => ({ score: l.score, weight: l.weight })));
        const data = { targetSetId: set.id, totalScore: total, rating: ratingFor(total), preparedBy: user.id, computedAt: new Date() };
        let card;
        if (live) {
          await tx.kpiScoreLine.deleteMany({ where: { scorecardId: live.id } });
          card = await tx.kpiScorecard.update({ where: { id: live.id }, data: { ...data, lines: { create: lines } } });
        } else {
          card = await tx.kpiScorecard.create({ data: { companyId: x.companyId, role: x.role, facilityId, periodFrom: new Date(x.periodFrom), periodTo: new Date(x.periodTo), subjectUserId: subject, ...data, lines: { create: lines } } });
        }
        await this.audit.record(tx, { actorId: user.id, action: live ? 'KPI_SCORECARD_RECOMPUTED' : 'KPI_SCORECARD_COMPUTED', entityType: 'kpi_scorecard', entityId: card.id, companyId: x.companyId, data: { total, targetSetId: set.id } });
        return { scorecardId: card.id, subjectUserId: subject, total };
      }));
    }
    return { targetSetId: set.id, results };
  }

  private canSeeAll(user: AuthUser, companyId: string, facilityId?: string | null) {
    return hasScopedPermission(user, Permission.KPI_MANAGE, companyId, facilityId) || hasScopedPermission(user, Permission.KPI_APPROVE, companyId, facilityId) || hasScopedPermission(user, Permission.AUDIT_READ, companyId, facilityId);
  }

  async listScorecards(user: AuthUser, q: { companyId: string; role?: string; periodFrom?: string; status?: string }) {
    assertScope(user, Permission.KPI_READ, q.companyId);
    const all = this.canSeeAll(user, q.companyId);
    const rows = await this.prisma.kpiScorecard.findMany({
      where: { companyId: q.companyId, role: q.role, periodFrom: q.periodFrom ? new Date(q.periodFrom) : undefined, status: q.status ? (q.status as never) : { not: 'SUPERSEDED' }, ...(all ? {} : { subjectUserId: user.id }) },
      orderBy: [{ periodFrom: 'desc' }, { role: 'asc' }, { totalScore: 'desc' }],
      include: { _count: { select: { appeals: { where: { status: 'OPEN' } } } } },
      take: 500,
    });
    const users = await this.userNames(rows.flatMap((r) => [r.subjectUserId, r.preparedBy, r.publishedBy]).filter((x): x is string => !!x));
    return rows.map(({ _count, ...r }) => ({ ...r, subject: r.subjectUserId ? users.get(r.subjectUserId) ?? null : null, openAppeals: _count.appeals }));
  }

  async getScorecard(user: AuthUser, id: string) {
    const c = await this.prisma.kpiScorecard.findUnique({ where: { id }, include: { lines: true, appeals: { orderBy: { createdAt: 'desc' } }, targetSet: { select: { id: true, name: true, params: true, fromDefaults: true, decidedBy: true, decidedAt: true } } } });
    if (!c) throw NotFound('Scorecard', id);
    assertScope(user, Permission.KPI_READ, c.companyId, c.facilityId);
    if (!this.canSeeAll(user, c.companyId, c.facilityId) && c.subjectUserId !== user.id) throw Forbidden('You can see only your own scorecard');
    const history = await this.prisma.auditLog.findMany({ where: { entityType: 'kpi_scorecard', entityId: id }, orderBy: { seq: 'asc' }, select: { occurredAt: true, actorId: true, action: true, data: true } });
    const users = await this.userNames([c.subjectUserId, c.preparedBy, c.publishedBy, ...c.appeals.flatMap((a) => [a.raisedBy, a.decidedBy]), ...history.map((h) => h.actorId)].filter((x): x is string => !!x));
    const order = KPI_CATALOGUE.map((k) => k.code);
    return {
      ...c,
      subject: c.subjectUserId ? users.get(c.subjectUserId) ?? null : null,
      lines: c.lines.sort((a, b) => order.indexOf(a.kpiCode) - order.indexOf(b.kpiCode)).map((l) => ({ ...l, definition: kpiByCode(l.kpiCode) })),
      appeals: c.appeals.map((a) => ({ ...a, raisedByName: users.get(a.raisedBy)?.name ?? null, decidedByName: a.decidedBy ? users.get(a.decidedBy)?.name ?? null : null })),
      history: history.map((h) => ({ ...h, actor: h.actorId ? users.get(h.actorId)?.name ?? h.actorId : 'system' })),
      people: Object.fromEntries([...users].map(([k, v]) => [k, v.name])),
    };
  }

  private async rescore(tx: Tx, scorecardId: string) {
    const lines = await tx.kpiScoreLine.findMany({ where: { scorecardId } });
    const total = weightedTotal(lines.map((l) => ({ score: l.score?.toString() ?? null, weight: l.weight })));
    return tx.kpiScorecard.update({ where: { id: scorecardId }, data: { totalScore: total, rating: ratingFor(total) } });
  }

  /** Reviewer enters a manual KPI (e.g. a quality sample score, 0–100) and may leave a review note. Draft only. */
  async review(user: AuthUser, id: string, x: { manual?: { kpiCode: string; actual: string; note?: string }[]; reviewNote?: string }) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM kpi_scorecards WHERE id = ${id}::uuid FOR UPDATE`;
      const c = await tx.kpiScorecard.findUnique({ where: { id }, include: { lines: true } });
      if (!c) throw NotFound('Scorecard', id);
      assertScope(user, Permission.KPI_MANAGE, c.companyId, c.facilityId);
      if (c.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `Scorecard is ${c.status}; use an appeal to change a published score`);
      if (c.subjectUserId === user.id) throw new DomainError('SOD_VIOLATION', 'You cannot review your own scorecard', 403);
      for (const m of x.manual ?? []) {
        const line = c.lines.find((l) => l.kpiCode === m.kpiCode);
        if (!line) throw NotFound('KPI line', m.kpiCode);
        if (!line.manual) throw new DomainError('VALIDATION', `${m.kpiCode} is computed, not entered`, 422);
        if (d(m.actual).lt(0) || d(m.actual).gt(100)) throw new DomainError('VALIDATION', 'A review score is 0–100', 422);
        const def = kpiByCode(m.kpiCode)!;
        await tx.kpiScoreLine.update({ where: { id: line.id }, data: { actual: m.actual, numerator: m.actual, denominator: '100', score: scoreKpi(m.actual, line.target.toString(), def.direction, Number(line.cap)), note: m.note ?? line.note } });
      }
      if (x.reviewNote !== undefined) await tx.kpiScorecard.update({ where: { id }, data: { reviewNote: x.reviewNote } });
      const out = await this.rescore(tx, id);
      await this.audit.record(tx, { actorId: user.id, action: 'KPI_SCORECARD_REVIEWED', entityType: 'kpi_scorecard', entityId: id, companyId: c.companyId, data: { manual: x.manual, reviewNote: x.reviewNote } });
      return out;
    });
  }

  /** Publish: a second person (kpi:approve, not the preparer or the subject). Manual KPIs must have been scored. */
  async publish(user: AuthUser, id: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM kpi_scorecards WHERE id = ${id}::uuid FOR UPDATE`;
      const c = await tx.kpiScorecard.findUnique({ where: { id }, include: { lines: true } });
      if (!c) throw NotFound('Scorecard', id);
      assertScope(user, Permission.KPI_APPROVE, c.companyId, c.facilityId);
      if (c.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `Scorecard is ${c.status}`);
      if (c.preparedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who prepared the scorecard cannot publish it', 403);
      if (c.subjectUserId === user.id) throw new DomainError('SOD_VIOLATION', 'You cannot publish your own scorecard', 403);
      const missing = c.lines.filter((l) => l.manual && l.actual === null).map((l) => l.kpiCode);
      if (missing.length) throw new DomainError('MANUAL_SCORE_MISSING', `Enter the review score for ${missing.join(', ')} first`, 422);
      const out = await tx.kpiScorecard.update({ where: { id }, data: { status: 'PUBLISHED', publishedBy: user.id, publishedAt: new Date(), appealUntil: new Date(addDays(today(), APPEAL_DAYS)) } });
      await this.audit.record(tx, { actorId: user.id, action: 'KPI_SCORECARD_PUBLISHED', entityType: 'kpi_scorecard', entityId: id, companyId: c.companyId, data: { total: c.totalScore?.toString() ?? null } });
      return out;
    });
  }

  // ───────────── appeals ─────────────

  /** The person scored (or, for a team card, a manager) appeals one line of a published scorecard within the window. */
  async raiseAppeal(user: AuthUser, scorecardId: string, x: { kpiCode: string; reason: string; proposedActual?: string }) {
    return this.prisma.$transaction(async (tx) => {
      const c = await tx.kpiScorecard.findUnique({ where: { id: scorecardId }, include: { lines: true } });
      if (!c) throw NotFound('Scorecard', scorecardId);
      assertScope(user, Permission.KPI_READ, c.companyId, c.facilityId);
      const mayAppeal = c.subjectUserId ? c.subjectUserId === user.id : hasScopedPermission(user, Permission.KPI_MANAGE, c.companyId, c.facilityId);
      if (!mayAppeal) throw Forbidden('Only the person scored can appeal (a manager for a team scorecard)');
      if (c.status !== 'PUBLISHED') throw Conflict('INVALID_STATUS', 'Only a published scorecard can be appealed');
      if (c.appealUntil && iso(c.appealUntil)! < today()) throw Conflict('APPEAL_WINDOW_CLOSED', `Appeals closed on ${iso(c.appealUntil)}`);
      const line = c.lines.find((l) => l.kpiCode === x.kpiCode);
      if (!line) throw NotFound('KPI line', x.kpiCode);
      try {
        const a = await tx.kpiAppeal.create({ data: { scorecardId, lineId: line.id, raisedBy: user.id, reason: x.reason, proposedActual: x.proposedActual, beforeActual: line.actual, beforeScore: line.score } });
        await this.audit.record(tx, { actorId: user.id, action: 'KPI_APPEAL_RAISED', entityType: 'kpi_scorecard', entityId: scorecardId, companyId: c.companyId, data: { appealId: a.id, kpiCode: x.kpiCode, reason: x.reason, proposedActual: x.proposedActual } });
        return a;
      } catch (e) {
        if (isUniqueViolation(e)) throw Conflict('APPEAL_OPEN', `${x.kpiCode} already has an open appeal`);
        throw e;
      }
    });
  }

  /** Decided by kpi:approve, never the person who raised it. Accepting may set a corrected actual; the line is rescored. */
  async decideAppeal(user: AuthUser, appealId: string, x: { accept: boolean; note: string; actual?: string }) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM kpi_appeals WHERE id = ${appealId}::uuid FOR UPDATE`;
      const a = await tx.kpiAppeal.findUnique({ where: { id: appealId }, include: { line: true, scorecard: true } });
      if (!a) throw NotFound('Appeal', appealId);
      assertScope(user, Permission.KPI_APPROVE, a.scorecard.companyId, a.scorecard.facilityId);
      if (a.status !== 'OPEN') throw Conflict('INVALID_STATUS', `Appeal is ${a.status}`);
      if (a.raisedBy === user.id || a.scorecard.subjectUserId === user.id) throw new DomainError('SOD_VIOLATION', 'You cannot decide an appeal about your own score', 403);
      let afterActual = a.line.actual?.toString() ?? null;
      let afterScore = a.line.score?.toString() ?? null;
      if (x.accept) {
        const newActual = x.actual ?? a.proposedActual?.toString();
        if (newActual === undefined) throw new DomainError('VALIDATION', 'Give the corrected actual to accept the appeal', 422);
        const def = kpiByCode(a.line.kpiCode)!;
        afterActual = newActual;
        afterScore = scoreKpi(newActual, a.line.target.toString(), def.direction, Number(a.line.cap));
        await tx.kpiScoreLine.update({ where: { id: a.lineId }, data: { actual: newActual, score: afterScore, adjusted: true, note: `Appeal accepted: ${x.note}` } });
        await this.rescore(tx, a.scorecardId);
      }
      const out = await tx.kpiAppeal.update({ where: { id: appealId }, data: { status: x.accept ? 'ACCEPTED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), decisionNote: x.note, afterActual, afterScore } });
      await this.audit.record(tx, { actorId: user.id, action: x.accept ? 'KPI_APPEAL_ACCEPTED' : 'KPI_APPEAL_REJECTED', entityType: 'kpi_scorecard', entityId: a.scorecardId, companyId: a.scorecard.companyId, data: { appealId, kpiCode: a.line.kpiCode, before: a.line.actual?.toString() ?? null, after: afterActual, note: x.note } });
      return out;
    });
  }

  async listAppeals(user: AuthUser, companyId: string, status?: string) {
    assertScope(user, Permission.KPI_READ, companyId);
    const all = this.canSeeAll(user, companyId);
    const rows = await this.prisma.kpiAppeal.findMany({
      where: { scorecard: { companyId }, status: status as never, ...(all ? {} : { OR: [{ raisedBy: user.id }, { scorecard: { subjectUserId: user.id } }] }) },
      include: { line: { select: { kpiCode: true, actual: true, target: true, score: true } }, scorecard: { select: { id: true, role: true, periodFrom: true, periodTo: true, subjectUserId: true, totalScore: true } } },
      orderBy: { createdAt: 'desc' },
      take: 300,
    });
    const users = await this.userNames(rows.flatMap((r) => [r.raisedBy, r.decidedBy, r.scorecard.subjectUserId]).filter((x): x is string => !!x));
    return rows.map((r) => ({ ...r, kpiName: kpiByCode(r.line.kpiCode)?.name ?? r.line.kpiCode, raisedByName: users.get(r.raisedBy)?.name ?? null, subject: r.scorecard.subjectUserId ? users.get(r.scorecard.subjectUserId)?.name ?? null : 'Team' }));
  }

  /** Officers known to the KPI module (role holders and portfolio owners), for pickers. */
  async people(user: AuthUser, companyId: string) {
    assertScope(user, Permission.KPI_READ, companyId);
    const rows = await this.prisma.roleAssignment.findMany({ where: { role: { in: ['DEBT_OFFICER', 'CLAIMS_OFFICER', 'DEBT_MANAGER', 'CLAIMS_MANAGER'] }, OR: [{ companyId }, { companyId: null }] }, include: { user: { select: { id: true, displayName: true, email: true, active: true } } } });
    const by = new Map<string, { id: string; name: string; email: string; roles: string[] }>();
    for (const r of rows) {
      if (!r.user.active) continue;
      const cur = by.get(r.userId) ?? { id: r.userId, name: r.user.displayName, email: r.user.email, roles: [] };
      if (!cur.roles.includes(r.role)) cur.roles.push(r.role);
      by.set(r.userId, cur);
    }
    return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private async userNames(ids: string[]) {
    const rows = await this.prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, displayName: true, email: true } });
    return new Map(rows.map((u) => [u.id, { id: u.id, name: u.displayName, email: u.email }]));
  }
}
