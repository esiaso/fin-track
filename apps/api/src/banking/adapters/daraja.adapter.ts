import { Injectable, Logger } from '@nestjs/common';
import { DARAJA_BASE_URL, DARAJA_COMMAND, msisdn, wholeShillings } from '@fintrack/shared';
import { BankAdapter, ConnectionContext, SubmitOutcome, TransferInstruction } from './adapter';

const TIMEOUT_MS = Number(process.env.DARAJA_TIMEOUT_MS ?? 15_000);

/** The credentials a Daraja connection needs, kept encrypted on the connection. */
export const DARAJA_SECRETS = ['consumerKey', 'consumerSecret', 'securityCredential'] as const;

class DarajaHttpError extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown> | null, message: string) {
    super(message);
  }
}

/**
 * Safaricom M-PESA through the Daraja API (A-BANK-04..08).
 *  B2C   POST /mpesa/b2c/v3/paymentrequest. Daraja answers at once that it has the request, and posts the result to
 *        our ResultURL later; a request stuck in its queue is reported to QueueTimeOutURL.
 *  C2B   POST /mpesa/c2b/v1/registerurl tells Daraja where to post paybill / till confirmations.
 * The base URL follows the connection's environment (sandbox or production); DARAJA_BASE_URL overrides it for a local
 * test double and is set by the operator, never through the API, so credentials cannot be sent elsewhere.
 */
@Injectable()
export class DarajaAdapter implements BankAdapter {
  readonly provider = 'MPESA_DARAJA' as const;
  readonly polls = false;
  private readonly log = new Logger('Daraja');
  private readonly tokens = new Map<string, { token: string; until: number }>();

  baseUrl(ctx: ConnectionContext) {
    return (process.env.DARAJA_BASE_URL || DARAJA_BASE_URL[ctx.connection.environment]).replace(/\/$/, '');
  }

  private missing(ctx: ConnectionContext, keys: readonly string[]) {
    return keys.filter((k) => !ctx.secrets[k]);
  }

  private async token(ctx: ConnectionContext): Promise<string> {
    const cacheKey = `${ctx.connection.id}:${ctx.connection.updatedAt.getTime()}`;
    const hit = this.tokens.get(cacheKey);
    if (hit && hit.until > Date.now()) return hit.token;
    const basic = Buffer.from(`${ctx.secrets.consumerKey}:${ctx.secrets.consumerSecret}`).toString('base64');
    const body = await this.call(ctx, 'GET', '/oauth/v1/generate?grant_type=client_credentials', undefined, `Basic ${basic}`);
    const token = String(body.access_token ?? '');
    if (!token) throw new DarajaHttpError(502, body, 'Daraja returned no access token');
    // Tokens last an hour; renew a minute early.
    this.tokens.set(cacheKey, { token, until: Date.now() + (Number(body.expires_in ?? 3599) - 60) * 1000 });
    return token;
  }

