'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PASSWORD_RULE, passwordProblems } from '@fintrack/shared';
import { api } from '@/lib/api';
import { getSsoConfig } from '@/lib/sso';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';

interface Me { user: { id: string; email: string | null; username?: string | null; displayName?: string }; session: { method: 'SSO' | 'PASSWORD' } | null; hasPassword: boolean }
const EMPTY = { current: '', next: '', again: '' };

/** The signed-in person's own account: how they sign in, and their password. */
export default function AccountPage() {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: () => api<Me>('/auth/me') });
  const config = useQuery({ queryKey: ['auth-config'], queryFn: getSsoConfig });
  const [f, setF] = useState(EMPTY);
  const set = (k: keyof typeof EMPTY) => (e: React.ChangeEvent<HTMLInputElement>) => { setF({ ...f, [k]: e.target.value }); save.reset(); };
  const save = useMutation({
    mutationFn: () => api('/auth/password', { method: 'POST', body: JSON.stringify({ newPassword: f.next, ...(me.data?.hasPassword ? { currentPassword: f.current } : {}) }) }),
    onSuccess: () => { setF(EMPTY); qc.invalidateQueries({ queryKey: ['me'] }); },
  });
  const d = me.data;
  const problem = f.next ? passwordProblems(f.next, d?.user)[0] ?? (f.again && f.again !== f.next ? 'The two passwords are not the same.' : '') : '';
  const err = me.error ?? save.error;
  return (
    <>
      <PageTitle title="My account" crumbs={[{ label: 'My account' }]} />
      {err ? <div className="mb-4 max-w-xl"><ErrorNotice error={err} /></div> : null}
      {d && (
        <Card className="max-w-xl">
          <CardHeader title={d.user.displayName ?? 'Signed in'} subtitle={[d.user.email, d.user.username && `username ${d.user.username}`].filter(Boolean).join(' · ')} />
          <CardBody>
            {!config.data ? null : !config.data.passwordLogin ? (
              <p className="text-sm">You sign in with SynergyOne ID. Password sign-in is switched off on this server.</p>
            ) : (
              <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
                <h4 className="font-medium text-dark dark:text-white">{d.hasPassword ? 'Change your password' : 'Set a FinTrack password'}</h4>
                {!d.hasPassword && <p className="text-sm">With a password you can sign in even when SynergyOne ID is not available. Set it within 15 minutes of signing in.</p>}
                <input type="hidden" name="username" autoComplete="username" value={d.user.username ?? d.user.email ?? ''} readOnly />
                {d.hasPassword && <div><label className="label" htmlFor="pw-current">Current password</label><input id="pw-current" className="input" type="password" autoComplete="current-password" value={f.current} onChange={set('current')} /></div>}
                <div><label className="label" htmlFor="pw-new">New password</label><input id="pw-new" className="input" type="password" autoComplete="new-password" aria-describedby="pw-rule" value={f.next} onChange={set('next')} /><p id="pw-rule" className="mt-1.5 text-xs">{PASSWORD_RULE}</p></div>
                <div><label className="label" htmlFor="pw-again">New password again</label><input id="pw-again" className="input" type="password" autoComplete="new-password" value={f.again} onChange={set('again')} /></div>
                {problem && <p className="text-sm text-red">{problem}</p>}
                {save.isSuccess && <p role="status" className="text-sm text-green">Password saved. Your other sessions have been signed out.</p>}
                <Button type="submit" disabled={!f.next || f.again !== f.next || !!problem || (d.hasPassword && !f.current) || save.isPending}>Save password</Button>
              </form>
            )}
          </CardBody>
        </Card>
      )}
    </>
  );
}
