import { Injectable, Logger } from '@nestjs/common';
import { DataRequest, Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import {
  addIsoDays, DATA_INVENTORY, DATA_REQUEST_DUE_DAYS, DataRequestKind, mapPii, Permission, PII_REDACTED_KEYS, PII_SEALED_KEYS, REDACTED,
  RETENTION_CLASSES, RetentionClassCode, retentionClass, SEALED_PREFIX, SubjectType,
} from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { DomainError, Forbidden, NotFound } from '../common/errors';
import { encryptPii, mask } from '../common/pii';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { logAccess } from './access-log';

const RETENTION_LOCK_KEY = 7243009;
const BATCH = 500;
const DAY = 86_400_000;
const GLOBAL = '00000000-0000-0000-0000-000000000000';
const today = () => new Date().toISOString().slice(0, 10);

export interface ClassResult {
  recordClass: RetentionClassCode;
  action: string;
  retainDays: number;
  cutoff: string;
  eligible: number;
  affected: number;
  heldCompanies: string[];
  skipped?: string;
}

/** Plain JSON for exports: decimals and dates as strings, ciphertext never included. */
function plain(v: unknown): unknown {
  if (v === null || v === undefined) return v ?? null;
  if (v instanceof Date) return v.toISOString().slice(0, v.getUTCHours() || v.getUTCMinutes() ? 19 : 10);
  if (Prisma.Decimal.isDecimal(v)) return (v as Prisma.Decimal).toString();
  if (Buffer.isBuffer(v)) return `[${v.length} bytes]`;
  if (Array.isArray(v)) return v.map(plain);
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v as object).filter(([k]) => !/cipher/i.test(k)).map(([k, x]) => [k, plain(x)]));
  return v;
}

/**
 * Data protection under the Kenya Data Protection Act, 2019: retention (redact, purge, review) with legal holds,
 * the personal-data access log, and data subject requests.
 */
