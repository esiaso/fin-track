import { Injectable, Logger } from '@nestjs/common';
import { FiFinding, FiRun, Prisma } from '@prisma/client';
import {
  budgetForecastProblem, cashForecastProblem, d, Decimal, EngineEvidence, EngineFinding, fillTokens, findingProblem, needsReview, Permission,
} from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { Conflict, DomainError, isUniqueViolation } from '../common/errors';
import { sha256 } from '../common/hash';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { RulesService } from '../treasury/rules.service';
import { EngineClient } from './engine.client';
import { Control, SourceRecord, SourcesService, Subject } from './sources.service';
import { addDays, canSee, iso, monthEnd, nextDocNo, s4, reach, today } from './intelligence-common';

export type PartName = 'anomalies' | 'budget' | 'cashFlow';
export interface Part { status: 'OK' | 'SKIPPED' | 'FAILED'; reason?: string; controls: Control[]; counts: Record<string, number>; tested?: Record<string, number>; notes: string[]; refused: { rule: string; problem: string }[] }
interface Accepted { part: PartName; finding: EngineFinding; records: Map<string, SourceRecord>; subject?: Subject; usualAccount?: string }
export interface ProposalLine { accountId: string; currency: string; debit: string; credit: string; facilityId: string | null; departmentId: string | null; description: string }

const MAX_FINDINGS = 500;
const MAX_REWORDED = 25;
const STALE_MINUTES = 30;
const PARTS: PartName[] = ['anomalies', 'budget', 'cashFlow'];
/** Conditions that last for months. While one is open, a later month brings it up to date instead of raising it again. */
const ROLLING = new Set(['BUDGET_OVERRUN', 'BUDGET_FORECAST_OVERRUN', 'BUDGET_UNDERUSED', 'LIQUIDITY_SHORTFALL', 'LIQUIDITY_AT_RISK', 'DELAYED_RECEIVABLE', 'COLLECTIONS_FALLING']);
const sameCondition = (rule: string, voteHeadId: string | null | undefined, payerId: string | null | undefined) => `${rule}|${voteHeadId ?? ''}|${payerId ?? ''}`;
/** Which part of a run looks for a rule: a part that did not finish says nothing about the findings it raised before. */
const partOf = (f: { domain: string; rule: string }): PartName =>
  f.domain === 'BUDGET' ? 'budget' : ['LIQUIDITY_SHORTFALL', 'LIQUIDITY_AT_RISK', 'DELAYED_RECEIVABLE', 'COLLECTIONS_FALLING'].includes(f.rule) ? 'cashFlow' : 'anomalies';

/**
 * Runs an analysis: read the records and tie them to the ledger, ask the engine, check its answer, then store findings
 * and forecasts. Nothing outside the fi_ tables (and the audit trail and outbox) is ever written.
 */
@Injectable()
export class RunsService {
  private readonly log = new Logger(RunsService.name);
  constructor(
    private readonly prisma: PrismaService, private readonly engine: EngineClient, private readonly sources: SourcesService,
    private readonly rules: RulesService, private readonly audit: AuditService, private readonly outbox: OutboxService,
  ) {}

  // ───────────── starting ─────────────

  async request(user: AuthUser, companyId: string, asOf?: string) {
    assertScope(user, Permission.INTELLIGENCE_MANAGE, companyId);
    if (!this.engine.configured) throw new DomainError('INTELLIGENCE_UNAVAILABLE', 'The intelligence engine is not set up on this server', 503);
    if (asOf && asOf > today()) throw new DomainError('VALIDATION', 'An analysis cannot look at a date in the future', 422);
    return this.enqueue(companyId, asOf ?? today(), 'MANUAL', user.id);
  }

