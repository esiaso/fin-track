'use client';

import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { PASSWORD_RULE, passwordProblems } from '@fintrack/shared';
import { signInWithPassword } from '@/lib/sso';
import { Button } from '@/components/ui/button';
import { FloatingInput } from '@/components/ui/floating-input';

export function Alert({ tone, children }: { tone: 'error' | 'info'; children: React.ReactNode }) {
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} className={`rounded-[10px] px-4 py-3 text-sm ${tone === 'error' ? 'bg-red-soft text-[#C81E1E] dark:text-[#FCA5A5]' : 'bg-suite-soft text-navy dark:text-[#BBDDFB]'}`}>
      {children}
    </div>
  );
}

const signInSchema = z.object({
  username: z.string().trim().min(1, 'Enter your username or email').max(254),
  password: z.string().min(1, 'Enter your password').max(200),
});
type SignInValues = z.infer<typeof signInSchema>;

/** Username and password; a temporary password leads on to choosing a new one. */
export function PasswordForm({ onSignedIn }: { onSignedIn: () => void }) {
  const [error, setError] = useState('');
  const [temporary, setTemporary] = useState<SignInValues | null>(null);
  const { register, handleSubmit, resetField, formState } = useForm<SignInValues>({ resolver: zodResolver(signInSchema), defaultValues: { username: '', password: '' } });

  if (temporary) return <NewPasswordForm credentials={temporary} onSignedIn={onSignedIn} onCancel={() => { setTemporary(null); resetField('password'); }} />;
  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={handleSubmit(async (v) => {
        setError('');
        try {
          if ((await signInWithPassword(v)).passwordChangeRequired) setTemporary(v);
          else onSignedIn();
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Sign-in failed.');
        }
      })}
    >
      {error && <Alert tone="error">{error}</Alert>}
      <FloatingInput id="username" label="Username or email" autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} error={formState.errors.username?.message} {...register('username')} />
      <FloatingInput id="password" label="Password" type="password" autoComplete="current-password" error={formState.errors.password?.message} {...register('password')} />
      <Button type="submit" size="lg" className="h-11 w-full text-[15px]" disabled={formState.isSubmitting}>{formState.isSubmitting ? 'Signing in…' : 'Sign in'}</Button>
    </form>
  );
}

function NewPasswordForm({ credentials, onSignedIn, onCancel }: { credentials: SignInValues; onSignedIn: () => void; onCancel: () => void }) {
  const [error, setError] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const problems = passwordProblems(next);
    if (problems.length) return setError(problems.join(' '));
    if (next !== again) return setError('The two passwords are not the same.');
    setError('');
    setBusy(true);
    try {
      await signInWithPassword({ ...credentials, newPassword: next });
      onSignedIn();
    } catch (x) {
      setBusy(false);
      setError(x instanceof Error ? x.message : 'Sign-in failed.');
    }
  };
  return (
    <form noValidate className="space-y-4" onSubmit={submit}>
      <Alert tone="info">That was a temporary password. Choose your own to finish signing in.</Alert>
      {error && <Alert tone="error">{error}</Alert>}
      <input type="hidden" name="username" autoComplete="username" value={credentials.username} readOnly />
      <FloatingInput id="new-password" label="New password" type="password" autoFocus autoComplete="new-password" hint={PASSWORD_RULE} value={next} onChange={(e) => setNext(e.target.value)} />
      <FloatingInput id="new-password-again" label="New password again" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
      <Button type="submit" size="lg" className="h-11 w-full text-[15px]" disabled={busy || !next || !again}>{busy ? 'Signing in…' : 'Save and sign in'}</Button>
      <Button type="button" variant="ghost" className="w-full" onClick={onCancel}>Back</Button>
    </form>
  );
}