@Injectable()
export class PrivacyService {
  private readonly logger = new Logger(PrivacyService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  inventory() {
    return { inventory: DATA_INVENTORY, retentionClasses: RETENTION_CLASSES, requestDueDays: DATA_REQUEST_DUE_DAYS };
  }

  // ───────────── retention policies ─────────────

  async policies() {
    const rows = new Map((await this.prisma.dpRetentionPolicy.findMany()).map((r) => [r.recordClass, r]));
    const users = await this.names([...rows.values()].map((r) => r.updatedBy));
    return RETENTION_CLASSES.map((c) => {
      const r = rows.get(c.code);
      return { ...c, retainDays: r?.retainDays ?? c.defaultDays, active: r?.active ?? true, isDefault: !r, note: r?.note ?? null, updatedAt: r?.updatedAt ?? null, updatedBy: r ? users.get(r.updatedBy) ?? null : null };
    });
  }

  async updatePolicy(user: AuthUser, code: string, input: { retainDays: number; active?: boolean; note: string }) {
    this.assertGlobal(user, Permission.PRIVACY_MANAGE);
    const c = retentionClass(code);
    if (!c) throw NotFound('Retention class', code);
    if (input.retainDays < c.minDays) throw new DomainError('RETENTION_TOO_SHORT', `${c.title} must be kept at least ${c.minDays} days`, 422);
    if (c.action === 'REVIEW' && input.active === false) throw new DomainError('RETENTION_REQUIRED', `${c.title} cannot be switched off`, 422);
    return this.prisma.tx(async (tx) => {
      const before = await tx.dpRetentionPolicy.findUnique({ where: { recordClass: c.code } });
      const row = await tx.dpRetentionPolicy.upsert({
        where: { recordClass: c.code },
        create: { recordClass: c.code, retainDays: input.retainDays, active: input.active ?? true, note: input.note, updatedBy: user.id },
        update: { retainDays: input.retainDays, active: input.active ?? true, note: input.note, updatedBy: user.id, updatedAt: new Date() },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'DP_RETENTION_POLICY_CHANGED', entityType: 'dp_retention_policy', entityId: c.code, data: { from: before ? { retainDays: before.retainDays, active: before.active } : { retainDays: c.defaultDays, active: true, default: true }, to: { retainDays: row.retainDays, active: row.active }, note: input.note } });
      return row;
    });
  }

  // ───────────── legal holds ─────────────

  /** Group-wide officers see every hold; a company officer sees holds on their companies and group-wide ones. */
  async holds(user: AuthUser) {
    const global = this.isGlobal(user, Permission.PRIVACY_READ);
    const companyIds = global ? [] : [...new Set(user.roles.filter((g) => g.companyId).map((g) => g.companyId!))].filter((c) => hasScopedPermission(user, Permission.PRIVACY_READ, c));
    if (!global && !companyIds.length) throw Forbidden(`${Permission.PRIVACY_READ} is required`);
    const rows = await this.prisma.dpLegalHold.findMany({
      where: global ? {} : { OR: [{ companyId: null }, { companyId: { in: companyIds } }] },
      orderBy: [{ releasedAt: { sort: 'desc', nulls: 'first' } }, { placedAt: 'desc' }],
    });
    const users = await this.names(rows.flatMap((r) => [r.placedBy, r.releasedBy ?? '']));
    const companies = new Map((await this.prisma.company.findMany({ select: { id: true, code: true, name: true } })).map((c) => [c.id, c]));
    return rows.map((r) => ({ ...r, active: !r.releasedAt, company: r.companyId ? companies.get(r.companyId) ?? null : null, placedByName: users.get(r.placedBy) ?? null, releasedByName: r.releasedBy ? users.get(r.releasedBy) ?? null : null }));
  }

  async placeHold(user: AuthUser, input: { companyId?: string; recordClass?: string; reason: string }) {
    if (input.companyId) assertScope(user, Permission.PRIVACY_MANAGE, input.companyId);
    else this.assertGlobal(user, Permission.PRIVACY_MANAGE);
    if (input.recordClass && !retentionClass(input.recordClass)) throw NotFound('Retention class', input.recordClass);
    return this.prisma.tx(async (tx) => {
      const h = await tx.dpLegalHold.create({ data: { companyId: input.companyId ?? null, recordClass: input.recordClass ?? null, reason: input.reason, placedBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'DP_LEGAL_HOLD_PLACED', entityType: 'dp_legal_hold', entityId: h.id, companyId: h.companyId, data: { recordClass: h.recordClass ?? 'ALL', reason: h.reason } });
      return h;
    });
  }

  /** Releasing a hold needs a second person, so one officer cannot quietly lift a hold and purge. */
  async releaseHold(user: AuthUser, id: string, note: string) {
    return this.prisma.tx(async (tx) => {
      const [h] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM dp_legal_holds WHERE id = ${id}::uuid FOR UPDATE`;
      if (!h) throw NotFound('Legal hold', id);
      const hold = await tx.dpLegalHold.findUniqueOrThrow({ where: { id } });
      if (hold.companyId) assertScope(user, Permission.PRIVACY_MANAGE, hold.companyId);
      else this.assertGlobal(user, Permission.PRIVACY_MANAGE);
      if (hold.releasedAt) throw new DomainError('ALREADY_RELEASED', 'This hold was already released', 409);
      if (hold.placedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who placed a hold cannot release it', 403);
      const out = await tx.dpLegalHold.update({ where: { id }, data: { releasedBy: user.id, releasedAt: new Date(), releaseNote: note } });
      await this.audit.record(tx, { actorId: user.id, action: 'DP_LEGAL_HOLD_RELEASED', entityType: 'dp_legal_hold', entityId: id, companyId: hold.companyId, data: { note } });
      return out;
    });
  }

  // ───────────── retention sweep ─────────────

  async runs(user: AuthUser) {
    this.assertGlobal(user, Permission.PRIVACY_READ);
    const rows = await this.prisma.dpRetentionRun.findMany({ orderBy: { startedAt: 'desc' }, take: 30 });
    const users = await this.names(rows.map((r) => r.triggeredBy));
    return rows.map((r) => ({ ...r, triggeredByName: r.triggeredBy === SYSTEM_ACTOR_ID ? 'Scheduled' : users.get(r.triggeredBy) ?? null }));
  }

  async preview(user: AuthUser) {
    this.assertGlobal(user, Permission.PRIVACY_READ);
    return this.sweep(user.id, true);
  }

  async run(user: AuthUser) {
    this.assertGlobal(user, Permission.PRIVACY_MANAGE);
    return this.sweep(user.id, false);
  }

  /** Daily worker entry point. */
  runScheduled() {
    return this.sweep(SYSTEM_ACTOR_ID, false);
  }

  private async sweep(actorId: string, dryRun: boolean) {
    const run = await this.prisma.dpRetentionRun.create({ data: { dryRun, triggeredBy: actorId } });
    try {
      const policies = new Map((await this.prisma.dpRetentionPolicy.findMany()).map((p) => [p.recordClass, p]));
      const holds = await this.prisma.dpLegalHold.findMany({ where: { releasedAt: null } });
      const companies = await this.prisma.company.findMany({ select: { id: true, code: true } });
      const results: ClassResult[] = [];
      const sealed = dryRun ? 0 : await this.sealLegacyInbox();
      for (const c of RETENTION_CLASSES) {
        const p = policies.get(c.code);
        const days = p?.retainDays ?? c.defaultDays;
        const cutoff = new Date(Date.now() - days * DAY);
        const base = { recordClass: c.code, action: c.action, retainDays: days, cutoff: cutoff.toISOString().slice(0, 10), eligible: 0, affected: 0, heldCompanies: [] as string[] };
        const applicable = holds.filter((h) => !h.recordClass || h.recordClass === c.code);
        if (p && !p.active) { results.push({ ...base, skipped: 'policy switched off' }); continue; }
        if (applicable.some((h) => !h.companyId)) { results.push({ ...base, skipped: 'legal hold' }); continue; }
        const held = [...new Set(applicable.map((h) => h.companyId!))];
        base.heldCompanies = companies.filter((x) => held.includes(x.id)).map((x) => x.code);
        results.push(await this.applyClass(c.code, cutoff, held, companies, dryRun, base));
      }
      const out = await this.prisma.dpRetentionRun.update({ where: { id: run.id }, data: { finishedAt: new Date(), results: { classes: results, legacyPayeeValuesSealed: sealed } as unknown as Prisma.InputJsonValue } });
      if (!dryRun) await this.prisma.tx((tx) => this.audit.record(tx, { actorId, action: 'DP_RETENTION_RUN', entityType: 'dp_retention_run', entityId: run.id, data: { classes: results.map((r) => ({ c: r.recordClass, affected: r.affected, skipped: r.skipped ?? null })), sealed } }));
      return out;
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
      await this.prisma.dpRetentionRun.update({ where: { id: run.id }, data: { finishedAt: new Date(), error: message } });
      this.logger.error(`retention run ${run.id} failed: ${message}`);
      throw err;
    }
  }

  private async applyClass(code: RetentionClassCode, cutoff: Date, held: string[], companies: { id: string; code: string }[], dryRun: boolean, base: ClassResult): Promise<ClassResult> {
    const heldCodes = companies.filter((x) => held.includes(x.id)).map((x) => x.code);
    return this.prisma.tx(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RETENTION_LOCK_KEY})`;
        if (code === 'INBOX_PERSONAL_FIELDS') {
          // Only finished events: anything that may still be retried keeps its payload.
          const where = Prisma.sql`status IN ('PROCESSED','IGNORED_DUPLICATE') AND redacted_at IS NULL AND processed_at < ${cutoff}
            ${heldCodes.length ? Prisma.sql`AND COALESCE(payload->>'company_code','') NOT IN (${Prisma.join(heldCodes)})` : Prisma.empty}`;
          const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM inbox_events WHERE ${where}`;
          let affected = 0;
          if (!dryRun) {
            for (;;) {
              const rows = await tx.$queryRaw<{ id: string; payload: Prisma.JsonValue }[]>`SELECT id, payload FROM inbox_events WHERE ${where} ORDER BY processed_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`;
              if (!rows.length) break;
              for (const r of rows) {
                const payload = mapPii(r.payload, PII_REDACTED_KEYS, () => REDACTED) as Prisma.InputJsonValue;
                await tx.inboxEvent.update({ where: { id: r.id }, data: { payload, redactedAt: new Date() } });
              }
              affected += rows.length;
            }
          }
          return { ...base, eligible: Number(n), affected };
        }
        if (code === 'REPORT_FILES') {
          const where: Prisma.ReportRunWhereInput = { purgedAt: null, content: { not: null }, createdAt: { lt: cutoff }, companyId: held.length ? { notIn: held } : undefined };
          const eligible = await tx.reportRun.count({ where });
          const affected = dryRun ? 0 : (await tx.reportRun.updateMany({ where, data: { content: null, purgedAt: new Date() } })).count;
          return { ...base, eligible, affected };
        }
        if (code === 'ACCESS_LOG') {
          const where: Prisma.AccessLogWhereInput = { occurredAt: { lt: cutoff }, ...(held.length ? { OR: [{ companyId: null }, { companyId: { notIn: held } }] } : {}) };
          const eligible = await tx.accessLog.count({ where });
          const affected = dryRun ? 0 : (await tx.accessLog.deleteMany({ where })).count;
          return { ...base, eligible, affected };
        }
        // FINANCIAL_RECORDS: never deleted here; counted so the retention decision is made and minuted by people.
        const eligible = await tx.journal.count({ where: { status: { in: ['POSTED', 'REVERSED'] }, journalDate: { lt: cutoff } } });
        return { ...base, eligible, affected: 0 };
      },
      { timeout: 300_000 },
    );
  }

  /** Events received before payee numbers were sealed at intake still hold them in clear: seal them now. */
  private async sealLegacyInbox(): Promise<number> {
    const like = PII_SEALED_KEYS.map((k) => `%"${k}": "%`);
    const clear = new RegExp(`"(${PII_SEALED_KEYS.join('|')})":"(?!${SEALED_PREFIX}|\\[redacted\\])`);
    let sealed = 0;
    let after = GLOBAL;
    for (;;) {
      const rows = await this.prisma.$queryRaw<{ id: string; payload: Prisma.JsonValue }[]>`
        SELECT id, payload FROM inbox_events WHERE id > ${after}::uuid AND payload::text LIKE ANY (${like}) ORDER BY id LIMIT ${BATCH}`;
      for (const r of rows) {
        if (!clear.test(JSON.stringify(r.payload))) continue;
        const payload = mapPii(r.payload, PII_SEALED_KEYS, (v) => (v.startsWith(SEALED_PREFIX) || v === REDACTED ? v : SEALED_PREFIX + encryptPii(v))) as Prisma.InputJsonValue;
        await this.prisma.inboxEvent.update({ where: { id: r.id }, data: { payload } });
        sealed++;
      }
      if (rows.length < BATCH) break;
      after = rows[rows.length - 1].id;
    }
    return sealed;
  }

  // ───────────── access log ─────────────

  async accessLog(user: AuthUser, q: { companyId: string; subjectType?: string; subjectRef?: string; actorId?: string; action?: string; from?: string; to?: string; take: number; skip: number }) {
    assertScope(user, Permission.PRIVACY_READ, q.companyId);
    const where: Prisma.AccessLogWhereInput = {
      companyId: q.companyId,
      subjectType: q.subjectType || undefined,
      subjectRef: q.subjectRef || undefined,
      actorId: q.actorId || undefined,
      action: q.action || undefined,
      occurredAt: { gte: q.from ? new Date(`${q.from}T00:00:00Z`) : undefined, lt: q.to ? new Date(new Date(`${q.to}T00:00:00Z`).getTime() + DAY) : undefined },
    };
    const [rows, total] = await Promise.all([
      this.prisma.accessLog.findMany({ where, orderBy: { seq: 'desc' }, take: q.take, skip: q.skip }),
      this.prisma.accessLog.count({ where }),
    ]);
    const users = await this.names(rows.map((r) => r.actorId));
    const since = new Date(Date.now() - 30 * DAY);
    const byActor = await this.prisma.accessLog.groupBy({ by: ['actorId', 'action'], where: { companyId: q.companyId, occurredAt: { gte: since } }, _count: { _all: true }, _sum: { recordCount: true } });
    const actorNames = await this.names(byActor.map((r) => r.actorId));
    return {
      entries: rows.map((r) => ({ ...r, seq: r.seq.toString(), actorName: users.get(r.actorId) ?? null })),
      total,
      last30Days: byActor.map((r) => ({ actorId: r.actorId, actorName: actorNames.get(r.actorId) ?? null, action: r.action, accesses: r._count._all, records: r._sum.recordCount ?? 0 })).sort((a, b) => b.records - a.records),
    };
  }

  // ───────────── data subject requests ─────────────

  async requests(user: AuthUser, companyId: string, status?: string) {
    assertScope(user, Permission.PRIVACY_READ, companyId);
    const rows = await this.prisma.dataRequest.findMany({ where: { companyId, status: status ? (status as DataRequest['status']) : undefined }, orderBy: [{ status: 'asc' }, { dueOn: 'asc' }] });
    const users = await this.names(rows.flatMap((r) => [r.createdBy, r.handledBy ?? '']));
    return rows.map((r) => this.requestView(r, users));
  }

  async getRequest(user: AuthUser, id: string) {
    const r = await this.prisma.dataRequest.findUnique({ where: { id } });
    if (!r) throw NotFound('Data request', id);
    assertScope(user, Permission.PRIVACY_READ, r.companyId);
    const users = await this.names([r.createdBy, r.handledBy ?? '']);
    const [found, history] = await Promise.all([this.collect(r.companyId, r.subjectType as SubjectType, r.subjectRef).then((s) => s.map((x) => ({ name: x.name, records: x.rows.length }))), this.prisma.auditLog.findMany({ where: { entityType: 'dp_request', entityId: id }, orderBy: { seq: 'asc' }, select: { action: true, actorId: true, occurredAt: true, data: true } })]);
    const hn = await this.names(history.map((h) => h.actorId ?? ''));
    return { ...this.requestView(r, users), found, history: history.map((h) => ({ ...h, actorName: h.actorId ? hn.get(h.actorId) ?? null : null })) };
  }

  async createRequest(user: AuthUser, input: { companyId: string; subjectType: SubjectType; subjectRef: string; kind: DataRequestKind; receivedOn?: string; channel?: string; details?: string }) {
    assertScope(user, Permission.PRIVACY_MANAGE, input.companyId);
    const receivedOn = input.receivedOn ?? today();
    if (receivedOn > today()) throw new DomainError('BAD_DATE', 'A request cannot be received in the future', 400);
    const dueOn = addIsoDays(receivedOn, DATA_REQUEST_DUE_DAYS[input.kind]);
    return this.prisma.tx(async (tx) => {
      const r = await tx.dataRequest.create({ data: { companyId: input.companyId, subjectType: input.subjectType, subjectRef: input.subjectRef.trim(), kind: input.kind, receivedOn: new Date(receivedOn), dueOn: new Date(dueOn), channel: input.channel ?? null, details: input.details ?? null, createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'DP_REQUEST_RECEIVED', entityType: 'dp_request', entityId: r.id, companyId: r.companyId, data: { kind: r.kind, subjectType: r.subjectType, dueOn } });
      return r;
    });
  }

  /** Everything FinTrack holds about the subject, as JSON or Excel. Logged in the access log and the audit trail. */
  async exportRequest(user: AuthUser, id: string, format: 'json' | 'xlsx') {
    const r = await this.prisma.dataRequest.findUnique({ where: { id } });
    if (!r) throw NotFound('Data request', id);
    assertScope(user, Permission.PRIVACY_MANAGE, r.companyId);
    if (r.status !== 'OPEN') throw new DomainError('REQUEST_CLOSED', `This request is ${r.status.toLowerCase()}`, 409);
    const sections = await this.collect(r.companyId, r.subjectType as SubjectType, r.subjectRef);
    const records = sections.reduce((a, s) => a + s.rows.length, 0);
    await this.prisma.tx(async (tx) => {
      await tx.dataRequest.update({ where: { id }, data: { exportedAt: new Date() } });
      await logAccess(tx, user, { companyId: r.companyId, action: 'EXPORT', subjectType: r.subjectType as SubjectType, subjectRef: r.subjectRef, resource: `privacy.request:${id}`, recordCount: records, purpose: `Data subject request (${r.kind.toLowerCase()})` });
      await this.audit.record(tx, { actorId: user.id, action: 'DP_REQUEST_EXPORTED', entityType: 'dp_request', entityId: id, companyId: r.companyId, data: { format, records, sections: sections.map((s) => s.name) } });
    });
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: r.companyId }, select: { name: true } });
    const doc = { controller: company.name, request: { id: r.id, kind: r.kind, receivedOn: plain(r.receivedOn) }, subject: { type: r.subjectType, reference: r.subjectRef }, generatedAt: new Date().toISOString(), sections };
    const base = `data-request-${r.subjectType.toLowerCase()}-${today()}`;
    if (format === 'json') return { content: Buffer.from(JSON.stringify(doc, null, 2)), contentType: 'application/json', fileName: `${base}.json` };
    const wb = new ExcelJS.Workbook();
    wb.creator = 'FinTrack';
    const info = wb.addWorksheet('About');
    info.addRows([['Controller', company.name], ['Subject', `${r.subjectType} ${r.subjectRef}`], ['Request', `${r.kind} received ${plain(r.receivedOn)}`], ['Generated', doc.generatedAt], [], ['Section', 'Records'], ...sections.map((s) => [s.name, s.rows.length])]);
    info.getColumn(1).width = 28;
    info.getColumn(2).width = 48;
    for (const s of sections) {
      const ws = wb.addWorksheet(s.name.slice(0, 31));
      const cols = [...new Set(s.rows.flatMap((x) => Object.keys(x)))];
      ws.addRow(cols).font = { bold: true };
      for (const row of s.rows) ws.addRow(cols.map((c) => { const v = row[c]; return v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : v; }));
      cols.forEach((_, i) => (ws.getColumn(i + 1).width = 18));
    }
    return { content: Buffer.from(await wb.xlsx.writeBuffer()), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', fileName: `${base}.xlsx` };
  }

  async closeRequest(user: AuthUser, id: string, input: { outcome: 'FULFILLED' | 'REJECTED'; note: string }) {
    return this.prisma.tx(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM dp_requests WHERE id = ${id}::uuid FOR UPDATE`;
      if (!row) throw NotFound('Data request', id);
      const r = await tx.dataRequest.findUniqueOrThrow({ where: { id } });
      assertScope(user, Permission.PRIVACY_MANAGE, r.companyId);
      if (r.status !== 'OPEN') throw new DomainError('REQUEST_CLOSED', `This request is already ${r.status.toLowerCase()}`, 409);
      if (r.kind === 'ACCESS' && input.outcome === 'FULFILLED' && !r.exportedAt) throw new DomainError('EXPORT_REQUIRED', 'Export the subject’s data before marking an access request fulfilled', 422);
      const out = await tx.dataRequest.update({ where: { id }, data: { status: input.outcome, handledBy: user.id, handledAt: new Date(), responseNote: input.note } });
      await this.audit.record(tx, { actorId: user.id, action: input.outcome === 'FULFILLED' ? 'DP_REQUEST_FULFILLED' : 'DP_REQUEST_REJECTED', entityType: 'dp_request', entityId: id, companyId: r.companyId, data: { note: input.note, late: today() > r.dueOn.toISOString().slice(0, 10) } });
      return out;
    });
  }

  /** What FinTrack holds for one pseudonymous reference (patient, employee) or doctor code. Ciphertext is never included. */
  private async collect(companyId: string, type: SubjectType, ref: string): Promise<{ name: string; rows: Record<string, unknown>[] }[]> {
    const rows = (x: unknown[]) => x.map((r) => plain(r) as Record<string, unknown>);
    if (type === 'PATIENT') {
      const [invoices, items, payments, promises, activities] = await Promise.all([
        this.prisma.arInvoice.findMany({ where: { companyId, patientRef: ref }, select: { invoiceNumber: true, invoiceDate: true, currency: true, total: true, status: true, debtorType: true, createdAt: true }, orderBy: { invoiceDate: 'asc' } }),
        this.prisma.arItem.findMany({ where: { companyId, patientRef: ref }, select: { party: true, amount: true, amountSettled: true, status: true, controlState: true, dueDate: true, invoice: { select: { invoiceNumber: true } } }, orderBy: { createdAt: 'asc' } }),
        this.prisma.remittance.findMany({ where: { companyId, patientRef: ref }, select: { reference: true, receivedDate: true, currency: true, amount: true, amountAllocated: true, amountRefunded: true, method: true, status: true }, orderBy: { receivedDate: 'asc' } }),
        this.prisma.promiseToPay.findMany({ where: { companyId, patientRef: ref }, select: { amount: true, currency: true, promisedDate: true, status: true, collected: true, note: true, createdAt: true } }),
        this.prisma.collectionActivity.findMany({ where: { companyId, patientRef: ref }, select: { type: true, note: true, nextActionDate: true, createdAt: true } }),
      ]);
      return [
        { name: 'Invoices', rows: rows(invoices) },
        { name: 'Balances', rows: rows(items.map(({ invoice, ...i }) => ({ invoiceNumber: invoice.invoiceNumber, ...i }))) },
        { name: 'Payments', rows: rows(payments) },
        { name: 'Promises to pay', rows: rows(promises) },
        { name: 'Collection contacts', rows: rows(activities) },
      ];
    }
    if (type === 'EMPLOYEE') {
      const [lines, payee] = await Promise.all([
        this.prisma.payrollLine.findMany({ where: { employeeRef: ref, batch: { companyId } }, select: { netPay: true, paidAmount: true, status: true, method: true, batch: { select: { batchRef: true, periodCode: true, batchType: true, status: true } } }, orderBy: { batch: { createdAt: 'asc' } } }),
        this.prisma.payrollPayee.findUnique({ where: { companyId_employeeRef: { companyId, employeeRef: ref } }, select: { method: true, accountLast4: true, bankCode: true, updatedAt: true } }),
      ]);
      return [
        { name: 'Net pay', rows: rows(lines.map(({ batch, ...l }) => ({ ...batch, ...l }))) },
        { name: 'Payment details', rows: rows(payee ? [{ method: payee.method, account: mask(payee.accountLast4), bankCode: payee.bankCode, updatedAt: payee.updatedAt }] : []) },
      ];
    }
    const doctor = await this.prisma.doctor.findFirst({ where: { companyId, code: ref }, select: { id: true, code: true, name: true, specialty: true, withholdingRate: true, advanceLimit: true, payeeMethod: true, payeeLast4: true, active: true, createdAt: true } });
    if (!doctor) return [{ name: 'Doctor', rows: [] }];
    const [contracts, advances, movements] = await Promise.all([
      this.prisma.doctorContract.findMany({ where: { doctorId: doctor.id }, select: { model: true, effectiveFrom: true, effectiveTo: true, sharePct: true, retentionPct: true, advancePct: true, status: true }, orderBy: { effectiveFrom: 'asc' } }),
      this.prisma.doctorAdvance.findMany({ where: { doctorId: doctor.id }, orderBy: { createdAt: 'asc' } }),
      this.prisma.doctorFundMovement.findMany({ where: { doctorId: doctor.id }, select: { kind: true, amount: true, createdAt: true }, orderBy: { createdAt: 'asc' } }),
    ]);
    const { id: _id, payeeLast4, ...d } = doctor;
    return [
      { name: 'Doctor', rows: rows([{ ...d, payeeAccount: payeeLast4 ? mask(payeeLast4) : null }]) },
      { name: 'Contracts', rows: rows(contracts) },
      { name: 'Advances', rows: rows(advances) },
      { name: 'Fund movements', rows: rows(movements) },
    ];
  }

  private requestView(r: DataRequest, users: Map<string, string>) {
    const due = r.dueOn.toISOString().slice(0, 10);
    return { ...r, createdByName: users.get(r.createdBy) ?? null, handledByName: r.handledBy ? users.get(r.handledBy) ?? null : null, overdue: r.status === 'OPEN' && today() > due, daysLeft: Math.round((new Date(`${due}T00:00:00Z`).getTime() - new Date(`${today()}T00:00:00Z`).getTime()) / DAY) };
  }

  private isGlobal(user: AuthUser, perm: Permission) {
    return user.roles.some((g) => !g.companyId && hasScopedPermission({ ...user, roles: [g] }, perm, GLOBAL));
  }

  private assertGlobal(user: AuthUser, perm: Permission) {
    // Retention and legal holds cover every company, so they need a grant that is not limited to one company.
    if (!this.isGlobal(user, perm)) throw Forbidden(`${perm} across all companies is required`);
  }

  private async names(ids: string[]) {
    const uniq = [...new Set(ids.filter((x) => x && x.length === 36))];
    if (!uniq.length) return new Map<string, string>();
    return new Map((await this.prisma.user.findMany({ where: { id: { in: uniq } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
  }
}
