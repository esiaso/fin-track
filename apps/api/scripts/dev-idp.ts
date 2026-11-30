import { createHash, randomBytes, randomUUID } from 'crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { exportJWK, generateKeyPair, KeyLike, SignJWT } from 'jose';

/**
 * A stand-in OpenID Connect provider for development, CI and tests, playing the part of the SynergyOne identity
 * service: discovery, keys, the authorization-code flow with PKCE, and sign-out. It signs in anyone who types an
 * email address, so it must never run in production.
 *
 *   pnpm --filter @fintrack/api dev:idp          # http://localhost:4400, client "fintrack-web"
 *
 * then run the API with OIDC_ISSUER=http://localhost:4400 OIDC_CLIENT_ID=fintrack-web.
 */

export interface DevIdentity { sub: string; email?: string; email_verified?: boolean; name?: string }
interface Pending { identity: DevIdentity; clientId: string; redirectUri: string; nonce: string; challenge: string; expires: number }

export interface DevIdp {
  issuer: string;
  clientId: string;
  server: Server;
  /** Tests: issue a code as if the person had signed in. */
  issueCode(identity: DevIdentity, o: { redirectUri: string; nonce: string; codeVerifier: string; clientId?: string }): string;
  /** Tests: sign an ID token directly (e.g. with the wrong audience or nonce). */
  signIdToken(identity: DevIdentity, o: { nonce: string; audience?: string; issuer?: string; expiresIn?: string }): Promise<string>;
  close(): Promise<void>;
}

const s256 = (v: string) => createHash('sha256').update(v).digest('base64url');
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: s256(verifier) };
};

export async function startDevIdp(opts: { port?: number; host?: string; clientId?: string; clientSecret?: string } = {}): Promise<DevIdp> {
  if (process.env.NODE_ENV === 'production') throw new Error('The development identity provider never runs in production.');
  const clientId = opts.clientId ?? 'fintrack-web';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const kid = randomUUID();
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  const codes = new Map<string, Pending>();
  let issuer = '';

  const sign = (identity: DevIdentity, o: { nonce: string; audience?: string; issuer?: string; expiresIn?: string }, key: KeyLike = privateKey) =>
    new SignJWT({ ...identity, nonce: o.nonce })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(o.issuer ?? issuer)
      .setAudience(o.audience ?? clientId)
      .setSubject(identity.sub)
      .setIssuedAt()
      .setExpirationTime(o.expiresIn ?? '5m')
      .sign(key);

  const issue = (identity: DevIdentity, p: Omit<Pending, 'identity' | 'expires'>) => {
    const code = randomBytes(24).toString('base64url');
    codes.set(code, { identity, ...p, expires: Date.now() + 60_000 });
    return code;
  };

  const send = (res: ServerResponse, status: number, body: unknown, type = 'application/json') => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const readBody = (req: IncomingMessage) => new Promise<string>((ok) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => ok(b)); });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', issuer);
    try {
      if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
        return send(res, 200, {
          issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, end_session_endpoint: `${issuer}/logout`,
          response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'], scopes_supported: ['openid', 'email', 'profile'],
        });
      }
      if (req.method === 'GET' && url.pathname === '/jwks') return send(res, 200, { keys: [jwk] });
      if (url.pathname === '/authorize') {
        const q = req.method === 'POST' ? new URLSearchParams(await readBody(req)) : url.searchParams;
        const p = { clientId: q.get('client_id') ?? '', redirectUri: q.get('redirect_uri') ?? '', nonce: q.get('nonce') ?? '', challenge: q.get('code_challenge') ?? '', state: q.get('state') ?? '' };
        if (p.clientId !== clientId || !p.redirectUri || q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !p.challenge || !p.nonce) return send(res, 400, 'Bad authorization request', 'text/plain');
        const email = (q.get('email') ?? q.get('login_hint') ?? '').trim().toLowerCase();
        if (!email) {
          const hidden = [...q.entries()].filter(([k]) => k !== 'email').map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
          return send(res, 200, `<!doctype html><meta charset="utf-8"><title>SynergyOne sign-in (development)</title><body style="font-family:sans-serif;max-width:380px;margin:80px auto"><h1 style="font-size:20px">SynergyOne sign-in</h1><p style="color:#a00">Development stand-in: anyone can sign in as any email.</p><form method="post" action="/authorize">${hidden}<label>Email <input name="email" type="email" required autofocus style="width:100%;padding:8px"></label><p><button type="submit" style="padding:8px 16px">Sign in</button></p></form></body>`, 'text/html; charset=utf-8');
        }
        const code = issue({ sub: `dev|${email}`, email, email_verified: true, name: email.split('@')[0] }, p);
        const back = new URL(p.redirectUri);
        back.searchParams.set('code', code);
        if (p.state) back.searchParams.set('state', p.state);
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (req.method === 'POST' && url.pathname === '/token') {
        const f = new URLSearchParams(await readBody(req));
        const basic = req.headers.authorization?.startsWith('Basic ') ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':').map(decodeURIComponent) : null;
        const cid = basic?.[0] ?? f.get('client_id');
        const secret = basic?.[1] ?? f.get('client_secret') ?? undefined;
        if (cid !== clientId || (opts.clientSecret && secret !== opts.clientSecret)) return send(res, 401, { error: 'invalid_client' });
        const code = f.get('code') ?? '';
        const p = codes.get(code);
        codes.delete(code); // one use only
        if (f.get('grant_type') !== 'authorization_code' || !p || p.expires < Date.now() || p.redirectUri !== f.get('redirect_uri') || p.clientId !== cid || s256(f.get('code_verifier') ?? '') !== p.challenge) return send(res, 400, { error: 'invalid_grant' });
        const id_token = await sign(p.identity, { nonce: p.nonce });
        return send(res, 200, { token_type: 'Bearer', access_token: randomBytes(24).toString('base64url'), expires_in: 300, id_token });
      }
      if (req.method === 'GET' && url.pathname === '/logout') {
        const to = url.searchParams.get('post_logout_redirect_uri');
        if (to) { res.writeHead(302, { location: to }); return res.end(); }
        return send(res, 200, 'Signed out', 'text/plain');
      }
      send(res, 404, { error: 'not_found' });
    } catch (e) {
      send(res, 500, { error: 'server_error', error_description: e instanceof Error ? e.message : 'error' });
    }
  });

  await new Promise<void>((ok) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', ok));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;
  issuer = `http://${opts.host === '0.0.0.0' ? 'localhost' : opts.host ?? '127.0.0.1'}:${port}`;
  return {
    issuer,
    clientId,
    server,
    issueCode: (identity, o) => issue(identity, { clientId: o.clientId ?? clientId, redirectUri: o.redirectUri, nonce: o.nonce, challenge: s256(o.codeVerifier) }),
    signIdToken: (identity, o) => sign(identity, o),
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

if (require.main === module) {
  startDevIdp({ port: Number(process.env.DEV_IDP_PORT ?? 4400), host: process.env.DEV_IDP_HOST ?? 'localhost', clientId: process.env.OIDC_CLIENT_ID ?? 'fintrack-web' })
    .then((idp) => console.log(`Development identity provider at ${idp.issuer} (client "${idp.clientId}"). Never use in production.`))
    .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
