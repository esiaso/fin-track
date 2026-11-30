import { allowedRedirects, directTokensAllowed } from './sessions.service';
import { oidcSettings } from './oidc.service';

describe('single sign-on settings', () => {
  it('returns only to the web app callback on each allowed origin', () => {
    expect(allowedRedirects({ CORS_ORIGINS: 'https://fintrack.example/, https://fin.other.example' } as NodeJS.ProcessEnv)).toEqual(['https://fintrack.example/login/callback', 'https://fin.other.example/login/callback']);
  });
  it('accepts tokens without a session outside production, and in production only until single sign-on is configured', () => {
    expect(directTokensAllowed({ NODE_ENV: 'development', OIDC_ISSUER: 'https://idp' } as NodeJS.ProcessEnv)).toBe(true);
    expect(directTokensAllowed({ NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toBe(true);
    expect(directTokensAllowed({ NODE_ENV: 'production', OIDC_ISSUER: 'https://idp' } as NodeJS.ProcessEnv)).toBe(false);
    expect(directTokensAllowed({ NODE_ENV: 'production', OIDC_ISSUER: 'https://idp', AUTH_DIRECT_TOKENS: 'true' } as NodeJS.ProcessEnv)).toBe(true);
    expect(directTokensAllowed({ NODE_ENV: 'development', AUTH_DIRECT_TOKENS: 'false' } as NodeJS.ProcessEnv)).toBe(false);
  });
  it('reads the provider settings and keeps only asymmetric signing algorithms', () => {
    expect(oidcSettings({} as NodeJS.ProcessEnv)).toBeNull();
    expect(oidcSettings({ OIDC_ISSUER: 'https://idp.example/', OIDC_CLIENT_ID: 'fintrack-web', OIDC_ALGORITHMS: 'RS256,HS256,none,ES384' } as NodeJS.ProcessEnv)).toEqual({ issuer: 'https://idp.example', clientId: 'fintrack-web', clientSecret: undefined, scopes: 'openid email profile', algorithms: ['RS256', 'ES384'] });
  });
});
