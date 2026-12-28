import { Injectable } from '@nestjs/common';
import { d, Decimal, Permission, POLICY_RULE, POLICY_RULES, resolveRule, RuleVersion, ruleValueProblem } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { Conflict, DomainError, NotFound } from '../common/errors';

const today = () => new Date().toISOString().slice(0, 10);
const iso = (x: Date) => x.toISOString().slice(0, 10);
/**
 * Credit rules are proposed and approved by credit people; journal, document and intelligence rules by accountants and the finance
 * controller (period:manage); tariff rules by the tariff team and the Tariff Committee; the rest by treasury.
 */
const perms = (key: string) =>
  key.startsWith('PLAN_') || key.startsWith('BILLING_') || key.startsWith('CLAIM_') ? { manage: Permission.AR_MANAGE, approve: Permission.AR_APPROVE }
  : key.startsWith('TARIFF_') ? { manage: Permission.TARIFF_MANAGE, approve: Permission.TARIFF_APPROVE }
  : key.startsWith('JOURNAL_') || key.startsWith('DOCUMENT_') || key.startsWith('INTELLIGENCE_') ? { manage: Permission.JOURNAL_CREATE, approve: Permission.PERIOD_MANAGE }
  : { manage: Permission.CASH_MANAGE, approve: Permission.CASH_APPROVE };

/**
 * The maintained rules table (answer to question 10): dated versions of each rule per company or facility. One person
 * proposes a value from a date, another approves it; approved versions never change, a later one takes over from its date.
 */
