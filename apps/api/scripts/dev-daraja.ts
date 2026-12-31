import { randomBytes } from 'crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';

/**
 * A stand-in for Safaricom's Daraja API, for development, CI and tests (A-BANK-08). It answers the calls FinTrack
 * makes (OAuth token, B2C payment request, C2B URL registration) and, like the real sandbox, posts B2C results to the
 * ResultURL a moment later. It also has Daraja's C2B simulate call, which posts a paybill confirmation to the
 * registered URL. Never use it in production.
 *
 *   pnpm --filter @fintrack/api dev:daraja        # http://localhost:4600, consumer key "dev-key" / secret "dev-secret"
 *
 * then run the API with DARAJA_BASE_URL=http://localhost:4600 PUBLIC_API_URL=http://localhost:4000/api/v1.
 *
 * Simulation rules for B2C: a number ending 0000 fails (not an M-PESA customer); one ending 9999 never gets a result
 * (as when a callback is lost); every other request is paid.
 */

export interface B2cRequest {
  OriginatorConversationID: string;
  InitiatorName: string;
  SecurityCredential: string;
  CommandID: string;
  Amount: number;
  PartyA: string;
  PartyB: string;
  Remarks: string;
  QueueTimeOutURL: string;
  ResultURL: string;
  Occasion?: string;
  /** Set by the double. */
  ConversationID: string;
}

