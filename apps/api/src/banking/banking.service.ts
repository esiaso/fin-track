import { Injectable, Logger } from '@nestjs/common';
import { BankConnection, BankEnvironment, BankProvider, BankTransfer, Prisma } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
import { BANK_PROVIDER_KIND, BANK_PROVIDER_LABEL, BANK_PROVIDER_METHOD, callbackUrlProblems, d, Permission, readB2cResult, readC2bConfirmation, securityCredentialLooksEncrypted } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope, hasScopedPermission } from '../auth/scope';
import { DomainError, Forbidden, NotFound } from '../common/errors';
import { decryptPii, encryptPii, last4, mask } from '../common/pii';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { logAccess } from '../privacy/access-log';
import { PaymentsService } from '../ap/payments.service';
import { PayRunsService } from '../payroll/pay-runs.service';
import { StatementsService } from '../cash/statements.service';
import { todayEat } from '../feeds/billing-feed.service';
import { payout } from '../payroll/payroll-common';
import { BankAdapter, ConnectionContext, TransferInstruction } from './adapters/adapter';
import { EquityStubAdapter } from './adapters/equity-stub.adapter';
import { c2bShortCode, DarajaAdapter, DARAJA_SECRETS } from './adapters/daraja.adapter';

const iso = (x: Date) => x.toISOString().slice(0, 10);
const eatDate = (at: Date) => new Date(at.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);
const addDays = (date: string, n: number) => iso(new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Credentials each provider may hold. The Equity keys are for the real link; the stub does not need them. */
const SECRET_KEYS: Record<BankProvider, readonly string[]> = { MPESA_DARAJA: DARAJA_SECRETS, EQUITY_STUB: ['apiKey', 'apiSecret', 'merchantCode'] };
const SEND_CONCURRENCY = 5;

export interface ConnectionInput {
  companyId: string;
  bankAccountId: string;
  provider: BankProvider;
  environment?: BankEnvironment;
  shortCode?: string | null;
  initiatorName?: string | null;
  c2bShortCode?: string | null;
  secrets?: Record<string, string>;
}

export interface ConnectionUpdate {
  environment?: BankEnvironment;
  shortCode?: string | null;
  initiatorName?: string | null;
  c2bShortCode?: string | null;
  active?: boolean;
  /** Only the keys given change; an empty value removes that credential. */
  secrets?: Record<string, string>;
}

type Pending = { transfer: BankTransfer; instruction: TransferInstruction };

/** One go-live check. A failed BLOCKER stops the connection moving to production; a WARNING is shown only. */
export interface ReadinessCheck {
  key: string;
  label: string;
  ok: boolean;
  level: 'BLOCKER' | 'WARNING';
  detail?: string;
}


/**
 * Banking adapters (Increment 27). Sends released payment runs to the bank or M-PESA, follows each payment to its
 * result, and applies the result to the run through the same code as a manually recorded one, so postings are
 * unchanged: nothing is posted until the bank confirms a payment. Also pulls statements (Equity) and keeps the M-PESA
 * paybill payments Daraja confirms (C2B).
 */
@Injectable()
export class BankingService {
  private readonly log = new Logger('Banking');
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly payments: PaymentsService,
    private readonly payRuns: PayRunsService,
    private readonly statements: StatementsService,
    private readonly equity: EquityStubAdapter,
    private readonly daraja: DarajaAdapter,
  ) {}

  private adapter(p: BankProvider): BankAdapter {
    return p === 'MPESA_DARAJA' ? this.daraja : this.equity;
  }

  private secretsOf(c: BankConnection): Record<string, string> {
    return c.secretsCipher ? (JSON.parse(decryptPii(c.secretsCipher)) as Record<string, string>) : {};
  }

  private context(c: BankConnection): ConnectionContext {
    const secrets = this.secretsOf(c);
    const base = process.env.PUBLIC_API_URL?.replace(/\/$/, '');
    return { connection: c, secrets, callbackBase: base && secrets.callbackToken ? `${base}/banking/daraja/${secrets.callbackToken}` : null };
  }

  // ── connections ──

  async listConnections(user: AuthUser, companyId: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const rows = await this.prisma.bankConnection.findMany({ where: { companyId }, orderBy: { createdAt: 'asc' } });
    const banks = new Map((await this.prisma.bankAccount.findMany({ where: { companyId } })).map((b) => [b.id, b]));
    const counts = await this.prisma.bankTransfer.groupBy({ by: ['connectionId', 'status'], where: { companyId }, _count: { _all: true } });
    const stuck = await this.prisma.bankTransfer.groupBy({ by: ['connectionId'], where: { companyId, applyError: { not: null }, appliedAt: null }, _count: { _all: true } });
    const n = (id: string, s: string) => counts.find((c) => c.connectionId === id && c.status === s)?._count._all ?? 0;
    return {
      canManage: hasScopedPermission(user, Permission.CASH_APPROVE, companyId),
      callbacksReady: !!process.env.PUBLIC_API_URL,
      connections: rows.map((c) => {
        const b = banks.get(c.bankAccountId)!;
        const secrets = this.secretsOf(c);
        return {
          id: c.id, provider: c.provider, providerLabel: BANK_PROVIDER_LABEL[c.provider], environment: c.environment, active: c.active,
          shortCode: c.shortCode, initiatorName: c.initiatorName, c2bShortCode: (c.settings as { c2bShortCode?: string })?.c2bShortCode ?? null,
          credentialsSet: SECRET_KEYS[c.provider].filter((k) => !!secrets[k]),
          credentialKeys: SECRET_KEYS[c.provider],
          c2bRegisteredAt: c.c2bRegisteredAt, lastPolledAt: c.lastPolledAt, updatedAt: c.updatedAt,
          bankAccount: { id: b.id, code: b.code, name: b.name, kind: b.kind, currency: b.currency },
          transfers: { submitted: n(c.id, 'SUBMITTED'), paid: n(c.id, 'PAID'), failed: n(c.id, 'FAILED'), notApplied: stuck.find((s) => s.connectionId === c.id)?._count._all ?? 0 },
          canPullStatement: !!this.adapter(c.provider).statement,
          collects: !!this.adapter(c.provider).registerCollections,
        };
      }),
    };
  }

  private checkSecrets(provider: BankProvider, secrets: Record<string, string> = {}) {
    const bad = Object.keys(secrets).filter((k) => !SECRET_KEYS[provider].includes(k));
    if (bad.length) throw new DomainError('VALIDATION', `Unknown credential ${bad.join(', ')} for ${BANK_PROVIDER_LABEL[provider]}; expected ${SECRET_KEYS[provider].join(', ')}`, 422);
    for (const [k, v] of Object.entries(secrets)) if (typeof v !== 'string' || v.length > 4000) throw new DomainError('VALIDATION', `${k} must be text`, 422);
  }

  private checkCodes(x: { shortCode?: string | null; c2bShortCode?: string | null }) {
    for (const [k, v] of Object.entries({ shortCode: x.shortCode, c2bShortCode: x.c2bShortCode })) {
      if (v && !/^\d{5,7}$/.test(v)) throw new DomainError('VALIDATION', `${k} must be a 5 to 7 digit M-PESA short code`, 422);
    }
  }

  async createConnection(user: AuthUser, input: ConnectionInput) {
    assertScope(user, Permission.CASH_APPROVE, input.companyId);
    this.checkSecrets(input.provider, input.secrets);
    if (input.provider === 'MPESA_DARAJA') this.checkCodes(input);
    return this.prisma.tx(async (tx) => {
      const bank = await tx.bankAccount.findUnique({ where: { id: input.bankAccountId } });
      if (!bank || bank.companyId !== input.companyId) throw NotFound('Bank account', input.bankAccountId);
      if (!bank.active) throw new DomainError('INACTIVE', `Bank account ${bank.code} is inactive`, 422);
      if (bank.kind !== BANK_PROVIDER_KIND[input.provider]) throw new DomainError('VALIDATION', `${BANK_PROVIDER_LABEL[input.provider]} connects ${BANK_PROVIDER_KIND[input.provider]} accounts; ${bank.code} is ${bank.kind}`, 422);
      if (await tx.bankConnection.findUnique({ where: { bankAccountId: bank.id } })) throw new DomainError('DUPLICATE', `${bank.code} already has a connection`, 409);
      if (input.environment === 'PRODUCTION') {
        this.assertProductionReady({ provider: input.provider, shortCode: input.shortCode || null, initiatorName: input.initiatorName || null, settings: { c2bShortCode: input.c2bShortCode }, c2bRegisteredAt: null, active: true }, input.secrets ?? {});
      }
      const secrets: Record<string, string> = Object.fromEntries(Object.entries(input.secrets ?? {}).filter(([, v]) => v));
      let tokenHash: string | null = null;
      if (input.provider === 'MPESA_DARAJA') {
        secrets.callbackToken = randomBytes(24).toString('hex');
        tokenHash = sha(secrets.callbackToken);
      }
      const c = await tx.bankConnection.create({
        data: {
          companyId: input.companyId, bankAccountId: bank.id, provider: input.provider, environment: input.environment ?? 'SANDBOX',
          shortCode: input.shortCode || null, initiatorName: input.initiatorName || null, settings: input.c2bShortCode ? { c2bShortCode: input.c2bShortCode } : {},
          secretsCipher: Object.keys(secrets).length ? encryptPii(JSON.stringify(secrets)) : null, callbackTokenHash: tokenHash, createdBy: user.id,
        },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'BANK_CONNECTION_CREATED', entityType: 'bk_connection', entityId: c.id, companyId: c.companyId, data: { bankAccount: bank.code, provider: c.provider, environment: c.environment, shortCode: c.shortCode, credentials: Object.keys(input.secrets ?? {}) } });
      return { id: c.id };
    });
  }

  async updateConnection(user: AuthUser, id: string, input: ConnectionUpdate) {
    return this.prisma.tx(async (tx) => {
      const c = await tx.bankConnection.findUnique({ where: { id } });
      if (!c) throw NotFound('Bank connection', id);
      assertScope(user, Permission.CASH_APPROVE, c.companyId);
      this.checkSecrets(c.provider, input.secrets);
      if (c.provider === 'MPESA_DARAJA') this.checkCodes(input);
      const secrets = this.secretsOf(c);
      for (const [k, v] of Object.entries(input.secrets ?? {})) {
        if (v) secrets[k] = v;
        else delete secrets[k];
      }
      const settings = { ...((c.settings as Record<string, unknown>) ?? {}) };
      if (input.c2bShortCode !== undefined) settings.c2bShortCode = input.c2bShortCode || undefined;
      const changed: Record<string, unknown> = {};
      for (const k of ['environment', 'shortCode', 'initiatorName', 'active'] as const) if (input[k] !== undefined && input[k] !== c[k]) changed[k] = input[k];
      if (input.c2bShortCode !== undefined && input.c2bShortCode !== (c.settings as { c2bShortCode?: string })?.c2bShortCode) changed.c2bShortCode = input.c2bShortCode;
      // Moving to production, or changing a production connection, must leave it ready for go-live.
      const target = input.environment ?? c.environment;
      if (target === 'PRODUCTION' && Object.keys(changed).length + Object.keys(input.secrets ?? {}).length > 0) {
        this.assertProductionReady({ provider: c.provider, shortCode: input.shortCode === undefined ? c.shortCode : input.shortCode || null, initiatorName: input.initiatorName === undefined ? c.initiatorName : input.initiatorName || null, settings, c2bRegisteredAt: null, active: input.active ?? c.active }, secrets);
      }
      // The collection URLs must be registered again for a new short code or environment.
      const reRegister = 'shortCode' in changed || 'c2bShortCode' in changed || 'environment' in changed;
      await tx.bankConnection.update({
        where: { id },
        data: {
          environment: input.environment, shortCode: input.shortCode === undefined ? undefined : input.shortCode || null,
          initiatorName: input.initiatorName === undefined ? undefined : input.initiatorName || null, active: input.active,
          settings: JSON.parse(JSON.stringify(settings)), secretsCipher: Object.keys(secrets).length ? encryptPii(JSON.stringify(secrets)) : null,
          c2bRegisteredAt: reRegister ? null : undefined, updatedBy: user.id,
        },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'BANK_CONNECTION_UPDATED', entityType: 'bk_connection', entityId: id, companyId: c.companyId, data: { ...changed, credentialsChanged: Object.keys(input.secrets ?? {}) } });
      return { id };
    });
  }

  // ── go-live readiness ──

  /**
   * The checks a connection must pass before it pays or collects for real. Static checks only look at its settings
   * and the server's; with live, FinTrack also signs in to Daraja (no money moves) and calls its own public address.
   */
  private readinessChecks(
    c: { provider: BankProvider; shortCode: string | null; initiatorName: string | null; settings: unknown; c2bRegisteredAt: Date | null; active: boolean },
    secrets: Record<string, string>,
    environment: BankEnvironment,
  ): ReadinessCheck[] {
    const prod = environment === 'PRODUCTION';
    if (c.provider === 'EQUITY_STUB') {
      return [{ key: 'equity.stub', label: 'Real Equity Bank link', ok: !prod, level: 'BLOCKER', detail: 'Equity Bank is simulated: it marks payments paid without moving money. Production needs the real Equity API in its place.' }];
    }
    const missing = DARAJA_SECRETS.filter((k) => !secrets[k]);
    const c2b = c2bShortCode({ connection: c });
    const url = callbackUrlProblems(process.env.PUBLIC_API_URL, environment);
    const override = process.env.DARAJA_BASE_URL;
    const checks: ReadinessCheck[] = [
      { key: 'credentials', label: 'Consumer key, consumer secret and security credential held', ok: !missing.length, level: 'BLOCKER', detail: missing.length ? `Missing: ${missing.join(', ')}` : undefined },
      {
        key: 'securityCredential', label: 'Security credential is the encrypted initiator password', ok: !secrets.securityCredential || securityCredentialLooksEncrypted(secrets.securityCredential), level: prod ? 'BLOCKER' : 'WARNING',
        detail: 'It must be the initiator password encrypted with Safaricom’s production certificate and base64-encoded (344 characters for a 2048-bit certificate), not the password itself.',
      },
      { key: 'b2c', label: 'B2C short code and initiator name', ok: !!c.shortCode && !!c.initiatorName, level: 'BLOCKER', detail: !c.shortCode || !c.initiatorName ? `Missing: ${[!c.shortCode && 'B2C short code', !c.initiatorName && 'initiator name'].filter(Boolean).join(', ')}` : undefined },
      { key: 'callbackUrl', label: 'Public address M-PESA posts results to', ok: !url.length, level: 'BLOCKER', detail: url.join('; ') || process.env.PUBLIC_API_URL },
      { key: 'endpoint', label: `Talks to Safaricom ${prod ? 'production' : 'sandbox'}`, ok: !(prod && override), level: 'BLOCKER', detail: prod && override ? `DARAJA_BASE_URL sends M-PESA calls to ${override} instead of Safaricom; remove it from the server's settings` : undefined },
      { key: 'c2b', label: 'Paybill or till for collections', ok: !!c2b, level: 'WARNING', detail: c2b ? `Short code ${c2b}` : 'No paybill short code: paybill payments will not reach FinTrack' },
    ];
    if (prod) checks.push({ key: 'callbackIps', label: 'Callbacks accepted only from Safaricom’s addresses', ok: !!process.env.DARAJA_CALLBACK_IPS?.trim(), level: 'WARNING', detail: process.env.DARAJA_CALLBACK_IPS?.trim() ? undefined : 'DARAJA_CALLBACK_IPS is not set; only the secret token in the address protects the callbacks' });
    if (c2b) checks.push({ key: 'c2bRegistered', label: 'Paybill URLs registered with Daraja', ok: !!c.c2bRegisteredAt, level: 'WARNING', detail: c.c2bRegisteredAt ? undefined : 'Choose Register paybill URLs once the connection is in this environment' });
    checks.push({ key: 'active', label: 'Connection switched on', ok: c.active, level: 'WARNING' });
    return checks;
  }

  private assertProductionReady(c: Parameters<BankingService['readinessChecks']>[0], secrets: Record<string, string>) {
    const blockers = this.readinessChecks(c, secrets, 'PRODUCTION').filter((x) => !x.ok && x.level === 'BLOCKER');
    if (blockers.length) throw new DomainError('NOT_READY', `Not ready for production: ${blockers.map((b) => (b.detail ? `${b.label} (${b.detail})` : b.label)).join('; ')}`, 422);
  }

  async readiness(user: AuthUser, id: string, live = false) {
    const c = await this.prisma.bankConnection.findUnique({ where: { id } });
    if (!c) throw NotFound('Bank connection', id);
    assertScope(user, live ? Permission.CASH_MANAGE : Permission.CASH_READ, c.companyId);
    const ctx = this.context(c);
    const checks = this.readinessChecks(c, ctx.secrets, c.environment);
    if (live && c.provider === 'MPESA_DARAJA') {
      const signIn = await this.daraja.checkSignIn(ctx);
      checks.push({ key: 'signIn', label: 'Daraja accepts the consumer key and secret', ok: signIn.ok, level: 'BLOCKER', detail: signIn.ok ? undefined : signIn.reason });
      checks.push(await this.reachable());
      await this.prisma.tx((tx) =>
        this.audit.record(tx, { actorId: user.id, action: 'BANK_CONNECTION_TESTED', entityType: 'bk_connection', entityId: id, companyId: c.companyId, data: { environment: c.environment, failed: checks.filter((x) => !x.ok).map((x) => x.key) } }),
      );
    }
    return {
      connectionId: id, provider: c.provider, environment: c.environment, live,
      ready: !checks.some((x) => !x.ok && x.level === 'BLOCKER'),
      checks, checkedAt: new Date().toISOString(),
    };
  }

  /** Calls FinTrack's own health check through PUBLIC_API_URL, as M-PESA would reach it. */
  private async reachable(): Promise<ReadinessCheck> {
    const label = 'FinTrack answers at its public address';
    const base = process.env.PUBLIC_API_URL;
    if (!base) return { key: 'reachable', label, ok: false, level: 'BLOCKER', detail: 'PUBLIC_API_URL is not set' };
    let url: string;
    try {
      url = new URL('/health/live', base).toString();
    } catch {
      return { key: 'reachable', label, ok: false, level: 'BLOCKER', detail: `PUBLIC_API_URL (${base}) is not a valid address` };
    }
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      return { key: 'reachable', label, ok: r.ok, level: 'BLOCKER', detail: r.ok ? url : `${url} answered HTTP ${r.status}` };
    } catch (e) {
      return { key: 'reachable', label, ok: false, level: 'BLOCKER', detail: `${url} did not answer: ${(e as Error).message}` };
    }
  }

  async registerCollections(user: AuthUser, id: string) {
    const c = await this.prisma.bankConnection.findUnique({ where: { id } });
    if (!c) throw NotFound('Bank connection', id);
    assertScope(user, Permission.CASH_APPROVE, c.companyId);
    const a = this.adapter(c.provider);
    if (!a.registerCollections) throw new DomainError('NOT_SUPPORTED', `${BANK_PROVIDER_LABEL[c.provider]} does not collect payments`, 422);
    const r = await a.registerCollections(this.context(c));
    if (!r.ok) throw new DomainError('PROVIDER_REFUSED', r.reason, 502);
    await this.prisma.tx(async (tx) => {
      await tx.bankConnection.update({ where: { id }, data: { c2bRegisteredAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'BANK_C2B_REGISTERED', entityType: 'bk_connection', entityId: id, companyId: c.companyId, data: { shortCode: c2bShortCode({ connection: c }) } });
    });
    return { registered: true };
  }

  // ── sending runs ──

  /** The connection of the bank account the run pays from (its bank mapping key). */
  private async connectionForRun(tx: Tx, companyId: string, mappingKey: string) {
    const m = await tx.accountMapping.findUnique({ where: { companyId_mappingKey: { companyId, mappingKey } } });
    const bank = m ? await tx.bankAccount.findUnique({ where: { accountId: m.accountId } }) : null;
    const conn = bank ? await tx.bankConnection.findUnique({ where: { bankAccountId: bank.id } }) : null;
    if (!conn) throw new DomainError('NO_CONNECTION', `The account this run pays from (${mappingKey}${bank ? `, ${bank.code}` : ''}) has no bank connection`, 409);
    if (!conn.active) throw new DomainError('INACTIVE', `The ${BANK_PROVIDER_LABEL[conn.provider]} connection of ${bank!.code} is switched off`, 409);
    if (conn.environment === 'PRODUCTION') {
      // Settings outside the connection (server addresses) can change after it went live; check again before money moves.
      const blockers = this.readinessChecks(conn, this.secretsOf(conn), 'PRODUCTION').filter((x) => !x.ok && x.level === 'BLOCKER');
      if (blockers.length) throw new DomainError('NOT_READY', `The ${BANK_PROVIDER_LABEL[conn.provider]} connection of ${bank!.code} is not ready for production: ${blockers.map((x) => x.detail ?? x.label).join('; ')}`, 409);
    }
    return conn;
  }

  /**
   * Send the pending items of a released run. Items already sent are skipped, so sending again only sends what is
   * new. The instructions are written first, then sent one by one outside the database transaction.
   */
  async send(user: AuthUser, input: { runType: 'AP' | 'PAYROLL'; runId: string }) {
    const { conn, pending, runNo } = await this.prisma.tx((tx) => (input.runType === 'AP' ? this.prepareAp(tx, user, input.runId) : this.preparePayroll(tx, user, input.runId)));
    const ctx = this.context(conn);
    const adapter = this.adapter(conn.provider);
    const tally = { sent: pending.length, accepted: 0, rejected: 0, unknown: 0 };
    for (let i = 0; i < pending.length; i += SEND_CONCURRENCY) {
      await Promise.all(
        pending.slice(i, i + SEND_CONCURRENCY).map(async (p) => {
          const r = await adapter.submit(ctx, p.instruction).catch((e: Error) => ({ kind: 'UNKNOWN' as const, error: e.message }));
          if (r.kind === 'ACCEPTED') {
            tally.accepted++;
            await this.prisma.bankTransfer.update({ where: { id: p.transfer.id }, data: { providerRef: r.providerRef, lastError: null } });
          } else if (r.kind === 'REJECTED') {
            tally.rejected++;
            await this.prisma.bankTransfer.update({ where: { id: p.transfer.id }, data: { status: 'FAILED', failureReason: r.reason.slice(0, 500), completedAt: new Date() } });
          } else {
            tally.unknown++;
            await this.prisma.bankTransfer.update({ where: { id: p.transfer.id }, data: { lastError: r.error.slice(0, 500) } });
          }
        }),
      );
    }
    await this.prisma.tx((tx) => this.audit.record(tx, { actorId: user.id, action: 'BANK_TRANSFERS_SENT', entityType: input.runType === 'AP' ? 'ap_payment_run' : 'pr_pay_run', entityId: input.runId, companyId: conn.companyId, data: { connection: conn.id, provider: conn.provider, runNo, ...tally } }));
    const applied = await this.applyPending({ runId: input.runId });
    return { ...tally, applied, provider: conn.provider, polls: adapter.polls };
  }

  private async lockRunRow(tx: Tx, table: 'ap_payment_runs' | 'pr_pay_runs', id: string) {
    const r = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM ${table} WHERE id = $1::uuid FOR UPDATE`, id);
    if (!r.length) throw NotFound('Run', id);
  }

  private assertSendable(user: AuthUser, run: { status: string; createdBy: string; method: string }, conn: BankConnection) {
    if (run.status !== 'EXECUTING') throw new DomainError('INVALID_STATUS', `Run is ${run.status}; only a released run can be sent`, 409);
    if (run.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The preparer cannot send the run to the bank', 403);
    if (BANK_PROVIDER_METHOD[conn.provider] !== run.method) throw new DomainError('METHOD_MISMATCH', `The run pays by ${run.method}; ${BANK_PROVIDER_LABEL[conn.provider]} pays ${BANK_PROVIDER_METHOD[conn.provider]}`, 409);
  }

  private async prepareAp(tx: Tx, user: AuthUser, runId: string) {
    await this.lockRunRow(tx, 'ap_payment_runs', runId);
    const run = await tx.paymentRun.findUniqueOrThrow({ where: { id: runId }, include: { items: { where: { status: 'PENDING' }, include: { invoice: { include: { supplier: { select: { code: true, payeeRef: true } } } } }, orderBy: { id: 'asc' } } } });
    assertScope(user, Permission.AP_PAY_EXECUTE, run.companyId);
    const conn = await this.connectionForRun(tx, run.companyId, run.bankMappingKey);
    this.assertSendable(user, run, conn);
    const sent = new Set((await tx.bankTransfer.findMany({ where: { sourceType: 'AP_PAYMENT_ITEM', sourceId: { in: run.items.map((i) => i.id) } }, select: { sourceId: true } })).map((t) => t.sourceId));
    const pending: Pending[] = [];
    for (const i of run.items.filter((x) => !sent.has(x.id))) {
      const reference = `${run.runNo}/${i.invoice.invoiceNumber}`.slice(0, 100);
      const transfer = await tx.bankTransfer.create({
        data: { companyId: run.companyId, connectionId: conn.id, sourceType: 'AP_PAYMENT_ITEM', sourceId: i.id, runId, runNo: run.runNo, amount: i.netPaid, currency: run.currency, payee: i.invoice.supplier.payeeRef ?? i.invoice.supplier.code, reference, submittedBy: user.id },
      });
      pending.push({ transfer, instruction: { transferId: transfer.id, source: 'AP_PAYMENT_ITEM', reference, amount: d(i.netPaid.toString()).toFixed(2), currency: run.currency, destination: i.invoice.supplier.payeeRef ?? '', remarks: `Supplier payment ${reference}` } });
    }
    return { conn, pending, runNo: run.runNo };
  }

  private async preparePayroll(tx: Tx, user: AuthUser, runId: string) {
    await this.lockRunRow(tx, 'pr_pay_runs', runId);
    const run = await tx.payRun.findUniqueOrThrow({ where: { id: runId }, include: { items: { where: { status: 'PENDING' }, include: { line: { select: { employeeRef: true } } }, orderBy: { id: 'asc' } } } });
    assertScope(user, Permission.PAYROLL_PAY_EXECUTE, run.companyId);
    const conn = await this.connectionForRun(tx, run.companyId, run.bankMappingKey);
    this.assertSendable(user, run, conn);
    const sent = new Set((await tx.bankTransfer.findMany({ where: { sourceType: 'PAY_RUN_ITEM', sourceId: { in: run.items.map((i) => i.id) } }, select: { sourceId: true } })).map((t) => t.sourceId));
    const items = run.items.filter((x) => !sent.has(x.id));
    const payees = new Map((await tx.payrollPayee.findMany({ where: { companyId: run.companyId, employeeRef: { in: items.map((i) => i.line.employeeRef) } } })).map((p) => [p.employeeRef, p]));
    const pending: Pending[] = [];
    for (const i of items) {
      const p = payees.get(i.line.employeeRef);
      if (!p) throw new DomainError('NO_PAYEE', `No payment details for ${i.line.employeeRef}`, 409);
      if (p.method !== run.method) throw new DomainError('METHOD_MISMATCH', `${i.line.employeeRef} is now paid by ${p.method}; cancel and re-create the run`, 409);
      const account = decryptPii(p.accountCipher);
      const reference = `${run.runNo}/${i.line.employeeRef}`.slice(0, 100);
      const transfer = await tx.bankTransfer.create({
        data: { companyId: run.companyId, connectionId: conn.id, sourceType: 'PAY_RUN_ITEM', sourceId: i.id, runId, runNo: run.runNo, amount: payout(run.method, d(i.amount.toString())).pay.toFixed(2), currency: run.currency, payee: `${i.line.employeeRef} ${mask(last4(account))}`, reference, submittedBy: user.id },
      });
      pending.push({ transfer, instruction: { transferId: transfer.id, source: 'PAY_RUN_ITEM', reference, amount: payout(run.method, d(i.amount.toString())).pay.toFixed(2), currency: run.currency, destination: run.method === 'MPESA' ? account : `${p.bankCode ?? ''}:${account}`, remarks: `Salary ${reference}` } });
    }
    if (pending.length) {
      await logAccess(tx, user, { companyId: run.companyId, action: 'DECRYPT', subjectType: 'EMPLOYEE', resource: `payroll.pay_run:${runId}`, recordCount: pending.length, purpose: `Pay run sent to ${BANK_PROVIDER_LABEL[conn.provider]}` });
    }
    return { conn, pending, runNo: run.runNo };
  }

  // ── results ──

  private async finish(id: string, r: { status: 'PAID' | 'FAILED'; receipt?: string | null; reason?: string | null; valueDate?: string | null }) {
    await this.prisma.bankTransfer.updateMany({
      where: { id, status: 'SUBMITTED' },
      data: { status: r.status, receipt: r.receipt ?? null, failureReason: r.reason?.slice(0, 500) ?? null, valueDate: r.valueDate ? new Date(r.valueDate) : null, completedAt: new Date(), lastError: null },
    });
  }

  /** Ask a polling provider (the Equity stub) about every transfer still out, then apply what came back. */
  async poll(user: AuthUser, connectionId: string) {
    const c = await this.prisma.bankConnection.findUnique({ where: { id: connectionId } });
    if (!c) throw NotFound('Bank connection', connectionId);
    assertScope(user, Permission.CASH_MANAGE, c.companyId);
    return this.pollInternal(c);
  }

  private async pollInternal(c: BankConnection) {
    const a = this.adapter(c.provider);
    if (!a.polls || !a.status) return { checked: 0, paid: 0, failed: 0, applied: await this.applyPending({ connectionId: c.id }) };
    const ctx = this.context(c);
    const out = await this.prisma.bankTransfer.findMany({ where: { connectionId: c.id, status: 'SUBMITTED', providerRef: { not: null } }, orderBy: { submittedAt: 'asc' }, take: 500 });
    let paid = 0;
    let failed = 0;
    for (const t of out) {
      try {
        const s = await a.status(ctx, { id: t.id, providerRef: t.providerRef!, reference: t.reference, amount: t.amount.toString(), payee: t.payee });
        if (s.status === 'SUBMITTED') continue;
        await this.finish(t.id, { status: s.status, receipt: s.receipt, reason: s.reason, valueDate: s.valueDate ?? todayEat() });
        if (s.status === 'PAID') paid++;
        else failed++;
      } catch (e) {
        await this.prisma.bankTransfer.update({ where: { id: t.id }, data: { lastError: `Status check failed: ${(e as Error).message}`.slice(0, 500) } });
      }
    }
    await this.prisma.bankConnection.update({ where: { id: c.id }, data: { lastPolledAt: new Date() } });
    return { checked: out.length, paid, failed, applied: await this.applyPending({ connectionId: c.id }) };
  }

  /**
   * Apply finished transfers to their runs. Supplier payments go item by item (one journal each, as when recorded by
   * hand); salary payments go per run and value date as one result file (one journal). A failure (e.g. a closed
   * period) is kept on the transfer and tried again on the next sweep.
   */
  async applyPending(where: { runId?: string; connectionId?: string } = {}): Promise<number> {
    const done = await this.prisma.bankTransfer.findMany({ where: { status: { in: ['PAID', 'FAILED'] }, appliedAt: null, ...where }, orderBy: [{ completedAt: 'asc' }, { id: 'asc' }], take: 2000 });
    let applied = 0;
    for (const t of done.filter((x) => x.sourceType === 'AP_PAYMENT_ITEM')) {
      try {
        const ok = await this.prisma.tx(async (tx) => {
          const [locked] = await this.lockUnapplied(tx, [t.id]);
          if (!locked) return false;
          await this.payments.applyBankResult(tx, t.submittedBy, t.sourceId, { status: t.status as 'PAID' | 'FAILED', bankReference: t.receipt ?? undefined, reason: t.failureReason ?? undefined, valueDate: t.valueDate ? iso(t.valueDate) : undefined });
          await tx.bankTransfer.update({ where: { id: t.id }, data: { appliedAt: new Date(), applyError: null } });
          return true;
        });
        if (ok) applied++;
      } catch (e) {
        await this.prisma.bankTransfer.update({ where: { id: t.id }, data: { applyError: (e as Error).message.slice(0, 500) } });
      }
    }
    const groups = new Map<string, BankTransfer[]>();
    for (const t of done.filter((x) => x.sourceType === 'PAY_RUN_ITEM')) {
      const k = `${t.runId}|${t.valueDate ? iso(t.valueDate) : ''}`;
      groups.set(k, [...(groups.get(k) ?? []), t]);
    }
    for (const [k, ts] of groups) {
      const [runId, valueDate] = k.split('|');
      try {
        const n = await this.prisma.tx(async (tx) => {
          const locked = await this.lockUnapplied(tx, ts.map((t) => t.id));
          if (!locked.length) return 0;
          const mine = ts.filter((t) => locked.includes(t.id));
          await this.payRuns.applyBankResults(tx, mine[0].submittedBy, runId, {
            fileRef: `BANK-${sha(mine.map((t) => t.id).sort().join(',')).slice(0, 16)}`,
            valueDate: valueDate || undefined,
            results: mine.map((t) => ({ itemId: t.sourceId, status: t.status as 'PAID' | 'FAILED', reference: t.receipt ?? undefined, reason: t.failureReason ?? undefined })),
          });
          await tx.bankTransfer.updateMany({ where: { id: { in: mine.map((t) => t.id) } }, data: { appliedAt: new Date(), applyError: null } });
          return mine.length;
        }, { timeout: 60_000 });
        applied += n;
      } catch (e) {
        await this.prisma.bankTransfer.updateMany({ where: { id: { in: ts.map((t) => t.id) } }, data: { applyError: (e as Error).message.slice(0, 500) } });
      }
    }
    return applied;
  }

  private async lockUnapplied(tx: Tx, ids: string[]): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM bk_transfers WHERE id = ANY(${ids}::uuid[]) AND applied_at IS NULL AND status IN ('PAID', 'FAILED') FOR UPDATE SKIP LOCKED`;
    return rows.map((r) => r.id);
  }

  /**
   * Settle a transfer by hand when the provider gave no clear answer (e.g. M-PESA timed out). The person checks the
   * bank or the M-PESA portal first; a paid transfer needs its receipt number.
   */
  async resolve(user: AuthUser, id: string, input: { status: 'PAID' | 'FAILED'; receipt?: string; reason?: string; valueDate?: string }) {
    const t = await this.prisma.bankTransfer.findUnique({ where: { id } });
    if (!t) throw NotFound('Transfer', id);
    assertScope(user, t.sourceType === 'AP_PAYMENT_ITEM' ? Permission.AP_PAY_EXECUTE : Permission.PAYROLL_PAY_EXECUTE, t.companyId);
    if (t.status !== 'SUBMITTED') throw new DomainError('INVALID_STATUS', `The transfer is already ${t.status}`, 409);
    if (input.status === 'PAID' && !input.receipt?.trim()) throw new DomainError('VALIDATION', 'A paid transfer needs the bank or M-PESA receipt number', 422);
    if (input.status === 'FAILED' && !input.reason?.trim()) throw new DomainError('VALIDATION', 'Say why the transfer failed', 422);
    if (input.valueDate && !/^\d{4}-\d{2}-\d{2}$/.test(input.valueDate)) throw new DomainError('VALIDATION', 'valueDate must be YYYY-MM-DD', 422);
    await this.finish(id, { status: input.status, receipt: input.receipt?.trim(), reason: input.reason?.trim(), valueDate: input.status === 'PAID' ? input.valueDate ?? todayEat() : null });
    await this.prisma.tx((tx) => this.audit.record(tx, { actorId: user.id, action: 'BANK_TRANSFER_RESOLVED', entityType: 'bk_transfer', entityId: id, companyId: t.companyId, data: { status: input.status, receipt: input.receipt, reason: input.reason, lastError: t.lastError } }));
    await this.applyPending({ runId: t.runId });
    return this.prisma.bankTransfer.findUniqueOrThrow({ where: { id } });
  }

  async listTransfers(user: AuthUser, q: { companyId: string; runId?: string; status?: string }) {
    const types = [
      ...(hasScopedPermission(user, Permission.AP_READ, q.companyId) || hasScopedPermission(user, Permission.CASH_READ, q.companyId) ? ['AP_PAYMENT_ITEM' as const] : []),
      ...(hasScopedPermission(user, Permission.PAYROLL_READ, q.companyId) || hasScopedPermission(user, Permission.CASH_READ, q.companyId) ? ['PAY_RUN_ITEM' as const] : []),
    ];
    if (!types.length) throw Forbidden(`No access to payments of company ${q.companyId}`);
    if (q.status && !['SUBMITTED', 'PAID', 'FAILED', 'ATTENTION'].includes(q.status)) throw new DomainError('VALIDATION', 'status must be SUBMITTED, PAID, FAILED or ATTENTION', 422);
    const where: Prisma.BankTransferWhereInput = { companyId: q.companyId, sourceType: { in: types }, ...(q.runId ? { runId: q.runId } : {}) };
    if (q.status === 'ATTENTION') where.OR = [{ applyError: { not: null }, appliedAt: null }, { status: 'SUBMITTED', lastError: { not: null } }];
    else if (q.status) where.status = q.status as 'SUBMITTED';
    const rows = await this.prisma.bankTransfer.findMany({ where, include: { connection: { select: { provider: true } } }, orderBy: [{ submittedAt: 'desc' }, { reference: 'asc' }], take: 500 });
    return rows.map(({ connection, ...t }) => ({ ...t, provider: connection.provider, needsAttention: (!!t.applyError && !t.appliedAt) || (t.status === 'SUBMITTED' && !!t.lastError) }));
  }

  // ── Daraja callbacks ──

  private async byToken(token: string, ip: string | undefined) {
    const allowed = (process.env.DARAJA_CALLBACK_IPS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes((ip ?? '').replace(/^::ffff:/, ''))) throw Forbidden('Callback from an address not on DARAJA_CALLBACK_IPS');
    const c = /^[0-9a-f]{48}$/.test(token) ? await this.prisma.bankConnection.findUnique({ where: { callbackTokenHash: sha(token) } }) : null;
    if (!c || c.provider !== 'MPESA_DARAJA') throw NotFound('Callback', 'token');
    return c;
  }

  private async transferFor(c: BankConnection, ids: { originatorConversationId?: string | null; conversationId?: string | null }) {
    const byId = ids.originatorConversationId && UUID.test(ids.originatorConversationId) ? await this.prisma.bankTransfer.findFirst({ where: { id: ids.originatorConversationId, connectionId: c.id } }) : null;
    const t = byId ?? (ids.conversationId ? await this.prisma.bankTransfer.findFirst({ where: { providerRef: ids.conversationId, connectionId: c.id } }) : null);
    if (!t) throw NotFound('Transfer', ids.originatorConversationId ?? ids.conversationId ?? '?');
    return t;
  }

  async b2cResult(token: string, ip: string | undefined, body: unknown) {
    const c = await this.byToken(token, ip);
    const r = readB2cResult(body);
    if (!r) throw new DomainError('VALIDATION', 'Not a B2C result', 422);
    const t = await this.transferFor(c, r);
    if (t.status === 'SUBMITTED') {
      if (r.status === 'PAID' && r.amount && !d(r.amount).eq(d(t.amount.toString()))) {
        await this.prisma.bankTransfer.update({ where: { id: t.id }, data: { lastError: `M-PESA reported ${r.amount} paid against ${d(t.amount.toString()).toFixed(2)} sent (receipt ${r.receipt}); check before resolving` } });
      } else {
        await this.finish(t.id, { status: r.status, receipt: r.receipt ?? (r.status === 'PAID' ? r.conversationId : null), reason: r.reason, valueDate: r.status === 'PAID' ? eatDate(r.completedAt ? new Date(r.completedAt) : new Date()) : null });
        await this.prisma.tx((tx) => this.audit.record(tx, { actorId: SYSTEM_ACTOR_ID, action: 'BANK_TRANSFER_RESULT', entityType: 'bk_transfer', entityId: t.id, companyId: t.companyId, data: { provider: c.provider, status: r.status, receipt: r.receipt, reason: r.reason } }));
        await this.applyPending({ runId: t.runId });
      }
    } else if (t.status !== r.status) {
      await this.prisma.bankTransfer.update({ where: { id: t.id }, data: { lastError: `A later M-PESA result says ${r.status}${r.reason ? ` (${r.reason})` : ''}; the transfer stays ${t.status}` } });
    }
    return { ResultCode: 0, ResultDesc: 'Accepted' };
  }

  async b2cTimeout(token: string, ip: string | undefined, body: unknown) {
    const c = await this.byToken(token, ip);
    const r = (body as { Result?: { OriginatorConversationID?: string; ConversationID?: string } } | null)?.Result ?? {};
    const t = await this.transferFor(c, { originatorConversationId: r.OriginatorConversationID, conversationId: r.ConversationID });
    if (t.status === 'SUBMITTED') await this.prisma.bankTransfer.update({ where: { id: t.id }, data: { lastError: 'M-PESA timed out the request in its queue. Check the M-PESA portal, then mark the transfer paid or failed.' } });
    return { ResultCode: 0, ResultDesc: 'Accepted' };
  }

  async c2bValidation(token: string, ip: string | undefined, _body: unknown) {
    const c = await this.byToken(token, ip);
    return c.active ? { ResultCode: '0', ResultDesc: 'Accepted' } : { ResultCode: 'C2B00016', ResultDesc: 'Rejected' };
  }

  async c2bConfirmation(token: string, ip: string | undefined, body: unknown) {
    const c = await this.byToken(token, ip);
    const r = readC2bConfirmation(body);
    if (!r.ok) throw new DomainError('VALIDATION', r.reason, 422);
    const p = r.payment;
    const expected = c2bShortCode({ connection: c });
    if (expected && p.shortCode !== expected) throw new DomainError('VALIDATION', `Payment to ${p.shortCode}; this connection collects on ${expected}`, 422);
    await this.prisma.mpesaC2bPayment.createMany({
      data: [{ companyId: c.companyId, connectionId: c.id, transId: p.transId, paidAt: new Date(p.paidAt), amount: p.amount, shortCode: p.shortCode, billRef: p.billRef, msisdnMasked: p.msisdnMasked, payerName: p.payerName, transactionType: p.transactionType }],
      skipDuplicates: true,
    });
    return { ResultCode: 0, ResultDesc: 'Accepted' };
  }

  // ── statements and collections ──

  /** Fetch the next statement from the bank (from the day after the last one, to today) and import it. */
  async pullStatement(user: AuthUser, id: string, input: { from?: string; to?: string }) {
    const c = await this.prisma.bankConnection.findUnique({ where: { id } });
    if (!c) throw NotFound('Bank connection', id);
    assertScope(user, Permission.CASH_MANAGE, c.companyId);
    const a = this.adapter(c.provider);
    if (!a.statement) throw new DomainError('NOT_SUPPORTED', `${BANK_PROVIDER_LABEL[c.provider]} gives no statement through its API; import the statement file instead`, 422);
    for (const x of [input.from, input.to]) if (x && !/^\d{4}-\d{2}-\d{2}$/.test(x)) throw new DomainError('VALIDATION', 'Dates must be YYYY-MM-DD', 422);
    const prev = await this.prisma.bankStatement.findFirst({ where: { bankAccountId: c.bankAccountId }, orderBy: { periodTo: 'desc' } });
    const to = input.to ?? todayEat();
    const from = input.from ?? (prev ? addDays(iso(prev.periodTo), 1) : to);
    if (from > to) throw new DomainError('NOTHING_TO_PULL', `Statements are already in up to ${prev ? iso(prev.periodTo) : to}`, 409);
    const pulled = await a.statement(this.context(c), { from, to });
    const opening = d(pulled.openingBalance ?? prev?.closingBalance.toString() ?? '0');
    const closing = pulled.closingBalance ? d(pulled.closingBalance) : pulled.lines.reduce((s, l) => s.plus(d(l.amount)), opening);
    return this.statements.import(user, {
      bankAccountId: c.bankAccountId, format: 'JSON', fileName: `${BANK_PROVIDER_LABEL[c.provider]} ${from} to ${to}`, statementRef: pulled.statementRef,
      lines: pulled.lines, openingBalance: opening.toFixed(4), closingBalance: closing.toFixed(4), periodFrom: from, periodTo: to,
    });
  }

  /** Paybill payments M-PESA confirmed, each matched to the FinTrack M-PESA receipt whose payment reference is the M-PESA code. */
  async collections(user: AuthUser, q: { companyId: string; from?: string; to?: string; unmatched?: boolean }) {
    assertScope(user, Permission.CASH_READ, q.companyId);
    const to = q.to ?? todayEat();
    const from = q.from ?? addDays(to, -6);
    for (const x of [from, to]) if (!/^\d{4}-\d{2}-\d{2}$/.test(x)) throw new DomainError('VALIDATION', 'Dates must be YYYY-MM-DD', 422);
    const rows = await this.prisma.$queryRaw<{ id: string; trans_id: string; paid_at: Date; amount: Prisma.Decimal; short_code: string; bill_ref: string | null; msisdn_masked: string | null; payer_name: string | null; transaction_type: string | null; remittance_id: string | null; receipt_amount: Prisma.Decimal | null; facility: string | null }[]>`
      SELECT c.id, c.trans_id, c.paid_at, c.amount, c.short_code, c.bill_ref, c.msisdn_masked, c.payer_name, c.transaction_type, r.id AS remittance_id, r.amount AS receipt_amount, f.code AS facility
        FROM bk_mpesa_c2b c
        LEFT JOIN LATERAL (SELECT id, amount, facility_id FROM ar_remittances x WHERE x.company_id = c.company_id AND upper(x.payment_reference) = c.trans_id ORDER BY x.created_at LIMIT 1) r ON true
        LEFT JOIN facilities f ON f.id = r.facility_id
       WHERE c.company_id = ${q.companyId}::uuid AND (c.paid_at AT TIME ZONE 'Africa/Nairobi')::date BETWEEN ${from}::date AND ${to}::date
       ORDER BY c.paid_at DESC, c.trans_id`;
    const items = rows.map((r) => ({
      id: r.id, transId: r.trans_id, paidAt: r.paid_at, amount: d(r.amount.toString()).toFixed(2), shortCode: r.short_code, billRef: r.bill_ref, msisdn: r.msisdn_masked, payerName: r.payer_name, type: r.transaction_type,
      receipt: r.remittance_id ? { id: r.remittance_id, amount: d(r.receipt_amount!.toString()).toFixed(2), facility: r.facility } : null,
      state: !r.remittance_id ? 'NO_RECEIPT' : d(r.receipt_amount!.toString()).eq(d(r.amount.toString())) ? 'MATCHED' : 'AMOUNT_DIFFERS',
    }));
    const sum = (xs: typeof items) => xs.reduce((a, x) => a.plus(x.amount), d(0)).toFixed(2);
    const open = items.filter((i) => i.state !== 'MATCHED');
    return {
      from, to,
      summary: { payments: items.length, total: sum(items), matched: items.length - open.length, unmatched: open.length, unmatchedValue: sum(open) },
      items: q.unmatched ? open : items,
    };
  }

  /** Worker: poll the polling providers and apply anything finished but not applied yet. */
  async sweep() {
    const out: { connectionId: string; error?: string }[] = [];
    for (const c of await this.prisma.bankConnection.findMany({ where: { active: true } })) {
      try {
        await this.pollInternal(c);
        out.push({ connectionId: c.id });
      } catch (e) {
        this.log.error(`bank sweep ${c.id}: ${(e as Error).message}`);
        out.push({ connectionId: c.id, error: (e as Error).message });
      }
    }
    await this.applyPending();
    return out;
  }
}