  private async call(ctx: ConnectionContext, method: 'GET' | 'POST', path: string, json?: unknown, authorization?: string): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.baseUrl(ctx)}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: authorization ?? `Bearer ${await this.token(ctx)}` },
      body: json === undefined ? undefined : JSON.stringify(json),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let body: Record<string, unknown> | null = null;
    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      body = null;
    }
    if (!res.ok) throw new DarajaHttpError(res.status, body, String(body?.errorMessage ?? body?.ResponseDescription ?? `HTTP ${res.status}`));
    return body ?? {};
  }

  async submit(ctx: ConnectionContext, x: TransferInstruction): Promise<SubmitOutcome> {
    const lack = this.missing(ctx, DARAJA_SECRETS);
    if (lack.length) return { kind: 'REJECTED', reason: `The M-PESA connection has no ${lack.join(', ')}` };
    if (!ctx.connection.shortCode || !ctx.connection.initiatorName) return { kind: 'REJECTED', reason: 'The M-PESA connection needs its B2C short code and initiator name' };
    if (!ctx.callbackBase) return { kind: 'REJECTED', reason: 'PUBLIC_API_URL is not set, so M-PESA would have nowhere to send the result' };
    if (x.currency !== 'KES') return { kind: 'REJECTED', reason: `M-PESA pays in KES, not ${x.currency}` };
    const phone = msisdn(x.destination);
    if (!phone) return { kind: 'REJECTED', reason: 'The payee has no valid M-PESA number' };
    const amount = wholeShillings(x.amount);
    if (amount === null) return { kind: 'REJECTED', reason: `M-PESA pays whole shillings; ${x.amount} has cents` };
    try {
      const r = await this.call(ctx, 'POST', '/mpesa/b2c/v3/paymentrequest', {
        OriginatorConversationID: x.transferId,
        InitiatorName: ctx.connection.initiatorName,
        SecurityCredential: ctx.secrets.securityCredential,
        CommandID: DARAJA_COMMAND[x.source],
        Amount: amount,
        PartyA: ctx.connection.shortCode,
        PartyB: phone,
        Remarks: x.remarks.slice(0, 100) || x.reference,
        QueueTimeOutURL: `${ctx.callbackBase}/b2c/timeout`,
        ResultURL: `${ctx.callbackBase}/b2c/result`,
        Occasion: x.reference.slice(0, 100),
      });
      if (String(r.ResponseCode) === '0' && r.ConversationID) return { kind: 'ACCEPTED', providerRef: String(r.ConversationID) };
      return { kind: 'REJECTED', reason: String(r.ResponseDescription ?? 'Refused by M-PESA') };
    } catch (e) {
      // A 4xx is a clear refusal; anything else leaves the outcome unknown.
      if (e instanceof DarajaHttpError && e.status >= 400 && e.status < 500) return { kind: 'REJECTED', reason: `M-PESA refused the request: ${e.message}` };
      this.log.warn(`B2C ${x.transferId}: ${(e as Error).message}`);
      return { kind: 'UNKNOWN', error: `No clear answer from M-PESA: ${(e as Error).message}` };
    }
  }

  /** Go-live check: ask Daraja for a fresh token with the connection's consumer key and secret. Moves no money. */
  async checkSignIn(ctx: ConnectionContext): Promise<{ ok: true } | { ok: false; reason: string }> {
    const lack = this.missing(ctx, ['consumerKey', 'consumerSecret']);
    if (lack.length) return { ok: false, reason: `The M-PESA connection has no ${lack.join(', ')}` };
    this.tokens.delete(`${ctx.connection.id}:${ctx.connection.updatedAt.getTime()}`);
    try {
      await this.token(ctx);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: `Daraja did not accept the consumer key and secret: ${(e as Error).message}` };
    }
  }

  async registerCollections(ctx: ConnectionContext): Promise<{ ok: true } | { ok: false; reason: string }> {
    const lack = this.missing(ctx, ['consumerKey', 'consumerSecret']);
    if (lack.length) return { ok: false, reason: `The M-PESA connection has no ${lack.join(', ')}` };
    if (!ctx.callbackBase) return { ok: false, reason: 'PUBLIC_API_URL is not set' };
    const shortCode = c2bShortCode(ctx);
    if (!shortCode) return { ok: false, reason: 'The M-PESA connection needs a paybill or till short code' };
    try {
      const r = await this.call(ctx, 'POST', '/mpesa/c2b/v1/registerurl', {
        ShortCode: shortCode,
        ResponseType: 'Completed',
        ConfirmationURL: `${ctx.callbackBase}/c2b/confirmation`,
        ValidationURL: `${ctx.callbackBase}/c2b/validation`,
      });
      const code = String(r.ResponseCode ?? r.ResultCode ?? '0');
      return code === '0' || code === '00000000' ? { ok: true } : { ok: false, reason: String(r.ResponseDescription ?? 'Refused by M-PESA') };
    } catch (e) {
      return { ok: false, reason: `M-PESA did not register the URLs: ${(e as Error).message}` };
    }
  }
}

/** The paybill / till that collects (C2B); the B2C short code unless the connection names another. */
export function c2bShortCode(ctx: { connection: { shortCode: string | null; settings: unknown } }): string | null {
  const s = ctx.connection.settings as { c2bShortCode?: string } | null;
  return s?.c2bShortCode || ctx.connection.shortCode || null;
}
