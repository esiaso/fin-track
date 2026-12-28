import { Injectable } from '@nestjs/common';
import { FiFinding, Prisma } from '@prisma/client';
import { FINDING_DOMAINS, FindingAction, FindingDomain, FindingOutcome, nextFindingStatus, Permission, ruleQuality } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { Conflict, DomainError, Forbidden, NotFound } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { JournalsService } from '../ledger/journals.service';
import { canSee, dec, iso, reach, s4, today, visibleDomains } from './intelligence-common';
import { ProposalLine } from './runs.service';

const RISK_ORDER = Prisma.sql`CASE f.risk WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END`;
export interface FindingFilter { status?: string; risk?: string; domain?: string; category?: string; assignedTo?: string; search?: string; page?: number }
const PAGE = 50;

/** Findings and their investigation. Every step is recorded; none of them touches the records the finding is about. */
@Injectable()
export class FindingsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly outbox: OutboxService, private readonly journals: JournalsService) {}

  // ───────────── reading ─────────────

  /** SQL condition (alias f) for the findings a person may see. */
  private seen(user: AuthUser, companyId: string): Prisma.Sql {
    const parts = [...visibleDomains(user, companyId)].map(([domain, facilities]) =>
      facilities === null ? Prisma.sql`f.domain = ${domain}` : Prisma.sql`(f.domain = ${domain} AND f.facility_id = ANY(${facilities}::uuid[]))`);
    return parts.length ? Prisma.sql`(${Prisma.join(parts, ' OR ')})` : Prisma.sql`FALSE`;
  }

  async list(user: AuthUser, companyId: string, q: FindingFilter) {
    assertScope(user, Permission.INTELLIGENCE_READ, companyId);
    const page = Math.max(1, q.page ?? 1);
    const where = [
      Prisma.sql`f.company_id = ${companyId}::uuid`, this.seen(user, companyId),
      q.status === 'ACTIVE' ? Prisma.sql`f.status <> 'CLOSED'` : q.status ? Prisma.sql`f.status::text = ${q.status}` : null,
      q.risk ? Prisma.sql`f.risk = ${q.risk}` : null, q.domain ? Prisma.sql`f.domain = ${q.domain}` : null, q.category ? Prisma.sql`f.category = ${q.category}` : null,
      q.assignedTo === 'me' ? Prisma.sql`f.assigned_to = ${user.id}::uuid` : q.assignedTo === 'none' ? Prisma.sql`f.assigned_to IS NULL` : null,
      q.search ? Prisma.sql`(f.finding_no ILIKE ${`%${q.search}%`} OR f.title ILIKE ${`%${q.search}%`} OR EXISTS (SELECT 1 FROM fi_finding_transactions t WHERE t.finding_id = f.id AND t.reference ILIKE ${`%${q.search}%`}))` : null,
    ].filter((x): x is Prisma.Sql => x !== null);
    const cond = Prisma.join(where, ' AND ');
    const [ids, [{ total }]] = await Promise.all([
      this.prisma.$queryRaw<{ id: string }[]>`SELECT f.id FROM fi_findings f WHERE ${cond} ORDER BY (f.status = 'CLOSED'), ${RISK_ORDER}, f.exposure DESC, f.finding_no LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`,
      this.prisma.$queryRaw<{ total: number }[]>`SELECT COUNT(*)::int AS total FROM fi_findings f WHERE ${cond}`,
    ]);
    const rows = new Map((await this.prisma.fiFinding.findMany({ where: { id: { in: ids.map((i) => i.id) } } })).map((f) => [f.id, f]));
    return { total, page, pageSize: PAGE, rows: await this.present(ids.map((i) => rows.get(i.id)!)) };
  }

  /** Open findings by risk and area, for the dashboard. */
  async summary(user: AuthUser, companyId: string) {
    const rows = await this.prisma.$queryRaw<{ risk: string; n: number; exposure: string }[]>`
      SELECT f.risk, COUNT(*)::int AS n, SUM(f.exposure)::text AS exposure FROM fi_findings f WHERE f.company_id = ${companyId}::uuid AND f.status <> 'CLOSED' AND ${this.seen(user, companyId)} GROUP BY f.risk`;
    const { rows: top } = await this.list(user, companyId, { status: 'ACTIVE' });
    return { byRisk: rows, top: top.slice(0, 6) };
  }

  async get(user: AuthUser, id: string) {
    const f = await this.load(user, id);
    const [transactions, events] = await Promise.all([
      this.prisma.fiFindingTransaction.findMany({ where: { findingId: id }, orderBy: { position: 'asc' }, take: 200 }),
      this.prisma.fiFindingEvent.findMany({ where: { findingId: id }, orderBy: { createdAt: 'asc' } }),
    ]);
    const [row] = await this.present([f]);
    const names = await this.userNames(events.map((e) => e.actorId));
    const mine = (perm: Permission) => canSee(user, f.companyId, f, perm);
    const involved = f.involvedUserIds.includes(user.id);
    const investigate = mine(Permission.INTELLIGENCE_INVESTIGATE);
    const manage = mine(Permission.INTELLIGENCE_MANAGE);
    const can = (action: FindingAction) => nextFindingStatus(f.status, action, f.risk) !== null;
    const proposal = f.proposal as unknown as { description: string; lines: ProposalLine[] } | null;
    const accounts = proposal ? new Map((await this.prisma.account.findMany({ where: { id: { in: proposal.lines.map((l) => l.accountId) } }, select: { id: true, code: true, name: true } })).map((a) => [a.id, `${a.code} ${a.name}`])) : new Map<string, string>();
    const draft = f.draftJournalId ? await this.prisma.journal.findUnique({ where: { id: f.draftJournalId }, select: { id: true, status: true, journalNo: true } }) : null;
    return {
      ...row,
      transactions: transactions.map((t) => ({ id: t.id, role: t.role, entityType: t.entityType, entityId: t.entityId, reference: t.reference, date: iso(t.txnDate), amount: s4(dec(t.amount)) })),
      transactionCount: await this.prisma.fiFindingTransaction.count({ where: { findingId: id } }),
      events: events.map((e) => ({ id: e.id, action: e.action, note: e.note, at: e.createdAt, by: e.actorId === SYSTEM_ACTOR_ID ? 'Finance intelligence' : names.get(e.actorId) ?? 'Unknown user' })),
      proposal: proposal && { description: proposal.description, lines: proposal.lines.map((l) => ({ account: accounts.get(l.accountId) ?? 'Unknown account', currency: l.currency, debit: l.debit, credit: l.credit })) },
      draftJournal: draft,
      actions: {
        take: investigate && !involved && can('ASSIGN') && f.assignedTo !== user.id, assign: manage && can('ASSIGN'), start: f.assignedTo === user.id && can('START'),
        conclude: f.assignedTo === user.id && can('CONCLUDE'), review: manage && !involved && f.concludedBy !== user.id && can('ACCEPT'), comment: investigate && f.status !== 'CLOSED',
        draftJournal: !!proposal && !f.draftJournalId && f.status !== 'CLOSED' && hasScopedPermission(user, Permission.JOURNAL_CREATE, f.companyId, f.facilityId), involved,
      },
    };
  }

  /** People who may investigate a finding: they hold the permissions and did not prepare or approve its records. */
  async candidates(user: AuthUser, id: string) {
    const f = await this.load(user, id, Permission.INTELLIGENCE_MANAGE);
    return (await this.investigators(f.companyId, f)).filter((u) => !f.involvedUserIds.includes(u.id));
  }

  private async investigators(companyId: string, f: { domain: string; facilityId: string | null }) {
    const users = await this.prisma.user.findMany({ where: { active: true, roles: { some: { OR: [{ companyId }, { companyId: null }] } } }, include: { roles: true }, orderBy: { displayName: 'asc' } });
    return users.filter((u) => canSee(u, companyId, f, Permission.INTELLIGENCE_INVESTIGATE)).map((u) => ({ id: u.id, name: u.displayName }));
  }

  async quality(user: AuthUser, companyId: string) {
    assertScope(user, Permission.INTELLIGENCE_READ, companyId);
    const rows = await this.prisma.$queryRaw<{ rule: string; outcome: string | null; count: number }[]>`
      SELECT f.rule, CASE WHEN f.status = 'CLOSED' THEN f.outcome END AS outcome, COUNT(*)::int AS count FROM fi_findings f WHERE f.company_id = ${companyId}::uuid AND ${this.seen(user, companyId)} GROUP BY 1, 2`;
    return ruleQuality(rows);
  }

  // ───────────── investigation ─────────────

  async assign(user: AuthUser, id: string, assigneeId: string, note?: string) {
    const self = assigneeId === user.id;
    return this.act(user, id, self ? Permission.INTELLIGENCE_INVESTIGATE : Permission.INTELLIGENCE_MANAGE, 'ASSIGN', async (tx, f) => {
      if (f.involvedUserIds.includes(assigneeId)) throw new DomainError('SOD_VIOLATION', 'That person prepared or approved these records, so someone else must look into them', 403);
      // An officer may pick up what nobody holds; moving a finding from one person to another is the manager's call.
      if (self && f.assignedTo && f.assignedTo !== user.id && !canSee(user, f.companyId, f, Permission.INTELLIGENCE_MANAGE)) throw Forbidden('This finding is assigned to someone else; ask a manager to reassign it');
      const person = await tx.user.findUnique({ where: { id: assigneeId }, include: { roles: true } });
      if (!person?.active || !canSee(person, f.companyId, f, Permission.INTELLIGENCE_INVESTIGATE)) throw new DomainError('VALIDATION', 'That person may not investigate this kind of finding', 422);
      return { data: { assignedTo: assigneeId, assignedAt: new Date() }, note, detail: { assignedTo: assigneeId } };
    });
  }

  start(user: AuthUser, id: string) {
    return this.act(user, id, Permission.INTELLIGENCE_INVESTIGATE, 'START', async (_tx, f) => {
      this.mustHold(user, f);
      return { data: {} };
    });
  }

  conclude(user: AuthUser, id: string, outcome: FindingOutcome, resolution: string) {
    return this.act(user, id, Permission.INTELLIGENCE_INVESTIGATE, 'CONCLUDE', async (_tx, f, next) => {
      this.mustHold(user, f);
      const now = new Date();
      return { data: { outcome, resolution, concludedBy: user.id, concludedAt: now, closedAt: next === 'CLOSED' ? now : null }, note: resolution, detail: { outcome } };
    });
  }

  review(user: AuthUser, id: string, accept: boolean, note: string) {
    return this.act(user, id, Permission.INTELLIGENCE_MANAGE, accept ? 'ACCEPT' : 'RETURN', async (_tx, f) => {
      if (f.concludedBy === user.id) throw new DomainError('SOD_VIOLATION', 'You cannot review your own conclusion', 403);
      if (f.involvedUserIds.includes(user.id)) throw new DomainError('SOD_VIOLATION', 'You prepared or approved these records, so someone else must review the finding', 403);
      return { data: accept ? { reviewedBy: user.id, closedAt: new Date() } : { outcome: null, resolution: null, concludedBy: null, concludedAt: null }, note };
    });
  }

  async comment(user: AuthUser, id: string, note: string) {
    const f = await this.load(user, id, Permission.INTELLIGENCE_INVESTIGATE);
    if (f.status === 'CLOSED') throw Conflict('INVALID_STATUS', 'This finding is closed');
    await this.prisma.fiFindingEvent.create({ data: { findingId: id, action: 'COMMENT', actorId: user.id, note } });
    return this.get(user, id);
  }

  /**
   * Turns the proposed correction into a DRAFT journal through the ordinary manual-journal path, under the accountant's
   * own name and permission. It still needs validation, approval and posting by other people.
   */
  async draftJournal(user: AuthUser, id: string, journalDate = today()) {
    const f = await this.load(user, id);
    assertScope(user, Permission.JOURNAL_CREATE, f.companyId, f.facilityId);
    const proposal = f.proposal as unknown as { description: string; lines: ProposalLine[] } | null;
    if (!proposal) throw new DomainError('NO_PROPOSAL', 'No correcting journal can be proposed for this finding; follow its recommended action', 422);
    if (f.status === 'CLOSED') throw Conflict('INVALID_STATUS', 'This finding is closed');
    const { journal, created } = await this.journals.createManual(user, {
      companyId: f.companyId, facilityId: f.facilityId, journalDate, description: `${proposal.description} (${f.findingNo})`, idempotencyKey: `FI:${f.id}`,
      lines: proposal.lines.map((l) => ({ ...l, dimensions: { finding: f.findingNo } })),
    });
    if (created || !f.draftJournalId)
      await this.prisma.tx(async (tx) => {
        await tx.fiFinding.update({ where: { id }, data: { draftJournalId: journal.id } });
        await tx.fiFindingEvent.create({ data: { findingId: id, action: 'JOURNAL_DRAFTED', actorId: user.id, data: { journalId: journal.id } } });
        await this.audit.record(tx, { actorId: user.id, action: 'FINDING_JOURNAL_DRAFTED', entityType: 'fi_finding', entityId: id, companyId: f.companyId, data: { findingNo: f.findingNo, journalId: journal.id } });
      });
    return this.get(user, id);
  }

  // ───────────── officers ─────────────

  async officers(user: AuthUser, companyId: string) {
    assertScope(user, Permission.INTELLIGENCE_READ, companyId);
    const rows = await this.prisma.fiDomainOfficer.findMany({ where: { companyId } });
    const names = await this.userNames(rows.map((r) => r.userId));
    const manage = reach(user, Permission.INTELLIGENCE_MANAGE, companyId) === null;
    return {
      canManage: manage,
      rows: await Promise.all(FINDING_DOMAINS.map(async (domain) => {
        const r = rows.find((x) => x.domain === domain);
        return { domain, officer: r ? { id: r.userId, name: names.get(r.userId) ?? 'Unknown user' } : null, candidates: manage ? await this.investigators(companyId, { domain, facilityId: null }) : [] };
      })),
    };
  }

  async setOfficer(user: AuthUser, companyId: string, domain: FindingDomain, userId: string | null) {
    assertScope(user, Permission.INTELLIGENCE_MANAGE, companyId);
    if (userId && !(await this.investigators(companyId, { domain, facilityId: null })).some((u) => u.id === userId)) throw new DomainError('VALIDATION', 'That person may not investigate this kind of finding', 422);
    await this.prisma.tx(async (tx) => {
      if (userId) await tx.fiDomainOfficer.upsert({ where: { companyId_domain: { companyId, domain } }, update: { userId, updatedBy: user.id }, create: { companyId, domain, userId, updatedBy: user.id } });
      else await tx.fiDomainOfficer.deleteMany({ where: { companyId, domain } });
      await this.audit.record(tx, { actorId: user.id, action: 'INTELLIGENCE_OFFICER_SET', entityType: 'fi_domain_officer', entityId: domain, companyId, data: { domain, userId } });
    });
    return this.officers(user, companyId);
  }

  // ───────────── shared steps ─────────────

  private mustHold(user: AuthUser, f: FiFinding) {
    if (f.assignedTo !== user.id) throw Forbidden('Only the assigned officer can do this');
  }

  /** A finding a person may not see is reported as missing, so its existence is not given away. */
  private async load(user: AuthUser, id: string, perm?: Permission): Promise<FiFinding> {
    const f = await this.prisma.fiFinding.findUnique({ where: { id } });
    if (!f || !canSee(user, f.companyId, f)) throw NotFound('Finding', id);
    if (perm && !canSee(user, f.companyId, f, perm)) throw Forbidden(`No ${perm} access for this finding`);
    return f;
  }

  private async act(
    user: AuthUser, id: string, perm: Permission, action: FindingAction,
    fn: (tx: Tx, f: FiFinding, next: string) => Promise<{ data: Prisma.FiFindingUncheckedUpdateInput; note?: string; detail?: Record<string, unknown> }>,
  ) {
    await this.load(user, id, perm);
    await this.prisma.tx(async (tx) => {
      await tx.$queryRaw`SELECT id FROM fi_findings WHERE id = ${id}::uuid FOR UPDATE`;
      const f = await tx.fiFinding.findUniqueOrThrow({ where: { id } });
      const next = nextFindingStatus(f.status, action, f.risk);
      if (!next) throw Conflict('INVALID_STATUS', `This finding is ${f.status.replace('_', ' ').toLowerCase()}, so that step is not possible now`);
      const { data, note, detail } = await fn(tx, f, next);
      await tx.fiFinding.update({ where: { id }, data: { ...data, status: next } });
      const past = { ASSIGN: 'ASSIGNED', START: 'STARTED', CONCLUDE: 'CONCLUDED', ACCEPT: 'ACCEPTED', RETURN: 'RETURNED' }[action];
      await tx.fiFindingEvent.create({ data: { findingId: id, action: past, actorId: user.id, note: note ?? null, data: (detail ?? {}) as Prisma.InputJsonValue } });
      await this.audit.record(tx, { actorId: user.id, action: `FINDING_${past}`, entityType: 'fi_finding', entityId: id, companyId: f.companyId, data: { findingNo: f.findingNo, from: f.status, to: next, ...detail } });
      await this.outbox.add(tx, { aggregateType: 'fi_finding', aggregateId: id, eventType: 'fintrack.intelligence.finding.status_changed', payload: { finding_id: id, finding_no: f.findingNo, company_id: f.companyId, from: f.status, to: next, outcome: (data.outcome as string | undefined) ?? (action === 'RETURN' ? null : f.outcome) } });
    });
    return this.get(user, id);
  }

  private async userNames(ids: (string | null)[]) {
    const known = [...new Set(ids.filter((x): x is string => !!x))];
    return new Map((await this.prisma.user.findMany({ where: { id: { in: known } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
  }

  private async present(rows: FiFinding[]) {
    const pick = (k: 'facilityId' | 'departmentId' | 'voteHeadId' | 'accountId' | 'supplierId' | 'payerId') => ({ where: { id: { in: [...new Set(rows.map((r) => r[k]).filter((x): x is string => !!x))] } } });
    const [facilities, departments, heads, accounts, suppliers, payers, users] = await Promise.all([
      this.prisma.facility.findMany(pick('facilityId')), this.prisma.department.findMany(pick('departmentId')), this.prisma.voteHead.findMany(pick('voteHeadId')), this.prisma.account.findMany(pick('accountId')),
      this.prisma.supplier.findMany(pick('supplierId')), this.prisma.payer.findMany(pick('payerId')), this.userNames(rows.flatMap((r) => [r.assignedTo, r.concludedBy, r.reviewedBy])),
    ]);
    const label = <T extends { id: string }>(xs: T[], id: string | null, f: (x: T) => string) => { const x = xs.find((y) => y.id === id); return x ? f(x) : null; };
    const codeName = (x: { code: string; name: string }) => `${x.code} ${x.name}`;
    return rows.map((r) => ({
      id: r.id, findingNo: r.findingNo, rule: r.rule, category: r.category, domain: r.domain, title: r.title, period: r.periodCode, currency: r.currency, exposure: s4(dec(r.exposure)), risk: r.risk,
      confidence: Number(r.confidence), evidence: r.evidence, explanation: r.explanation, explanationSource: r.explanationSource, explanationModel: r.explanationModel, recommendation: r.recommendation,
      facility: label(facilities, r.facilityId, (x) => x.name), department: label(departments, r.departmentId, (x) => x.name), costCentre: label(heads, r.voteHeadId, codeName), account: label(accounts, r.accountId, codeName),
      party: label(suppliers, r.supplierId, (x) => x.name) ?? label(payers, r.payerId, (x) => x.name), sourcePath: r.sourcePath, status: r.status, stillDetected: r.stillDetected,
      assignedTo: r.assignedTo ? { id: r.assignedTo, name: users.get(r.assignedTo) ?? 'Unknown user' } : null, outcome: r.outcome, resolution: r.resolution,
      concludedBy: r.concludedBy ? users.get(r.concludedBy) ?? null : null, reviewedBy: r.reviewedBy ? users.get(r.reviewedBy) ?? null : null, closedAt: r.closedAt, createdAt: r.createdAt,
    }));
  }
}