@Injectable()
export class RulesService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async versions(db: Tx | PrismaService, companyId: string): Promise<RuleVersion[]> {
    const rows = await db.policyRule.findMany({ where: { companyId, status: 'APPROVED' }, select: { key: true, facilityId: true, value: true, effectiveFrom: true } });
    return rows.map((r) => ({ key: r.key, facilityId: r.facilityId, value: r.value, effectiveFrom: iso(r.effectiveFrom) }));
  }

  /** The rule in force for a company (and facility) on a date. */
  async value(db: Tx | PrismaService, companyId: string, key: string, facilityId: string | null = null, date = today()): Promise<Decimal> {
    return d(resolveRule(await this.versions(db, companyId), key, facilityId, date).value);
  }

  /** Readable by treasury (cash:read), credit control (ar:read), the ledger team (ledger:read) and the tariff team (tariff:read), who each maintain some rules. */
  async list(user: AuthUser, companyId: string) {
    if (![Permission.AR_READ, Permission.LEDGER_READ, Permission.TARIFF_READ].some((p) => hasScopedPermission(user, p, companyId))) assertScope(user, Permission.CASH_READ, companyId);
    const [rows, facilities] = await Promise.all([
      this.prisma.policyRule.findMany({ where: { companyId }, orderBy: [{ key: 'asc' }, { effectiveFrom: 'desc' }, { proposedAt: 'desc' }] }),
      this.prisma.facility.findMany({ where: { companyId }, select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } }),
    ]);
    const names = new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.flatMap((r) => [r.proposedBy, r.decidedBy]).filter((x): x is string => !!x))] } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    const approved = rows.filter((r) => r.status === 'APPROVED').map((r) => ({ key: r.key, facilityId: r.facilityId, value: r.value, effectiveFrom: iso(r.effectiveFrom) }));
    const now = today();
    const fac = new Map(facilities.map((f) => [f.id, f]));
    return {
      facilities,
      rules: POLICY_RULES.map((def) => ({
        ...def,
        current: resolveRule(approved, def.key, null, now),
        facilityValues: def.scope === 'FACILITY' ? facilities.map((f) => ({ facility: f, ...resolveRule(approved, def.key, f.id, now) })).filter((x) => x.source === 'FACILITY') : [],
        versions: rows.filter((r) => r.key === def.key).map((r) => ({
          ...r, effectiveFrom: iso(r.effectiveFrom), facility: r.facilityId ? fac.get(r.facilityId) ?? null : null,
          proposedByName: names.get(r.proposedBy) ?? null, decidedByName: r.decidedBy ? names.get(r.decidedBy) ?? null : null,
        })),
      })),
    };
  }

  async propose(user: AuthUser, x: { companyId: string; facilityId?: string | null; key: string; value: string; effectiveFrom: string; reason: string }) {
    const def = POLICY_RULE[x.key];
    if (!def) throw new DomainError('VALIDATION', `Unknown rule ${x.key}`, 422);
    assertScope(user, perms(x.key).manage, x.companyId);
    const problem = ruleValueProblem(x.key, x.value, x.facilityId ?? null);
    if (problem) throw new DomainError('VALIDATION', problem, 422);
    if (x.effectiveFrom < today()) throw new DomainError('VALIDATION', 'A rule change cannot start in the past', 422);
    if (x.facilityId) {
      const f = await this.prisma.facility.findUnique({ where: { id: x.facilityId } });
      if (!f || f.companyId !== x.companyId) throw NotFound('Facility', x.facilityId);
    }
    return this.prisma.tx(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rules:${x.companyId}:${x.key}:${x.facilityId ?? ''}`}))`;
      if (await tx.policyRule.count({ where: { companyId: x.companyId, key: x.key, facilityId: x.facilityId ?? null, status: 'DRAFT' } })) throw Conflict('RULE_PENDING', `A change to ${def.name.toLowerCase()} is already waiting for approval`);
      const r = await tx.policyRule.create({ data: { companyId: x.companyId, facilityId: x.facilityId ?? null, key: x.key, value: x.value, effectiveFrom: new Date(x.effectiveFrom), reason: x.reason, proposedBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'POLICY_RULE_PROPOSED', entityType: 'tr_policy_rule', entityId: r.id, companyId: x.companyId, data: { key: x.key, facilityId: x.facilityId ?? null, value: x.value, effectiveFrom: x.effectiveFrom, reason: x.reason } });
      return r;
    });
  }

  async decide(user: AuthUser, id: string, approve: boolean, note?: string) {
    return this.prisma.tx(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM tr_policy_rules WHERE id = ${id}::uuid FOR UPDATE`;
      if (!row) throw NotFound('Rule change', id);
      const r = await tx.policyRule.findUniqueOrThrow({ where: { id } });
      assertScope(user, perms(r.key).approve, r.companyId);
      if (r.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `This change is ${r.status.toLowerCase()}`);
      if (r.proposedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who proposed a rule change cannot approve or reject it', 403);
      if (!approve && (!note || note.trim().length < 3)) throw new DomainError('VALIDATION', 'Give a reason for rejecting', 422);
      if (approve && iso(r.effectiveFrom) < today()) throw new DomainError('VALIDATION', 'This change was due to start in the past; propose it again with a new date', 422);
      const out = await tx.policyRule.update({ where: { id }, data: { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), decisionNote: note ?? null } });
      await this.audit.record(tx, { actorId: user.id, action: approve ? 'POLICY_RULE_APPROVED' : 'POLICY_RULE_REJECTED', entityType: 'tr_policy_rule', entityId: id, companyId: r.companyId, data: { key: r.key, facilityId: r.facilityId, value: r.value, effectiveFrom: iso(r.effectiveFrom), note: note ?? null } });
      return out;
    });
  }

  async cancel(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const r = await tx.policyRule.findUnique({ where: { id } });
      if (!r) throw NotFound('Rule change', id);
      assertScope(user, perms(r.key).manage, r.companyId);
      if (r.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `This change is ${r.status.toLowerCase()}`);
      if (r.proposedBy !== user.id) throw new DomainError('FORBIDDEN', 'Only the person who proposed a change can withdraw it', 403);
      await this.audit.record(tx, { actorId: user.id, action: 'POLICY_RULE_WITHDRAWN', entityType: 'tr_policy_rule', entityId: id, companyId: r.companyId, data: { key: r.key } });
      return tx.policyRule.update({ where: { id }, data: { status: 'CANCELLED' } });
    });
  }
}
