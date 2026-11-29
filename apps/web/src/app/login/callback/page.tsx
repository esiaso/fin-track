'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { session } from '@/lib/session';
import { Logo } from '@/components/layout/logo';

// Return leg of SynergyOne single sign-on: the identity service sends the access token in the URL fragment
// (#access_token=…), which never reaches a server log. The fragment is cleared before moving on.
export default function SsoCallback() {
  const router = useRouter();
  const [error, setError] = useState('');
  useEffect(() => {
    const h = new URLSearchParams(window.location.hash.slice(1));
    const token = h.get('access_token');
    window.history.replaceState(null, '', window.location.pathname);
    if (!token) { setError(h.get('error_description') ?? h.get('error') ?? 'Sign-in did not return a token.'); return; }
    session.setToken(token);
    session.setCompanyId(null);
    let next = '/';
    try { next = sessionStorage.getItem('fintrack.next') ?? '/'; sessionStorage.removeItem('fintrack.next'); } catch { /* ignore */ }
    router.replace(next.startsWith('/') && !next.startsWith('//') ? next : '/');
  }, [router]);
  return (
    <div className="grid min-h-screen place-items-center bg-canvas p-4 dark:bg-canvas-dark">
      <div className="card flex flex-col items-center gap-4 p-8 text-center">
        <Logo />
        {error ? <><p className="text-sm text-red">{error}</p><a className="text-sm font-medium text-primary" href="/login">Back to sign-in</a></> : <p className="text-sm">Signing you in…</p>}
      </div>
    </div>
  );
}
