'use client';

import { api } from './api';
import { session } from './session';

/**
 * SynergyOne single sign-on from the browser: the authorization-code flow with PKCE (RFC 7636), a state value
 * against forged callbacks and a nonce bound into the ID token. The browser only ever navigates to the identity
 * provider; the code is exchanged by the FinTrack API, which then opens a FinTrack session.
 */

export interface SsoConfig {
  enabled: boolean;
  directTokens: boolean;
  passwordLogin: boolean;
  issuer?: string;
  clientId?: string;
  scopes?: string;
  authorizationEndpoint?: string | null;
  endSessionEndpoint?: string | null;
}

const PENDING = 'fintrack.sso.pending';
const END_SESSION = 'fintrack.sso.endSession';

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const challengeFor = async (verifier: string) => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
export const callbackUrl = () => `${window.location.origin}/login/callback`;
const safeNext = (n: string | null | undefined) => (n && n.startsWith('/') && !n.startsWith('//') ? n : '/');

export const getSsoConfig = () => api<SsoConfig>('/auth/config');

/** Sends the browser to the identity provider. */
export async function startSignIn(config: SsoConfig, next: string) {
  if (!config.enabled || !config.authorizationEndpoint || !config.clientId) throw new Error('Single sign-on is not available.');
  const verifier = random(48);
  const pending = { state: random(), nonce: random(), verifier, next: safeNext(next), redirectUri: callbackUrl(), endSession: config.endSessionEndpoint ?? null, clientId: config.clientId };
  sessionStorage.setItem(PENDING, JSON.stringify(pending));
  const u = new URL(config.authorizationEndpoint);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: pending.redirectUri,
    scope: config.scopes ?? 'openid email profile',
    state: pending.state,
    nonce: pending.nonce,
    code_challenge: await challengeFor(verifier),
    code_challenge_method: 'S256',
  }).toString();
  window.location.assign(u.toString());
}

/** Handles the return from the identity provider. Returns where to go next. */
export async function completeSignIn(params: URLSearchParams): Promise<string> {
  const raw = sessionStorage.getItem(PENDING);
  sessionStorage.removeItem(PENDING);
  const error = params.get('error');
  if (error) throw new Error(params.get('error_description') ?? (error === 'access_denied' ? 'Sign-in was cancelled.' : `Sign-in failed (${error}).`));
  const p = raw ? (JSON.parse(raw) as { state: string; nonce: string; verifier: string; next: string; redirectUri: string; endSession: string | null; clientId: string }) : null;
  const code = params.get('code');
  if (!p || !code || params.get('state') !== p.state) throw new Error('This sign-in link is not valid any more. Start again.');
  session.setToken(null); // a stale token must not turn a refused sign-in into a 'session ended' redirect
  const r = await api<{ token: string; expiresAt: string }>('/auth/session', { method: 'POST', body: JSON.stringify({ code, codeVerifier: p.verifier, redirectUri: p.redirectUri, nonce: p.nonce }) });
  session.setToken(r.token);
  session.setCompanyId(null);
  try {
    localStorage.setItem(END_SESSION, JSON.stringify({ url: p.endSession, clientId: p.clientId }));
  } catch { /* ignore */ }
  return safeNext(p.next);
}

/** Username (or email) and password. A temporary password opens no session until a new one is sent with it. */
export async function signInWithPassword(input: { username: string; password: string; newPassword?: string }): Promise<{ passwordChangeRequired?: boolean }> {
  session.setToken(null);
  const r = await api<{ token?: string; passwordChangeRequired?: boolean }>('/auth/password-session', { method: 'POST', body: JSON.stringify(input) });
  if (!r.token) return { passwordChangeRequired: true };
  session.setToken(r.token);
  session.setCompanyId(null);
  try {
    localStorage.removeItem(END_SESSION); // signing out of this session has nothing to end at the provider
  } catch { /* ignore */ }
  return {};
}

/** Ends the FinTrack session, then the provider's, and comes back to the sign-in page. */
export async function signOutEverywhere() {
  const token = session.token();
  let end: { url: string | null; clientId: string } | null = null;
  try {
    end = JSON.parse(localStorage.getItem(END_SESSION) ?? 'null');
    localStorage.removeItem(END_SESSION);
  } catch { /* ignore */ }
  if (token) await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
  session.setToken(null);
  if (end?.url && session.wasSso(token)) {
    const u = new URL(end.url);
    u.searchParams.set('client_id', end.clientId);
    u.searchParams.set('post_logout_redirect_uri', `${window.location.origin}/login`);
    window.location.assign(u.toString());
  } else {
    window.location.assign('/login');
  }
}
