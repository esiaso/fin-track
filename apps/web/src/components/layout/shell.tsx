'use client';

import { usePathname, useRouter } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { session } from '@/lib/session';
import { Sidebar } from './sidebar';
import { Header } from './header';
import { NAV } from './nav';
import { PageMenu } from './page-menu';

export function Shell({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const router = useRouter();
  const main = useRef<HTMLElement>(null);
  const [authed, setAuthed] = useState(false);
  // Every screen needs a signed-in user: no (or an expired) token goes to the sign-in page and comes back afterwards.
  useEffect(() => {
    if (session.isValid()) setAuthed(true);
    else router.replace(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
  }, [router, pathname]);
  const all = NAV.flatMap((g) => g.items);
  const title =
    all.find((i) => i.href === pathname)?.title ??
    all.filter((i) => i.href !== '/' && pathname.startsWith(i.href + '/')).sort((a, b) => b.href.length - a.href.length)[0]?.title ??
    'FinTrack';
  if (!authed) return <div className="min-h-screen bg-canvas dark:bg-canvas-dark" aria-busy="true" />;
  return (
    <div className="flex min-h-screen">
      <Sidebar open={open} onClose={() => setOpen(false)} />
      <div className="flex min-w-0 flex-1 flex-col">
        <Header onMenu={() => setOpen(true)} title={title} />
        <div className="flex flex-1 items-start">
          <main ref={main} className="mx-auto w-full min-w-0 max-w-screen-2xl flex-1 p-4 md:p-6 2xl:p-10"><Suspense>{children}</Suspense></main>
          <PageMenu key={pathname} mainRef={main} />
        </div>
      </div>
    </div>
  );
}
