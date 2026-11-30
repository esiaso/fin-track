'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { completeSignIn } from '@/lib/sso';
import { Logo } from '@/components/layout/logo';

// Return leg of SynergyOne single sign-on: the identity provider sends an authorization code, which the FinTrack
// API exchanges for a session. The code is removed from the address bar straight away.
export default function SsoCallback() {
  const router = useRouter();
  const [error, setError] = useState('');
  const once = useRef(false);
  useEffect(() => {
    if (once.current) return; // a code can be used only once, even when React runs effects twice
    once.current = true;
    const params = new URLSearchParams(window.location.search);
    window.history.replaceState(null, '', window.location.pathname);
    completeSignIn(params)
      .then((next) => router.replace(next))
      .catch((e) => setError(e instanceof Error ? e.message : 'Sign-in failed.'));
  }, [router]);
  return (
    <div className="grid min-h-screen place-items-center bg-canvas p-4 dark:bg-canvas-dark">
      <div className="card flex flex-col items-center gap-4 p-8 text-center">
        <Logo />
        {error ? <><p role="alert" className="max-w-sm text-sm text-red">{error}</p><a className="text-sm font-medium text-primary" href="/login">Back to sign-in</a></> : <p className="text-sm">Signing you in…</p>}
      </div>
    </div>
  );
}
