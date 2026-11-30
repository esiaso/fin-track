'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, KeyRound, ShieldCheck } from 'lucide-react';
import { session } from '@/lib/session';
import { getSsoConfig, SsoConfig, startSignIn } from '@/lib/sso';
import { Button } from '@/components/ui/button';
import { Logo, SynergyOneWordmark, Wordmark } from '@/components/layout/logo';
import { ThemeToggle } from '@/components/layout/theme-toggle';

// SynergyOne single sign-on (OpenID Connect). The API says whether it is configured; sign-in goes to the identity
// provider and comes back to /login/callback. Outside production a seeded token can also be pasted.

const SUITE = ['CliniTrack', 'SupplyTrack', 'LabTrack', 'PeopleTrack', 'RadTrack', 'FinTrack', 'PharmTrack', 'OncoTrack'];

export default function LoginPage() {
  const router = useRouter();
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [next, setNext] = useState('/');
  const [config, setConfig] = useState<SsoConfig | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const n = p.get('next');
    if (n && n.startsWith('/') && !n.startsWith('//')) setNext(n);
    if (p.get('reason') === 'expired') setError('Your session has ended. Sign in again.');
    getSsoConfig().then(setConfig).catch(() => setConfig({ enabled: false, directTokens: false }));
  }, []);

  const sso = async () => {
    if (!config) return;
    setBusy(true);
    try {
      await startSignIn(config, next);
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : 'Sign-in could not start.');
    }
  };
  const enabled = !!config?.enabled;

  const useToken = () => {
    const claims = parseClaims(token);
    if (!claims) return setError('That is not a valid token.');
    if (claims.exp && claims.exp * 1000 < Date.now()) return setError('That token has expired.');
    session.setToken(token);
    session.setCompanyId(null);
    router.replace(next);
  };

  return (
    <div className="flex min-h-screen bg-canvas dark:bg-canvas-dark">
      {/* Suite panel */}
      <aside className="relative hidden w-[46%] max-w-[680px] flex-col justify-between overflow-hidden bg-gradient-to-br from-navy via-navy-2 to-suite p-12 text-white lg:flex">
        <div aria-hidden="true" className="pointer-events-none absolute -right-40 -top-40 h-[520px] w-[520px] rounded-full border-[28px] border-white/5" />
        <div aria-hidden="true" className="pointer-events-none absolute -bottom-48 -left-32 h-[460px] w-[460px] rounded-full bg-suite/30 blur-3xl" />
        <div className="relative">
          <div className="inline-flex rounded-2xl bg-white px-5 py-4 shadow-float">
            <img src="/brand/synergyone-suite.png" alt="SynergyOne Application Suite" width={190} height={92} className="h-[92px] w-auto" />
          </div>
          <h2 className="mt-8 text-4xl font-bold leading-tight text-white"><SynergyOneWordmark invert /> Application Suite</h2>
          <p className="mt-3 font-display text-lg italic text-white/85">Connected Solutions. Smarter Operations.</p>
          <p className="mt-6 max-w-md text-sm leading-relaxed text-white/75">
            One sign-in for every SynergyOne application. FinTrack keeps the hospital&apos;s books: ledger, payables, receivables and claims,
            payroll liabilities, doctors&apos; fees, budgets and cash.
          </p>
        </div>
        <ul className="relative flex flex-wrap gap-2">
          {SUITE.map((s) => (
            <li key={s} className={`rounded-full px-3 py-1 text-xs font-medium ${s === 'FinTrack' ? 'bg-primary text-white' : 'bg-white/10 text-white/80'}`}>{s}</li>
          ))}
        </ul>
      </aside>

      {/* Sign-in */}
      <main className="flex flex-1 flex-col px-4 py-6 sm:px-8">
        <div className="flex items-center justify-between">
          <span className="lg:hidden"><Logo /></span>
          <span className="hidden lg:block" />
          <ThemeToggle />
        </div>
        <div className="mx-auto flex w-full max-w-[440px] flex-1 flex-col justify-center py-10">
          <div className="mb-8 hidden items-center gap-4 lg:flex">
            <img src="/brand/fintrack-icon.png" alt="" width={64} height={59} className="h-[59px] w-16" />
            <Wordmark size="lg" />
          </div>
          <h1 className="text-2xl font-bold">Sign in</h1>
          <p className="mt-1.5 text-sm">Use your SynergyOne account. Access follows the roles your administrator assigned.</p>

          {error && <div role="alert" className="mt-5 rounded-lg bg-red-soft px-4 py-3 text-sm text-red">{error}</div>}

          <Button size="lg" className="mt-6 w-full" disabled={!enabled || busy} onClick={sso}>
            <ShieldCheck size={18} /> Continue with SynergyOne ID <ArrowRight size={18} className="ml-auto" />
          </Button>
          {config && !enabled && <p className="mt-2 text-xs">{config.issuer ? 'The SynergyOne sign-in service cannot be reached. Try again shortly.' : 'Single sign-on is not configured on this server (OIDC_ISSUER and OIDC_CLIENT_ID on the API).'}</p>}

          {config?.directTokens && (
            <>
              <div className="my-7 flex items-center gap-3 text-xs uppercase tracking-wider text-dark-6">
                <span className="h-px flex-1 bg-stroke dark:bg-stroke-dark" />Development sign-in<span className="h-px flex-1 bg-stroke dark:bg-stroke-dark" />
              </div>
              <label className="label" htmlFor="token">Access token</label>
              <textarea id="token" className="input min-h-[96px] font-mono text-xs" placeholder="eyJhbGciOi… (printed by prisma db seed)" value={token}
                onChange={(e) => { setToken(e.target.value.trim()); setError(''); }} />
              <Button variant="outline" size="lg" className="mt-3 w-full" disabled={!token} onClick={useToken}><KeyRound size={18} /> Sign in with token</Button>
            </>
          )}
          <div className="mt-10 flex items-center gap-3 rounded-xl border border-stroke bg-white p-3 dark:border-stroke-dark dark:bg-surface-dark lg:hidden">
            <span className="rounded-lg bg-white p-1"><img src="/brand/synergyone-suite.png" alt="SynergyOne Application Suite" width={88} height={43} className="h-[43px] w-auto" /></span>
            <span className="text-sm leading-snug">Part of the <SynergyOneWordmark /> Application Suite</span>
          </div>
        </div>
        <footer className="flex flex-col items-center gap-3 border-t border-stroke pt-5 text-xs dark:border-stroke-dark sm:flex-row sm:justify-between">
          <span className="flex items-center gap-3">
            <span className="rounded-md bg-white px-2 py-1 dark:bg-white/95"><img src="/brand/synergy-informatics.png" alt="Synergy Informatics" width={120} height={33} className="h-[33px] w-auto" /></span>
            <span>Healthcare &amp; Enterprise Software Solutions</span>
          </span>
          <span>© {new Date().getFullYear()} Synergy Informatics Limited</span>
        </footer>
      </main>
    </div>
  );
}

function parseClaims(t: string): { sub?: string; exp?: number } | null {
  try {
    const c = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return c && typeof c === 'object' ? c : null;
  } catch {
    return null;
  }
}
