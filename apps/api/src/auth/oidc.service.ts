import { Injectable } from '@nestjs/common';
import { createRemoteJWKSet, JWTPayload, jwtVerify } from 'jose';
import { DomainError } from '../common/errors';

/** What the identity provider publishes at /.well-known/openid-configuration (the parts FinTrack uses). */
export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
  code_challenge_methods_supported?: string[];
}

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  scopes: string;
  algorithms: string[];
}

/** Claims FinTrack reads from a verified ID token. */
export interface OidcIdentity {
  sub: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
}

export const oidcSettings = (env: NodeJS.ProcessEnv = process.env): OidcSettings | null => {
  const issuer = (env.OIDC_ISSUER ?? '').trim().replace(/\/$/, '');
  const clientId = (env.OIDC_CLIENT_ID ?? '').trim();
  if (!issuer || !clientId) return null;
  return {
    issuer,
    clientId,
    clientSecret: env.OIDC_CLIENT_SECRET || undefined,
    scopes: env.OIDC_SCOPES ?? 'openid email profile',
    // Asymmetric algorithms only: the provider's private key signs, FinTrack checks with its published keys.
    algorithms: (env.OIDC_ALGORITHMS ?? 'RS256,ES256,PS256').split(',').map((a) => a.trim()).filter((a) => /^(RS|ES|PS)(256|384|512)$|^EdDSA$/.test(a)),
  };
};

const unavailable = (why: string) => new DomainError('SSO_UNAVAILABLE', `Single sign-on is not available: ${why}`, 503);
const refused = (why: string) => new DomainError('SSO_REFUSED', why, 401);

/**
 * OpenID Connect client for the SynergyOne identity provider: discovery, the authorization-code exchange (with PKCE)
 * and ID token verification against the provider's published keys. FinTrack never sees the person's password.
 */
@Injectable()
export class OidcService {
  private discovery?: { at: number; doc: OidcDiscovery };
  private jwks?: { uri: string; set: ReturnType<typeof createRemoteJWKSet> };

  settings(): OidcSettings | null {
    return oidcSettings();
  }

  /** The provider's metadata, cached for an hour. Its issuer must be exactly the configured one. */
  async metadata(): Promise<OidcDiscovery> {
    const s = this.require();
    if (this.discovery && Date.now() - this.discovery.at < 3_600_000 && this.discovery.doc.issuer === s.issuer) return this.discovery.doc;
    let doc: OidcDiscovery;
    try {
      const res = await fetch(`${s.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      doc = (await res.json()) as OidcDiscovery;
    } catch (e) {
      throw unavailable(`the identity provider could not be reached (${e instanceof Error ? e.message : 'error'})`);
    }
    if (doc.issuer?.replace(/\/$/, '') !== s.issuer) throw unavailable('the identity provider reports a different issuer');
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) if (!doc[k]) throw unavailable(`the identity provider publishes no ${k}`);
    this.discovery = { at: Date.now(), doc };
    return doc;
  }

  /** Exchanges an authorization code (with its PKCE verifier) for tokens and returns the verified identity. */
  async exchange(code: string, codeVerifier: string, redirectUri: string, nonce: string): Promise<OidcIdentity> {
    const s = this.require();
    const meta = await this.metadata();
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier, client_id: s.clientId });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    if (s.clientSecret) {
      const methods = meta.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
      if (methods.includes('client_secret_basic')) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(s.clientId)}:${encodeURIComponent(s.clientSecret)}`).toString('base64')}`;
      else form.set('client_secret', s.clientSecret);
    }
    let body: { id_token?: string; error?: string; error_description?: string };
    let status: number;
    try {
      const res = await fetch(meta.token_endpoint, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(10_000) });
      status = res.status;
      body = (await res.json().catch(() => ({}))) as typeof body;
    } catch (e) {
      throw unavailable(`the identity provider could not be reached (${e instanceof Error ? e.message : 'error'})`);
    }
    if (status >= 400 || !body.id_token) throw refused(`The identity provider did not accept the sign-in${body.error ? ` (${body.error})` : ''}. Sign in again.`);
    return this.verifyIdToken(body.id_token, nonce);
  }

  /** Checks signature, issuer, audience, expiry and nonce of an ID token. */
  async verifyIdToken(idToken: string, nonce: string): Promise<OidcIdentity> {
    const s = this.require();
    const meta = await this.metadata();
    if (!this.jwks || this.jwks.uri !== meta.jwks_uri) this.jwks = { uri: meta.jwks_uri, set: createRemoteJWKSet(new URL(meta.jwks_uri), { timeoutDuration: 5000, cooldownDuration: 30_000 }) };
    let claims: JWTPayload & { nonce?: string; azp?: string; email?: string; email_verified?: boolean | string; name?: string; preferred_username?: string };
    try {
      ({ payload: claims } = await jwtVerify(idToken, this.jwks.set, { issuer: s.issuer, audience: s.clientId, algorithms: s.algorithms, clockTolerance: 60, requiredClaims: ['sub', 'exp', 'iat'] }));
    } catch {
      throw refused('The sign-in could not be verified. Sign in again.');
    }
    if (!nonce || claims.nonce !== nonce) throw refused('The sign-in could not be verified. Sign in again.');
    if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== s.clientId) throw refused('The sign-in was issued for another application.');
    const verified = claims.email_verified === undefined ? undefined : claims.email_verified === true || claims.email_verified === 'true';
    return { sub: claims.sub!, email: claims.email?.toLowerCase(), emailVerified: verified, name: claims.name ?? claims.preferred_username };
  }

  private require(): OidcSettings {
    const s = oidcSettings();
    if (!s) throw unavailable('it is not configured (OIDC_ISSUER and OIDC_CLIENT_ID)');
    if (!s.algorithms.length) throw unavailable('OIDC_ALGORITHMS lists no supported algorithm');
    return s;
  }
}
