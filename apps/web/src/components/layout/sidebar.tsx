'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { session } from '@/lib/session';
import { useCompany } from '@/lib/company';
import { Logo } from './logo';
import { NAV, navFor, permissionsInCompany, type NavItem } from './nav';

// Which sections the user opened or closed, remembered per browser.
const OPEN_KEY = 'fintrack.nav.open';
function readOpen(): Record<string, boolean> {
  try {
    return JSON.parse(window.localStorage.getItem(OPEN_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}
function writeOpen(v: Record<string, boolean>) {
  try {
    window.localStorage.setItem(OPEN_KEY, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}

/** The menu the signed-in user may see in the selected company. */
export function useNav() {
  const { companyId } = useCompany();
  const roles = JSON.stringify(session.claims()?.roles ?? []);
  return useMemo(() => navFor(permissionsInCompany(JSON.parse(roles), companyId), NAV), [roles, companyId]);
}

export function Sidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const pathname = usePathname();
  const nav = useNav();
  // The most specific nav entry wins, so /ar/invoices/123 highlights "Debtor invoices", not "Receivables overview".
  const matches = (href: string) => (href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(href + '/'));
  const activeHref = NAV.flatMap((g) => g.items)
    .filter((i) => !i.soon && matches(i.href))
    .reduce<string | null>((best, i) => (!best || i.href.length > best.length ? i.href : best), null);
  const activeGroup = NAV.find((g) => g.items.some((i) => i.href === activeHref))?.id;

  // Sections start closed, except the one holding the current page; the user's choices are remembered.
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => readOpen());
  useEffect(() => {
    if (activeGroup) setExpanded((e) => (e[activeGroup] ? e : { ...e, [activeGroup]: true }));
  }, [activeGroup]);
  useEffect(() => writeOpen(expanded), [expanded]);
  const toggle = (id: string) => setExpanded((e) => ({ ...e, [id]: !e[id] }));

  return (
    <>
      <div className={cn('fixed inset-0 z-40 bg-black/50 transition-opacity lg:hidden', open ? 'opacity-100' : 'pointer-events-none opacity-0')} onClick={onClose} />
      <aside
        className={cn(
          'fixed inset-y-0 left-0 z-50 flex w-[290px] flex-col border-r border-stroke bg-white transition-transform duration-200 dark:border-stroke-dark dark:bg-surface-dark lg:sticky lg:top-0 lg:h-screen lg:translate-x-0',
          open ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <div className="flex items-center justify-between px-6 py-5">
          <Link href="/" onClick={onClose}><Logo /></Link>
          <button className="rounded-md p-1 text-dark-5 lg:hidden" onClick={onClose} aria-label="Close menu"><X size={20} /></button>
        </div>
        <nav className="scrollbar-thin flex-1 overflow-y-auto px-4 pb-6" aria-label="Main">
          {nav.map((group) => {
            const items = (
              <ul className="space-y-1">
                {group.items.map((item) => <NavLink key={item.title} item={item} active={!item.soon && item.href === activeHref} onClose={onClose} />)}
              </ul>
            );
            if (group.pinned) return <div key={group.id} className="mb-3">{items}</div>;

            const isOpen = !!expanded[group.id];
            const hasActive = group.id === activeGroup;
            const GroupIcon = group.icon;
            const panelId = `nav-${group.id}`;
            return (
              <div key={group.id} className="mb-1" data-nav-group={group.id}>
                <button
                  type="button"
                  onClick={() => toggle(group.id)}
                  aria-expanded={isOpen}
                  aria-controls={panelId}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-lg px-3.5 py-2.5 text-left text-xs font-semibold uppercase tracking-wider transition hover:bg-gray-2 dark:hover:bg-white/5',
                    hasActive ? 'text-primary dark:text-white' : 'text-dark-6 hover:text-dark dark:hover:text-white',
                  )}
                >
                  <GroupIcon size={16} strokeWidth={1.75} className="shrink-0" />
                  <span className="flex-1">{group.label}</span>
                  <ChevronDown size={16} className={cn('shrink-0 transition-transform duration-200', isOpen ? 'rotate-0' : '-rotate-90')} />
                </button>
                <div id={panelId} className={cn('grid transition-[grid-template-rows,visibility] duration-200', isOpen ? 'visible grid-rows-[1fr]' : 'invisible grid-rows-[0fr]')} inert={!isOpen}>
                  <div className="overflow-hidden"><div className="pb-2 pl-3 pt-1">{items}</div></div>
                </div>
              </div>
            );
          })}
        </nav>
      </aside>
    </>
  );
}

function NavLink({ item, active, onClose }: { item: NavItem; active: boolean; onClose: () => void }) {
  const Icon = item.icon;
  const content = (
    <>
      <Icon size={20} strokeWidth={1.75} className="shrink-0" />
      <span className="flex-1">{item.title}</span>
      {item.soon && <span className="rounded-full bg-gray-2 px-2 py-0.5 text-[10px] font-semibold uppercase text-dark-5 dark:bg-white/5 dark:text-dark-6">Soon</span>}
    </>
  );
  const cls = cn(
    'flex items-center gap-3 rounded-lg px-3.5 py-2.5 text-sm font-medium transition',
    active ? 'bg-primary-soft text-primary dark:bg-white/10 dark:text-white' : 'text-dark-4 hover:bg-gray-2 hover:text-dark dark:text-dark-6 dark:hover:bg-white/5 dark:hover:text-white',
    item.soon && 'cursor-not-allowed opacity-60 hover:bg-transparent',
  );
  return (
    <li>
      {item.soon ? <span className={cls} aria-disabled="true">{content}</span> : <Link href={item.href} className={cls} onClick={onClose} aria-current={active ? 'page' : undefined}>{content}</Link>}
    </li>
  );
}
