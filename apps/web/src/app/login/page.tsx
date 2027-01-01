'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { BadgeCheck, HandCoins, KeyRound, LogIn, Scale } from 'lucide-react';
import { session } from '@/lib/session';
import { getSsoConfig, SsoConfig, startSignIn } from '@/lib/sso';
import { Button } from '@/components/ui/button';
import { SynergyOneWordmark } from '@/components/layout/logo';
import { Alert, PasswordForm } from './password-form';

// The suite's shared sign-in layout (the same card as SupplyTrack), in FinTrack's colours. The API says which ways to
// sign in are on: SynergyOne single sign-on, username and password, or both. Outside production a seeded token can
// also be pasted.

const HIGHLIGHTS = [
  { icon: Scale, text: 'Ledger, budgets and cash in one set of books' },
  { icon: HandCoins, text: 'Payables, claims, payroll and doctors’ fees, matched' },
  { icon: BadgeCheck, text: 'Maker-checker approvals and a full audit trail' },
];

export default function LoginPage() {
  const router = useRouter();
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const [next, setNext] = useState('/');
  const [config, setConfig] = useState<SsoConfig | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const n = p.get('next');
    if (n && n.startsWith('/') && !n.startsWith('//')) setNext(n);
    setExpired(p.get('reason') === 'expired');
    getSsoConfig().then(setConfig).catch(() => {
      setConfig({ enabled: false, directTokens: false, passwordLogin: true });
      setError('FinTrack cannot be reached. Check your connection and try again.');
    });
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

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#EEF2F7] p-4 dark:bg-canvas-dark sm:p-8">
      <div className="grid w-full max-w-[1080px] overflow-hidden rounded-[32px] border border-[#E2E8F0] bg-white shadow-card dark:border-stroke-dark dark:bg-surface-dark dark:shadow-none md:grid-cols-2">
        <section className="flex min-w-0 flex-col justify-center p-6 sm:p-12 md:p-10 lg:p-14">
          <div className="mb-8 flex items-center gap-3 sm:mb-10">
            <img src="/brand/fintrack-icon.png" alt="" width={56} height={52} className="h-[52px] w-14 shrink-0 object-contain" />
            <div>
              <div className="font-display text-[28px] font-bold leading-[1.1] tracking-tight"><span className="text-navy dark:text-white">Fin</span><span className="text-primary">Track</span></div>
              <div className="mt-0.5 whitespace-nowrap text-[13px] font-medium text-dark-4 dark:text-dark-6">Part of the <SynergyOneWordmark /> Suite</div>
            </div>
          </div>
          <h1 className="text-[28px] font-bold leading-tight tracking-tight lg:text-[34px]">Sign in to FinTrack</h1>
          <p className="mb-8 mt-2 text-base text-dark-5 dark:text-dark-6">Financial Management &amp; Transactions System</p>

          <div className="space-y-4">
            {expired && !error && <Alert tone="info">Your session has ended. Please sign in again.</Alert>}
            {error && <Alert tone="error">{error}</Alert>}
            <div>
              <Button size="lg" className="h-11 w-full text-[15px]" disabled={!config?.enabled || busy} onClick={sso}><LogIn size={18} /> Sign in with SynergyOne ID</Button>
              {config && !config.enabled && !error && (
                <p className="mt-2 text-center text-xs text-dark-5 dark:text-dark-6">{config.issuer ? 'SynergyOne ID cannot be reached right now. Try again shortly.' : 'SynergyOne ID is not connected to this server yet.'}</p>
              )}
            </div>
            {config?.passwordLogin && (
              <>
                <div className="flex items-center gap-3 text-xs text-dark-5 dark:text-dark-6">
                  <span className="h-px flex-1 bg-stroke dark:bg-stroke-dark" />or use your FinTrack password<span className="h-px flex-1 bg-stroke dark:bg-stroke-dark" />
                </div>
                <PasswordForm onSignedIn={() => router.replace(next)} />
              </>
            )}
            {config?.directTokens && <TokenForm onSignedIn={() => router.replace(next)} />}
          </div>

          <footer className="mt-10 flex items-center gap-3 border-t border-stroke pt-6 text-xs text-dark-5 dark:border-stroke-dark dark:text-dark-6 md:mt-12">
            Developed by
            {/* The corporate logo is supplied on white: keep it on a white tile in dark mode too. */}
            <span className="rounded-xl bg-white p-1.5"><img src="/brand/synergy-informatics.png" alt="Synergy Informatics Limited" width={124} height={34} className="h-[34px] w-auto" /></span>
          </footer>
        </section>

        <aside
          className="relative m-3 hidden flex-col justify-between gap-10 overflow-hidden rounded-3xl p-10 text-white md:flex lg:p-12"
          style={{ background: 'radial-gradient(120% 80% at 100% 0%, rgba(190,24,93,0.55) 0%, rgba(190,24,93,0) 55%), linear-gradient(155deg, #0B65B9 0%, #16345B 70%, #0E2340 100%)' }}
        >
          <div aria-hidden="true" className="pointer-events-none absolute -right-40 -top-[140px] h-[420px] w-[420px] rounded-full border border-white/20" />
          <div aria-hidden="true" className="pointer-events-none absolute -bottom-[120px] -left-[120px] h-[300px] w-[300px] rounded-full border border-white/20 bg-white/[0.06]" />
          <div className="relative flex items-center gap-3 self-start rounded-3xl bg-white py-2 pl-2.5 pr-4 shadow-[0_6px_20px_rgba(7,12,22,0.25)]">
            <img src="/brand/synergyone-suite.svg" alt="" width={70} height={44} className="h-11 w-[70px]" />
            <div className="leading-tight">
              <div className="font-display text-lg font-bold"><span className="text-navy">Synergy</span><span className="text-suite">One</span></div>
              <div className="whitespace-nowrap text-[9px] font-semibold uppercase tracking-[0.2em] text-dark-4">Application Suite</div>
            </div>
          </div>
          <div className="relative">
            <h2 className="mb-3 max-w-[400px] text-[28px] font-bold leading-[1.2] tracking-tight text-white lg:text-[34px]">Every Shilling. Every Posting. In Balance.</h2>
            <p className="mb-8 max-w-[400px] text-base text-white/80">The financial system of record for the whole hospital.</p>
            <ul className="space-y-3.5">
              {HIGHLIGHTS.map((h) => (
                <li key={h.text} className="flex items-center gap-3 text-sm text-white/90">
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-2xl bg-primary/40 text-[#FBCFE8]"><h.icon size={18} /></span>
                  {h.text}
                </li>
              ))}
            </ul>
          </div>
          <p className="relative font-display text-[13px] font-semibold text-white/70">Connected Solutions. Smarter Operations.</p>
        </aside>
      </div>
    </main>
  );
}

/** Development and UAT only: the API says when tokens it did not issue at sign-in are accepted. */
function TokenForm({ onSignedIn }: { onSignedIn: () => void }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const useToken = () => {
    const claims = parseClaims(token);
    if (!claims) return setError('That is not a valid token.');
    if (claims.exp && claims.exp * 1000 < Date.now()) return setError('That token has expired.');
    session.setToken(token);
    session.setCompanyId(null);
    onSignedIn();
  };
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-center text-xs font-medium text-dark-5 hover:text-primary dark:text-dark-6">Development sign-in</summary>
      <div className="mt-3 space-y-3">
        {error && <Alert tone="error">{error}</Alert>}
        <label className="label" htmlFor="token">Access token</label>
        <textarea id="token" className="input min-h-[80px] font-mono text-xs" placeholder="eyJhbGciOi… (printed by prisma db seed)" value={token} onChange={(e) => { setToken(e.target.value.trim()); setError(''); }} />
        <Button variant="outline" className="w-full" disabled={!token} onClick={useToken}><KeyRound size={16} /> Sign in with token</Button>
      </div>
    </details>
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
