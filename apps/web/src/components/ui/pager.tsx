'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';

const SIZES = [25, 50, 100];
const SIZE_KEY = 'fintrack.rows';

/** Rows per page: one choice for every list, remembered in the browser. */
function useSize() {
  const [size, setSize] = useState(() => {
    try {
      const v = Number(window.localStorage.getItem(SIZE_KEY));
      return SIZES.includes(v) ? v : SIZES[0];
    } catch {
      return SIZES[0];
    }
  });
  const save = useCallback((v: number) => {
    setSize(v);
    try {
      window.localStorage.setItem(SIZE_KEY, String(v));
    } catch {
      /* storage unavailable */
    }
  }, []);
  return [size, save] as const;
}

interface PagerState { page: number; size: number; onPage: (page: number) => void; onSize?: (size: number) => void; /** The open page is past the end; `last` is the last one. Default: onPage. */ onPastEnd?: (last: number) => void }

/** Page state for a list the API pages. Add `query` to the request, and call `reset` whenever a filter changes. */
export function usePage() {
  const [page, onPage] = useState(1);
  const [size, setSize] = useSize();
  const onSize = (v: number) => { setSize(v); onPage(1); };
  return { query: pageQuery(page, size), reset: () => onPage(1), pager: { page, size, onPage, onSize } satisfies PagerState };
}

/**
 * The same, with the page and the filters kept in the address, so coming back from a record returns to the page it was
 * opened from. Changing a filter with `set` starts again at page 1.
 */
export function useListParams() {
  const pathname = usePathname();
  const params = useSearchParams();
  const [size, setSize] = useSize();
  const page = Math.max(1, Math.floor(Number(params.get('page'))) || 1);
  const write = (patch: Record<string, string>) => {
    const next = new URLSearchParams(window.location.search);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    window.history.replaceState(null, '', next.size ? `${pathname}?${next}` : pathname);
  };
  const onPage = (p: number) => write({ page: p > 1 ? String(p) : '' });
  const onSize = (v: number) => { onPage(1); setSize(v); };
  // The address changes a moment before this page is drawn with it. While they differ, a newer value is on its way.
  const settled = (name: string) => (new URLSearchParams(window.location.search).get(name) ?? '') === (params.get(name) ?? '');
  const onPastEnd = (last: number) => { if (settled('page')) onPage(last); };
  const set = (patch: Record<string, string>) => write({ ...patch, page: '' });
  // The search box shows each letter at once, and follows the address when that changes some other way (a menu link).
  const search = params.get('search') ?? '';
  const [text, setText] = useState(search);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('search') === (search || null)) setText(search);
  }, [search]);
  return {
    get: (name: string) => params.get(name) ?? '',
    set,
    searchBox: { value: text, onChange: (e: { target: { value: string } }) => { setText(e.target.value); set({ search: e.target.value }); } },
    query: pageQuery(page, size),
    pager: { page, size, onPage, onSize, onPastEnd } satisfies PagerState,
  };
}

const pageQuery = (page: number, size: number) => `take=${size}&skip=${(page - 1) * size}`;

/** Pages a list that is already loaded in full. A new `filter` value starts again at page 1. */
export function usePagedRows<T>(all: T[] | undefined, filter = '') {
  const { pager } = usePage();
  const [seen, setSeen] = useState(filter);
  if (seen !== filter) {
    setSeen(filter);
    pager.onPage(1);
  }
  const start = (pager.page - 1) * pager.size;
  return { rows: (all ?? []).slice(start, start + pager.size), pager: { ...pager, total: all?.length ?? 0 } };
}

/** 1 … 4 [5] 6 … 12: the ends, the current page and its neighbours. A gap of one page shows that page instead. */
export function pageNumbers(page: number, pages: number): (number | null)[] {
  const keep = [...new Set([1, page - 1, page, page + 1, pages])].filter((p) => p >= 1 && p <= pages);
  return keep.flatMap((p, i) => {
    const gap = i ? p - keep[i - 1] : 1;
    return gap === 1 ? [p] : gap === 2 ? [p - 1, p] : [null, p];
  });
}

/** The page numbers under a list. Shows nothing while the list fits the smallest page. */
export function Pager({ page, size, total, onPage, onSize, onPastEnd = onPage, noun = ['row', 'rows'] }: PagerState & { total: number; noun?: [one: string, many: string] }) {
  const nav = useRef<HTMLElement>(null);
  const pages = Math.max(1, Math.ceil(total / size));
  // The list got shorter while a late page was open.
  useEffect(() => {
    if (total > 0 && page > pages) onPastEnd(pages);
  }, [total, page, pages, onPastEnd]);
  if (total <= (onSize ? SIZES[0] : size)) return null;

  const go = (p: number) => {
    onPage(p);
    // The next page is read from its first row, not from where the buttons are.
    const card = nav.current?.closest('.card');
    if (card && card.getBoundingClientRect().top < 0) card.scrollIntoView({ block: 'start' });
  };
  const box = 'grid h-8 min-w-8 place-items-center rounded-lg px-2 text-sm font-medium transition disabled:pointer-events-none disabled:opacity-40';
  const idle = 'text-dark-4 hover:bg-gray-2 hover:text-dark dark:text-dark-6 dark:hover:bg-white/5 dark:hover:text-white';
  return (
    <nav ref={nav} aria-label="Pages" className="flex flex-wrap items-center justify-between gap-3 border-t border-stroke px-6 py-4 text-sm text-dark-5 dark:border-stroke-dark dark:text-dark-6">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span>{((page - 1) * size + 1).toLocaleString('en-KE')}–{Math.min(page * size, total).toLocaleString('en-KE')} of {total.toLocaleString('en-KE')} {total === 1 ? noun[0] : noun[1]}</span>
        {onSize && (
          <label className="flex items-center gap-2">
            <select className="rounded-lg border border-stroke bg-transparent px-2 py-1 text-dark outline-none focus:border-primary dark:border-stroke-dark dark:bg-[#0B1727] dark:text-white" value={size} onChange={(e) => onSize(Number(e.target.value))} aria-label="Rows per page">
              {SIZES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            per page
          </label>
        )}
      </div>
      {pages > 1 && (
        <div className="flex items-center gap-1">
          <button type="button" className={cn(box, idle)} disabled={page <= 1} onClick={() => go(page - 1)} aria-label="Previous page"><ChevronLeft size={16} /></button>
          {pageNumbers(page, pages).map((p, i) =>
            p === null ? <span key={`gap-${i}`} className="px-1" aria-hidden="true">…</span> : (
              <button key={p} type="button" className={cn(box, p === page ? 'bg-primary text-white' : idle)} onClick={() => go(p)} aria-label={`Page ${p}`} aria-current={p === page ? 'page' : undefined}>{p}</button>
            ))}
          <button type="button" className={cn(box, idle)} disabled={page >= pages} onClick={() => go(page + 1)} aria-label="Next page"><ChevronRight size={16} /></button>
        </div>
      )}
    </nav>
  );
}