export interface DevDaraja {
  url: string;
  server: Server;
  b2c: B2cRequest[];
  registrations: { ShortCode: string; ConfirmationURL: string; ValidationURL: string }[];
  /** The result Daraja would post for a request. */
  resultFor(r: B2cRequest, ok?: boolean): Record<string, unknown>;
  close(): Promise<void>;
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

const eat = (fmt: 'daraja' | 'completed') => {
  const t = new Date(Date.now() + 3 * 3600_000).toISOString();
  return fmt === 'daraja' ? t.replace(/[-:T]/g, '').slice(0, 14) : `${t.slice(8, 10)}.${t.slice(5, 7)}.${t.slice(0, 4)} ${t.slice(11, 19)}`;
};

export async function startDevDaraja(opts: { port?: number; host?: string; consumerKey?: string; consumerSecret?: string; autoCallback?: boolean; callbackDelayMs?: number } = {}): Promise<DevDaraja> {
  const key = opts.consumerKey ?? 'dev-key';
  const secret = opts.consumerSecret ?? 'dev-secret';
  const tokens = new Set<string>();
  const b2c: B2cRequest[] = [];
  const registrations: DevDaraja['registrations'] = [];

  const resultFor = (r: B2cRequest, ok = !r.PartyB.endsWith('0000')): Record<string, unknown> => {
    const receipt = `S${randomBytes(5).toString('hex').toUpperCase()}`;
    return ok
      ? {
          Result: {
            ResultType: 0, ResultCode: 0, ResultDesc: 'The service request is processed successfully.', OriginatorConversationID: r.OriginatorConversationID, ConversationID: r.ConversationID, TransactionID: receipt,
            ResultParameters: { ResultParameter: [
              { Key: 'TransactionAmount', Value: r.Amount }, { Key: 'TransactionReceipt', Value: receipt }, { Key: 'ReceiverPartyPublicName', Value: `${r.PartyB} - Test Payee` },
              { Key: 'TransactionCompletedDateTime', Value: eat('completed') }, { Key: 'B2CUtilityAccountAvailableFunds', Value: 1000000 },
            ] },
          },
        }
      : { Result: { ResultType: 0, ResultCode: 2040, ResultDesc: 'The receiver is not a registered M-PESA customer.', OriginatorConversationID: r.OriginatorConversationID, ConversationID: r.ConversationID, TransactionID: `S${randomBytes(5).toString('hex').toUpperCase()}` } };
  };

  const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch((e) => console.error(`dev-daraja: callback to ${url} failed: ${e.message}`));
  const authorised = (req: IncomingMessage) => tokens.has((req.headers.authorization ?? '').replace(/^Bearer /, ''));

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/oauth/v1/generate') {
        const basic = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString('utf8');
        if (basic !== `${key}:${secret}`) return send(res, 400, { errorCode: '400.008.01', errorMessage: 'Invalid Authentication passed' });
        const t = randomBytes(16).toString('hex');
        tokens.add(t);
        return send(res, 200, { access_token: t, expires_in: '3599' });
      }
      if (req.method === 'POST' && url.pathname === '/mpesa/b2c/v3/paymentrequest') {
        if (!authorised(req)) return send(res, 401, { errorCode: '404.001.03', errorMessage: 'Invalid Access Token' });
        const b = (await readJson(req)) as unknown as B2cRequest;
        for (const k of ['OriginatorConversationID', 'InitiatorName', 'SecurityCredential', 'CommandID', 'Amount', 'PartyA', 'PartyB', 'ResultURL', 'QueueTimeOutURL'] as const) {
          if (b[k] === undefined || b[k] === '') return send(res, 400, { errorCode: '400.002.02', errorMessage: `Bad Request - Invalid ${k}` });
        }
        if (!Number.isInteger(b.Amount) || b.Amount <= 0) return send(res, 400, { errorCode: '400.002.02', errorMessage: 'Bad Request - Invalid Amount' });
        const r = { ...b, ConversationID: `AG_${eat('daraja')}_${randomBytes(6).toString('hex')}` };
        b2c.push(r);
        if (opts.autoCallback !== false && !r.PartyB.endsWith('9999')) setTimeout(() => post(r.ResultURL, resultFor(r)), opts.callbackDelayMs ?? 1500);
        return send(res, 200, { ConversationID: r.ConversationID, OriginatorConversationID: r.OriginatorConversationID, ResponseCode: '0', ResponseDescription: 'Accept the service request successfully.' });
      }
      if (req.method === 'POST' && url.pathname === '/mpesa/c2b/v1/registerurl') {
        if (!authorised(req)) return send(res, 401, { errorCode: '404.001.03', errorMessage: 'Invalid Access Token' });
        const b = (await readJson(req)) as { ShortCode: string; ConfirmationURL: string; ValidationURL: string };
        registrations.push({ ShortCode: String(b.ShortCode), ConfirmationURL: b.ConfirmationURL, ValidationURL: b.ValidationURL });
        return send(res, 200, { OriginatorCoversationID: randomBytes(6).toString('hex'), ResponseCode: '0', ResponseDescription: 'Success' });
      }
      if (req.method === 'POST' && url.pathname === '/mpesa/c2b/v1/simulate') {
        if (!authorised(req)) return send(res, 401, { errorCode: '404.001.03', errorMessage: 'Invalid Access Token' });
        const b = (await readJson(req)) as { ShortCode: string; Amount: number; Msisdn: string; BillRefNumber?: string };
        const reg = [...registrations].reverse().find((r) => r.ShortCode === String(b.ShortCode));
        if (!reg) return send(res, 400, { errorCode: '400.002.02', errorMessage: 'No URLs registered for this short code' });
        const transId = `S${randomBytes(5).toString('hex').toUpperCase()}`;
        await post(reg.ConfirmationURL, { TransactionType: 'Pay Bill', TransID: transId, TransTime: eat('daraja'), TransAmount: String(b.Amount), BusinessShortCode: String(b.ShortCode), BillRefNumber: b.BillRefNumber ?? '', InvoiceNumber: '', OrgAccountBalance: '', ThirdPartyTransID: '', MSISDN: String(b.Msisdn), FirstName: 'Test', MiddleName: '', LastName: 'Payer' });
        return send(res, 200, { OriginatorCoversationID: transId, ResponseCode: '0', ResponseDescription: 'Accept the service request successfully.' });
      }
      send(res, 404, { errorCode: '404.001.01', errorMessage: 'Resource not found' });
    } catch (e) {
      send(res, 500, { errorCode: '500.001.1001', errorMessage: e instanceof Error ? e.message : 'error' });
    }
  });

  await new Promise<void>((ok) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', ok));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;
  return {
    url: `http://${opts.host === '0.0.0.0' ? 'localhost' : opts.host ?? '127.0.0.1'}:${port}`,
    server, b2c, registrations, resultFor,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

if (require.main === module) {
  startDevDaraja({ port: Number(process.env.DEV_DARAJA_PORT ?? 4600), host: process.env.DEV_DARAJA_HOST ?? 'localhost', consumerKey: process.env.DEV_DARAJA_KEY, consumerSecret: process.env.DEV_DARAJA_SECRET })
    .then((x) => console.log(`Development Daraja at ${x.url} (consumer key "${process.env.DEV_DARAJA_KEY ?? 'dev-key'}"). Never use in production.`))
    .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