  private async enqueue(companyId: string, asOf: string, trigger: 'MANUAL' | 'SCHEDULED', actorId: string): Promise<FiRun> {
    try {
      return await this.prisma.tx(async (tx) => {
        const run = await tx.fiRun.create({ data: { companyId, runNo: await nextDocNo(tx, companyId, 'FI_RUN', 'FR'), trigger, asOf: new Date(asOf), requestedBy: actorId } });
        await this.audit.record(tx, { actorId, action: 'INTELLIGENCE_RUN_REQUESTED', entityType: 'fi_run', entityId: run.id, companyId, data: { runNo: run.runNo, asOf, trigger } });
        return run;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw Conflict('RUN_IN_PROGRESS', 'An analysis is already waiting or running');
      throw err;
    }
  }

  /** Worker: queue today's analysis for every active company that has none yet. */
  async schedule() {
    if (!this.engine.configured || process.env.INTELLIGENCE_DAILY_RUN === 'false') return;
    const asOf = today();
    const companies = await this.prisma.company.findMany({ where: { active: true }, select: { id: true } });
    for (const c of companies) {
      if (await this.prisma.fiRun.count({ where: { companyId: c.id, OR: [{ asOf: new Date(asOf), trigger: 'SCHEDULED' }, { status: { in: ['QUEUED', 'RUNNING'] } }] } })) continue;
      await this.enqueue(c.id, asOf, 'SCHEDULED', SYSTEM_ACTOR_ID).catch((err) => this.log.warn(err instanceof Error ? err.message : err));
    }
  }

  /** Worker: take queued analyses one by one. Safe with several workers: each run is claimed once. */
  async processQueue(companyId?: string): Promise<number> {
    await this.prisma.fiRun.updateMany({
      where: { status: 'RUNNING', startedAt: { lt: new Date(Date.now() - STALE_MINUTES * 60_000) } },
      data: { status: 'FAILED', error: 'The analysis stopped before it finished', finishedAt: new Date() },
    });
    let done = 0;
    for (;;) {
      const [claimed] = await this.prisma.$queryRaw<{ id: string }[]>`
        UPDATE fi_runs SET status = 'RUNNING', started_at = now()
         WHERE id = (SELECT id FROM fi_runs WHERE status = 'QUEUED' ${companyId ? Prisma.sql`AND company_id = ${companyId}::uuid` : Prisma.empty} ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id`;
      if (!claimed) return done;
      await this.execute(claimed.id);
      done++;
    }
  }

  // ───────────── one analysis ─────────────

  private async execute(runId: string) {
    const run = await this.prisma.fiRun.findUniqueOrThrow({ where: { id: runId } });
    const { companyId } = run;
    const asOf = iso(run.asOf);
    const parts = {} as Record<PartName, Part>;
    const accepted: Accepted[] = [];
    const forecasts: { kind: 'CASH_FLOW' | 'BUDGET'; data: Prisma.InputJsonValue }[] = [];
    const hashes: string[] = [];
    let engineVersion: string | null = null;
    try {
      const { baseCurrency: currency } = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
      const rule = async (key: string) => s4(await this.rules.value(this.prisma, companyId, key, null, asOf));
      const materiality = await rule('INTELLIGENCE_MATERIALITY');

      await this.part(parts, 'anomalies', async (p) => {
        const src = await this.sources.anomalies(companyId, asOf, materiality, await rule('RELEASE_DUAL_ABOVE'), currency);
        this.requireTie(p, src);
        const body = JSON.stringify(src.body);
        hashes.push(sha256(body));
        const res = await this.engine.anomalies(body);
        engineVersion = res.engine_version;
        p.tested = res.tested;
        p.notes.push(...res.notes);
        const amounts = new Map([...src.records].map(([id, r]) => [id, r.amount]));
        const invoices = src.body.transactions as { id: string; kind: string; party?: string; account?: string; date: string }[];
        for (const finding of res.findings) {
          const problem = findingProblem(finding, amounts, src.limits);
          if (problem) { p.refused.push({ rule: finding.rule, problem }); continue; }
          accepted.push({ part: 'anomalies', finding, records: src.records, subject: finding.subject ? src.subjects.get(finding.subject) : undefined, usualAccount: finding.rule === 'SUPPLIER_NEW_ACCOUNT' ? usualAccount(invoices, finding) : undefined });
        }
      });

      await this.part(parts, 'budget', async (p) => {
        const src = await this.sources.budget(companyId, asOf, materiality, currency);
        if (!src) { p.status = 'SKIPPED'; p.reason = 'There is no approved budget for this date'; return; }
        this.requireTie(p, src);
        const body = JSON.stringify(src.body);
        hashes.push(sha256(body));
        const res = await this.engine.budget(body);
        engineVersion = res.engine_version;
        p.notes.push(...res.notes);
        const problem = budgetForecastProblem(res.rows, src.body.vote_heads);
        if (problem) throw new DomainError('ENGINE_RESULT_REFUSED', `The budget forecast ${problem}`);
        // A forecast overrun may exceed the budget itself; its limit is the overrun in the row just checked.
        for (const r of res.rows) src.limits.set(r.id, Decimal.max(src.limits.get(r.id)!, d(r.forecast).minus(r.appropriation).abs()).toFixed(4));
        this.takeSubjects(p, 'budget', res.findings, new Map(), src.subjects, src.limits, accepted);
        const sent = new Map(src.body.vote_heads.map((v) => [v.id, v]));
        forecasts.push({ kind: 'BUDGET', data: { budget: src.budget, start: src.body.start, end: src.body.end, rows: res.rows.map((r) => ({ ...r, available: sent.get(r.id)!.available, label: src.subjects.get(r.id)!.label, path: src.subjects.get(r.id)!.path, facilityId: src.subjects.get(r.id)!.facilityId ?? null })) } as unknown as Prisma.InputJsonValue });
      });

      await this.part(parts, 'cashFlow', async (p) => {
        const minimum = await rule('MINIMUM_CASH_BALANCE');
        const src = await this.sources.cashFlow(companyId, asOf, materiality, minimum, currency);
        this.requireTie(p, src);
        const body = JSON.stringify(src.body);
        hashes.push(sha256(body));
        const res = await this.engine.cashFlow(body);
        engineVersion = res.engine_version;
        p.notes.push(...res.notes);
        const problem = cashForecastProblem(res.forecast.weeks, src.body.opening, src.body.known);
        if (problem) throw new DomainError('ENGINE_RESULT_REFUSED', `The cash forecast ${problem}`);
        const lowest = Decimal.min(...res.forecast.weeks.map((w) => d(w.closing_cautious ?? w.closing_expected)));
        src.limits.set('CASH', Decimal.max(0, d(minimum).minus(lowest)).toFixed(4));
        this.takeSubjects(p, 'cashFlow', res.findings, src.records, src.subjects, src.limits, accepted);
        forecasts.push({ kind: 'CASH_FLOW', data: { ...res.forecast, opening: src.body.opening, minimum_cash: minimum } as unknown as Prisma.InputJsonValue });
      });

      if (accepted.length > MAX_FINDINGS) {
        parts.anomalies.notes.push(`${accepted.length} findings were detected; the ${MAX_FINDINGS} with the largest exposure are kept. Raise the smallest finding worth raising in the rules.`);
        accepted.sort((a, b) => d(b.finding.exposure).comparedTo(a.finding.exposure)).splice(MAX_FINDINGS);
      }
      const texts = await this.reword(companyId, currency, accepted);
      await this.store(run, asOf, currency, parts, accepted, texts, forecasts, sha256(hashes.join('|')), engineVersion);
    } catch (err) {
      this.log.error(err);
      await this.prisma.fiRun.update({ where: { id: runId }, data: { status: 'FAILED', parts: parts as unknown as Prisma.InputJsonValue, error: message(err), finishedAt: new Date() } });
    }
  }

  /** One part failing (or not tying to the ledger) never stops or spoils the others. */
  private async part(parts: Record<PartName, Part>, name: PartName, fn: (p: Part) => Promise<void>) {
    const p: Part = (parts[name] = { status: 'OK', controls: [], counts: {}, notes: [], refused: [] });
    try {
      await fn(p);
    } catch (err) {
      if (!(err instanceof DomainError)) this.log.error(err);
      p.status = 'FAILED';
      p.reason = message(err);
    }
  }

  private requireTie(p: Part, src: { controls: Control[]; counts: Record<string, number>; notes: string[] }) {
    p.controls = src.controls;
    p.counts = src.counts;
    p.notes = [...src.notes];
    const off = src.controls.find((c) => !c.ties);
    if (off) throw new DomainError('DOES_NOT_RECONCILE', `${off.name}: the ledger says ${off.ledger}, the records read add up to ${off.used}. Nothing was analysed.`);
  }

  private takeSubjects(p: Part, part: PartName, findings: EngineFinding[], records: Map<string, SourceRecord>, subjects: Map<string, Subject>, limits: Map<string, string>, accepted: Accepted[]) {
    const amounts = new Map([...records].map(([id, r]) => [id, r.amount]));
    for (const finding of findings) {
      const problem = findingProblem(finding, amounts, limits);
      if (problem) p.refused.push({ rule: finding.rule, problem });
      else accepted.push({ part, finding, records, subject: finding.subject ? subjects.get(finding.subject) : undefined });
    }
  }

  // ───────────── wording ─────────────

  /** New findings of medium risk and above may be reworded. The engine gets tokens, never a name or a reference. */
  private async reword(companyId: string, currency: string, accepted: Accepted[]) {
    const out = new Map<string, { text: string; model: string | null }>();
    const prints = accepted.map((a) => fingerprint(a.finding));
    const known = new Set((await this.prisma.fiFinding.findMany({ where: { companyId, fingerprint: { in: prints } }, select: { fingerprint: true } })).map((f) => f.fingerprint));
    const fresh = accepted.filter((a) => a.finding.risk !== 'LOW' && !known.has(fingerprint(a.finding))).sort((a, b) => Number(needsReview(b.finding.risk)) - Number(needsReview(a.finding.risk)) || d(b.finding.exposure).comparedTo(a.finding.exposure)).slice(0, MAX_REWORDED);
    for (const { finding: f } of fresh) {
      try {
        const res = await this.engine.explain(JSON.stringify({ rule: f.rule, title: f.title, risk: f.risk, currency, exposure: f.exposure, evidence: f.evidence, explanation: f.explanation, recommendation: f.recommendation }));
        if (res.source === 'LLM') out.set(fingerprint(f), { text: res.explanation, model: res.model });
        else if (!res.reason) break; // no language model is set up: the standard text stays
      } catch (err) {
        this.log.warn(`Rewording stopped: ${message(err)}`);
        break;
      }
    }
    return out;
  }

  // ───────────── storing ─────────────

  private async store(
    run: FiRun, asOf: string, currency: string, parts: Record<PartName, Part>, accepted: Accepted[], texts: Map<string, { text: string; model: string | null }>,
    forecasts: { kind: 'CASH_FLOW' | 'BUDGET'; data: Prisma.InputJsonValue }[], inputHash: string, engineVersion: string | null,
  ) {
    const { companyId } = run;
    await this.prisma.tx(async (tx) => {
      const names = await this.names(tx, companyId, accepted);
      const officers = await this.officers(tx, companyId);
      const existing = new Map((await tx.fiFinding.findMany({ where: { companyId, fingerprint: { in: accepted.map((a) => fingerprint(a.finding)) } } })).map((f) => [f.fingerprint, f]));
      const lasting = new Map((await tx.fiFinding.findMany({ where: { companyId, rule: { in: [...ROLLING] }, status: { not: 'CLOSED' } }, orderBy: { periodCode: 'asc' } })).map((f) => [sameCondition(f.rule, f.voteHeadId, f.payerId), f]));
      // An analysis of an earlier date knows less than the ones after it: it may add findings, never change them.
      const lookBack = (await tx.fiRun.count({ where: { companyId, asOf: { gt: run.asOf }, status: { in: ['SUCCEEDED', 'PARTIAL'] } } })) > 0;
      const seen = new Set<string>();
      let raised = 0;
      let refreshed = 0;
      for (const a of accepted) {
        const f = a.finding;
        const print = fingerprint(f);
        const before = existing.get(print) ?? (ROLLING.has(f.rule) ? lasting.get(sameCondition(f.rule, a.subject?.voteHeadId, f.domain === 'AR' ? f.party : null)) : undefined);
        if (before?.status === 'CLOSED') continue; // a person has already settled it
        const wording = texts.get(print);
        const tokens = names.tokens(a);
        const live = {
          exposure: f.exposure, risk: f.risk, confidence: f.confidence, evidence: f.evidence as EngineEvidence[] as unknown as Prisma.InputJsonValue, title: f.title,
          explanation: fillTokens(wording?.text ?? f.explanation, tokens), recommendation: fillTokens(f.recommendation, tokens), lastRunId: run.id, stillDetected: true,
        };
        const refs = f.refs.map((r) => ({ role: r.role as string, ...a.records.get(r.id)! }));
        if (before) {
          seen.add(before.id);
          refreshed++;
          if (!lookBack) await this.refresh(tx, run, before, f, live, refs);
          continue;
        }
        if (!refs.length && f.rule === 'EXPENDITURE_TREND') refs.push(...(await this.largestEntries(tx, companyId, a.subject!)));
        const involved = [...new Set(refs.filter((r) => r.role === 'SUSPECT').flatMap((r) => r.involved))];
        const facilityId = f.facility ?? a.subject?.facilityId ?? null;
        const officer = officers.get(f.domain);
        const assignee = officer && !involved.includes(officer.id) && canSee(officer, companyId, { domain: f.domain, facilityId }, Permission.INTELLIGENCE_INVESTIGATE) ? officer.id : null;
        const created = await tx.fiFinding.create({
          data: {
            companyId, findingNo: await nextDocNo(tx, companyId, 'FI_FINDING', 'FI'), fingerprint: print, rule: f.rule, category: f.category, domain: f.domain, periodCode: f.period, currency, ...live,
            facilityId, departmentId: f.department ?? a.subject?.departmentId ?? null, voteHeadId: a.subject?.voteHeadId ?? null, accountId: f.account ?? a.subject?.accountId ?? null,
            supplierId: f.domain === 'AP' ? f.party : null, payerId: f.domain === 'AR' ? f.party : null, sourcePath: f.refs.length ? null : a.subject?.path ?? null,
            explanationSource: wording ? 'LLM' : 'TEMPLATE', explanationModel: wording?.model ?? null, proposal: ((await this.proposal(tx, a)) as unknown as Prisma.InputJsonValue) ?? Prisma.DbNull,
            involvedUserIds: involved, status: assignee ? 'ASSIGNED' : 'OPEN', assignedTo: assignee, assignedAt: assignee ? new Date() : null, firstRunId: run.id,
            transactions: { create: refs.map((r, i) => ({ position: i + 1, role: r.role, entityType: r.entityType, entityId: r.entityId, reference: r.reference, txnDate: new Date(r.date), amount: r.amount })) },
            events: { create: [{ action: 'RAISED', actorId: SYSTEM_ACTOR_ID, data: { runNo: run.runNo, assignedTo: assignee } }] },
          },
        });
        raised++;
        seen.add(created.id);
        // Identifiers and figures only: subscribers look names up through the API, with their own permissions.
        await this.outbox.add(tx, {
          aggregateType: 'fi_finding', aggregateId: created.id, eventType: 'fintrack.intelligence.finding.raised', correlationId: run.id,
          payload: { finding_id: created.id, finding_no: created.findingNo, company_id: companyId, rule: f.rule, category: f.category, domain: f.domain, period: f.period, risk: f.risk, confidence: f.confidence, exposure: f.exposure, currency },
        });
      }

      // Findings a finished part no longer sees stay open for a person to settle, marked as such.
      const finished = lookBack ? [] : PARTS.filter((n) => parts[n].status === 'OK');
      const open = await tx.fiFinding.findMany({ where: { companyId, status: { not: 'CLOSED' }, stillDetected: true, periodCode: { gt: addDays(asOf, -90).slice(0, 7) } }, select: { id: true, domain: true, rule: true } });
      for (const f of open) {
        if (seen.has(f.id) || !finished.includes(partOf(f))) continue;
        await tx.fiFinding.update({ where: { id: f.id }, data: { stillDetected: false } });
        await tx.fiFindingEvent.create({ data: { findingId: f.id, action: 'NO_LONGER_DETECTED', actorId: SYSTEM_ACTOR_ID, data: { runNo: run.runNo } } });
      }

      for (const f of forecasts) await tx.fiForecast.create({ data: { companyId, runId: run.id, kind: f.kind, asOf: run.asOf, currency, data: f.data } });
      const failed = PARTS.filter((n) => parts[n].status === 'FAILED');
      const status = failed.length === 0 ? 'SUCCEEDED' : failed.length === PARTS.length ? 'FAILED' : 'PARTIAL';
      await tx.fiRun.update({ where: { id: run.id }, data: { status, parts: parts as unknown as Prisma.InputJsonValue, inputHash, engineVersion, raised, refreshed, error: failed.length ? failed.map((n) => parts[n].reason).join(' ') : null, finishedAt: new Date() } });
      await this.audit.record(tx, { actorId: run.requestedBy, action: 'INTELLIGENCE_RUN_FINISHED', entityType: 'fi_run', entityId: run.id, companyId, data: { runNo: run.runNo, status, raised, refreshed, inputHash, engineVersion } });
      await this.outbox.add(tx, { aggregateType: 'fi_run', aggregateId: run.id, eventType: 'fintrack.intelligence.run.completed', correlationId: run.id, payload: { run_id: run.id, run_no: run.runNo, company_id: companyId, as_of: asOf, status, engine_version: engineVersion, raised, refreshed } });
    }, { timeout: 100_000 });
  }

  /** Brings an open finding up to date. Records it did not have yet are added; none is ever taken away. */
  private async refresh(tx: Tx, run: FiRun, before: FiFinding, f: EngineFinding, live: Prisma.FiFindingUncheckedUpdateInput, refs: (SourceRecord & { role: string })[]) {
    const was = s4(d(before.exposure.toString()));
    const changed = was !== f.exposure || before.risk !== f.risk;
    // The wording of an unchanged finding is kept; a conclusion being reviewed is not moved under the reviewer.
    if (before.status === 'AWAITING_REVIEW' || !changed) {
      await tx.fiFinding.update({ where: { id: before.id }, data: { lastRunId: run.id, stillDetected: true, ...(before.status === 'AWAITING_REVIEW' ? {} : { periodCode: f.period }) } });
      return;
    }
    const known = await tx.fiFindingTransaction.findMany({ where: { findingId: before.id }, select: { entityId: true, position: true } });
    const added = refs.filter((r) => !known.some((k) => k.entityId === r.entityId));
    const last = Math.max(0, ...known.map((k) => k.position));
    await tx.fiFindingTransaction.createMany({ data: added.map((r, i) => ({ findingId: before.id, position: last + i + 1, role: r.role, entityType: r.entityType, entityId: r.entityId, reference: r.reference, txnDate: new Date(r.date), amount: r.amount })) });
    const involved = [...new Set([...before.involvedUserIds, ...added.filter((r) => r.role === 'SUSPECT').flatMap((r) => r.involved)])];
    // The officer may turn out to have worked on a record just added: the finding then needs somebody else.
    const free = before.assignedTo && involved.includes(before.assignedTo) ? { assignedTo: null, assignedAt: null, status: 'OPEN' as const } : {};
    await tx.fiFinding.update({ where: { id: before.id }, data: { ...live, ...free, periodCode: f.period, involvedUserIds: involved, explanationSource: 'TEMPLATE', explanationModel: null } });
    await tx.fiFindingEvent.create({ data: { findingId: before.id, action: 'REFRESHED', actorId: SYSTEM_ACTOR_ID, note: `Exposure went from ${was} to ${f.exposure}, risk from ${before.risk.toLowerCase()} to ${f.risk.toLowerCase()}.${before.assignedTo && free.status ? ' The officer worked on a record that was added, so somebody else is needed.' : ''}`, data: { runNo: run.runNo, exposureBefore: was, exposure: f.exposure, riskBefore: before.risk, risk: f.risk } } });
  }

  /** The names behind the engine's opaque identifiers. */
  private async names(tx: Tx, companyId: string, accepted: Accepted[]) {
    const ids = (pick: (a: Accepted) => (string | null | undefined)[]) => [...new Set(accepted.flatMap(pick).filter((x): x is string => !!x))];
    const [accounts, suppliers, payers, facilities, departments] = await Promise.all([
      tx.account.findMany({ where: { companyId }, select: { id: true, code: true, name: true } }),
      tx.supplier.findMany({ where: { companyId, id: { in: ids((a) => [a.finding.domain === 'AP' ? a.finding.party : null]) } }, select: { id: true, name: true } }),
      tx.payer.findMany({ where: { companyId, id: { in: ids((a) => [a.finding.domain === 'AR' ? a.finding.party : null]) } }, select: { id: true, name: true } }),
      tx.facility.findMany({ where: { companyId }, select: { id: true, name: true } }),
      tx.department.findMany({ where: { facility: { companyId } }, select: { id: true, name: true } }),
    ]);
    const account = new Map(accounts.map((x) => [x.id, `${x.code} ${x.name}`]));
    const party = new Map([...suppliers, ...payers].map((x) => [x.id, x.name]));
    const place = new Map([...facilities, ...departments].map((x) => [x.id, x.name]));
    return {
      tokens: (a: Accepted): Record<string, string> => {
        const f = a.finding;
        const facility = f.facility ? place.get(f.facility) : undefined;
        const department = f.department ? place.get(f.department) : undefined;
        return {
          ...Object.fromEntries(f.refs.map((r, i) => [`T${i + 1}`, a.records.get(r.id)!.reference])),
          PARTY: (f.party && party.get(f.party)) || 'the party',
          ACCOUNT: (f.account && account.get(f.account)) || 'the account',
          PLACE: a.subject?.label || [department, facility].filter(Boolean).join(', ') || 'the hospital',
        };
      },
    };
  }

  private async officers(tx: Tx, companyId: string) {
    const rows = await tx.fiDomainOfficer.findMany({ where: { companyId } });
    const users = new Map((await tx.user.findMany({ where: { id: { in: rows.map((r) => r.userId) }, active: true }, include: { roles: true } })).map((u) => [u.id, u]));
    return new Map(rows.filter((r) => users.has(r.userId)).map((r) => [r.domain, users.get(r.userId)!]));
  }

  /** The month's largest entries behind a spending trend, so it can be traced to its journals. */
  private async largestEntries(tx: Tx, companyId: string, s: Subject) {
    const rows = await tx.$queryRaw<{ id: string; no: string; date: Date; amount: string; people: string[] }[]>`
      SELECT j.id, j.journal_no AS no, j.journal_date AS date, SUM(jl.base_debit - jl.base_credit)::text AS amount, ARRAY[j.created_by, j.approved_by] AS people
        FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
       WHERE j.company_id = ${companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND jl.account_id = ${s.accountId}::uuid AND jl.facility_id IS NOT DISTINCT FROM ${s.facilityId}::uuid
         AND jl.department_id IS NOT DISTINCT FROM ${s.departmentId}::uuid AND j.journal_date BETWEEN ${`${s.period}-01`}::date AND ${monthEnd(`${s.period}-01`)}::date
       GROUP BY j.id ORDER BY ABS(SUM(jl.base_debit - jl.base_credit)) DESC, j.id LIMIT 15`;
    return rows.map((r) => ({ role: 'RELATED', entityType: 'journal', entityId: r.id, reference: r.no ?? 'Journal', date: iso(r.date), amount: r.amount, involved: [] as string[] }));
  }

  /** A correcting journal an accountant could draft. Only for general accounts: sub-ledgers are corrected at their source. */
  private async proposal(tx: Tx, a: Accepted): Promise<{ description: string; lines: ProposalLine[] } | null> {
    const f = a.finding;
    const suspect = f.refs[0] && a.records.get(f.refs[0].id);
    if (!suspect) return null;
    if (f.rule === 'DUPLICATE_JOURNAL') {
      const lines = await tx.journalLine.findMany({ where: { journalId: suspect.entityId }, include: { account: { select: { controlType: true, active: true, isPostable: true } } }, orderBy: { lineNo: 'asc' } });
      if (lines.some((l) => l.account.controlType !== 'NONE' || !l.account.active || !l.account.isPostable || !d(l.fxRate.toString()).eq(1))) return null;
      return {
        description: `Correct ${suspect.reference}, posted twice`,
        lines: lines.map((l) => ({ accountId: l.accountId, currency: l.currency, debit: l.credit.toFixed(4), credit: l.debit.toFixed(4), facilityId: l.facilityId, departmentId: l.departmentId, description: `Correction of ${suspect.reference}` })),
      };
    }
    if (f.rule === 'SUPPLIER_NEW_ACCOUNT' && a.usualAccount && f.account) {
      const invoice = await tx.apInvoice.findUnique({ where: { id: suspect.entityId }, select: { journalId: true, facilityId: true } });
      const accounts = await tx.account.findMany({ where: { id: { in: [a.usualAccount, f.account] } }, include: { company: { select: { baseCurrency: true } } } });
      if (!invoice?.journalId || accounts.length !== 2 || accounts.some((x) => x.controlType !== 'NONE' || !x.active || !x.isPostable)) return null;
      const [charged] = await tx.$queryRaw<{ amount: string }[]>`SELECT COALESCE(SUM(base_debit - base_credit), 0)::text AS amount FROM journal_lines WHERE journal_id = ${invoice.journalId}::uuid AND account_id = ${f.account}::uuid`;
      if (d(charged.amount).lte(0)) return null;
      const line = { currency: accounts[0].company.baseCurrency, facilityId: invoice.facilityId, departmentId: f.department, description: `Reclassify ${suspect.reference}` };
      return { description: `Reclassify ${suspect.reference} to the supplier's usual account`, lines: [{ ...line, accountId: a.usualAccount, debit: s4(d(charged.amount)), credit: '0' }, { ...line, accountId: f.account, debit: '0', credit: s4(d(charged.amount)) }] };
    }
    return null;
  }

  // ───────────── reading ─────────────

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.INTELLIGENCE_READ, companyId);
    const rows = await this.prisma.fiRun.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' }, take: 60 });
    const names = new Map((await this.prisma.user.findMany({ where: { id: { in: rows.map((r) => r.requestedBy) } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    // Control totals are company-wide balances: only people who may read those balances see the amounts.
    const readable: Record<PartName, boolean> = {
      anomalies: reach(user, Permission.LEDGER_READ, companyId) === null, budget: reach(user, Permission.BUDGET_READ, companyId) === null, cashFlow: reach(user, Permission.CASH_READ, companyId) === null,
    };
    const shown = (parts: Prisma.JsonValue) =>
      Object.fromEntries(Object.entries(parts as unknown as Record<PartName, Part>).map(([name, p]) => [name, readable[name as PartName] ? p : { ...p, reason: p.reason && 'This part did not finish', controls: p.controls.map((c) => ({ ...c, ledger: null, used: null })) }]));
    return { configured: this.engine.configured, runs: rows.map(({ asOf, parts, ...r }) => ({ ...r, parts: shown(parts), asOf: iso(asOf), requestedByName: r.trigger === 'SCHEDULED' ? 'Daily analysis' : names.get(r.requestedBy) ?? null })) };
  }
}

const fingerprint = (f: EngineFinding) => sha256(`${f.rule}|${f.key}`);
const message = (err: unknown) => (err instanceof DomainError ? err.message : 'An unexpected error stopped this part; see the server log');

/** The account a supplier's earlier invoices were charged to most often. */
function usualAccount(invoices: { id: string; kind: string; party?: string; account?: string; date: string }[], f: EngineFinding): string | undefined {
  const own = invoices.find((i) => i.id === f.refs[0]?.id);
  const tally = new Map<string, number>();
  for (const i of invoices) if (i.kind === 'AP_INVOICE' && i.party === f.party && i.account && i.account !== f.account && own && i.date <= own.date) tally.set(i.account, (tally.get(i.account) ?? 0) + 1);
  return [...tally].sort((a, b) => b[1] - a[1])[0]?.[0];
}
