'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowUp, ListTree, PanelRightClose, PanelRightOpen } from 'lucide-react';
import { cn } from '@/lib/utils';

interface Section { title: string; el: HTMLElement; sub: boolean }

/** Pages with fewer sections, or shorter than this many screens, need no menu. */
const MIN_SECTIONS = 2;
const MIN_SCREENS = 1.25;
/** From this width the menu has its own column; below it, tables need the room and it opens from a tab. */
const COLUMN_QUERY = '(min-width: 1440px)';
/** A section counts as "being read" once its top comes this close to the sticky header (it lands 16px below it). */
const READING_GAP = 40;

const HIDDEN_KEY = 'fintrack.pagemenu.hidden';
function readHidden() {
  try {
    return window.localStorage.getItem(HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}
function writeHidden(v: boolean) {
  try {
    window.localStorage.setItem(HIDDEN_KEY, v ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
}

/**
 * The sections now on the page, in reading order: titled cards (CardHeader marks them with data-section) and, inside
 * long tables, the rows that head a group (data-subsection).
 */
function findSections(main: HTMLElement): Section[] {
  return [...main.querySelectorAll<HTMLElement>('[data-section], [data-subsection]')].map((h) => {
    const sub = h.dataset.subsection;
    return sub === undefined ? { title: h.dataset.section ?? '', el: h.closest<HTMLElement>('.card') ?? h, sub: false } : { title: sub, el: h, sub: true };
  });
}

/** Index of the section being read. Of cards side by side, the first; at the end of the page, the lowest. */
function currentSection(sections: Section[]) {
  if (window.scrollY <= 0) return -1;
  const atEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
  const line = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--header-height') || '80', 10) + READING_GAP;
  let best = -1;
  let bestTop = -Infinity;
  sections.forEach((s, i) => {
    const top = Math.round(s.el.getBoundingClientRect().top);
    if ((atEnd || top <= line) && top > bestTop) {
      best = i;
      bestTop = top;
    }
  });
  return best;
}

/** Follows the sections of the page as data loads and panels open, and which of them is being read. */
function useSections(mainRef: RefObject<HTMLElement | null>) {
  const [sections, setSections] = useState<Section[]>([]);
  const [active, setActive] = useState(-1);
  const [long, setLong] = useState(false);
  // A section picked from the menu stays marked until the user scrolls: near the end of a page it may not reach the top.
  const picked = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const next = findSections(main);
      setSections((prev) => (prev.length === next.length && prev.every((s, i) => s.el === next[i].el && s.title === next[i].title) ? prev : next));
      // Once shown, the menu stays while the page is open, so filtering a table does not make it come and go.
      if (document.documentElement.scrollHeight > window.innerHeight * MIN_SCREENS) setLong(true);
      const at = picked.current ? next.findIndex((s) => s.el === picked.current) : -1;
      setActive(at >= 0 ? at : currentSection(next));
    };
    const schedule = () => { frame ||= requestAnimationFrame(update); };
    const release = () => { picked.current = null; };
    const mutations = new MutationObserver(schedule);
    mutations.observe(main, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-section', 'data-subsection'] });
    const size = new ResizeObserver(schedule);
    size.observe(main);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    const userInput = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;
    userInput.forEach((e) => window.addEventListener(e, release, { passive: true }));
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      mutations.disconnect();
      size.disconnect();
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      userInput.forEach((e) => window.removeEventListener(e, release));
    };
  }, [mainRef]);

  const goTo = useCallback((s: Section | null) => {
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
    picked.current = s?.el ?? null;
    if (!s) return window.scrollTo({ top: 0, behavior });
    setActive(sections.indexOf(s));
    // Keyboard and screen-reader users continue from the section, not from the menu.
    s.el.tabIndex = -1;
    s.el.style.outline = 'none';
    s.el.focus({ preventScroll: true });
    s.el.scrollIntoView({ behavior, block: 'start' });
  }, [sections]);

  return { sections, active, goTo, shown: long && sections.length >= MIN_SECTIONS };
}

function useColumnFits() {
  const [fits, setFits] = useState(() => window.matchMedia(COLUMN_QUERY).matches);
  useEffect(() => {
    const q = window.matchMedia(COLUMN_QUERY);
    const on = () => setFits(q.matches);
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  }, []);
  return fits;
}

/**
 * "On this page": the sections of a long page, on the right, so people jump instead of scrolling. It builds itself from
 * the page's CardHeader titles, so pages need no code for it; a long grouped table can add data-subsection to its group rows. Mount it with a key per page.
 */
export function PageMenu({ mainRef }: { mainRef: RefObject<HTMLElement | null> }) {
  const { sections, active, goTo, shown } = useSections(mainRef);
  const columnFits = useColumnFits();
  const [hidden, setHidden] = useState(readHidden);
  const [open, setOpen] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const tab = useRef<HTMLButtonElement>(null);
  const asColumn = columnFits && !hidden;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      tab.current?.focus();
    };
    const onDown = (e: PointerEvent) => { if (!popup.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  if (!shown) return null;

  const hide = (v: boolean) => {
    setHidden(v);
    writeHidden(v);
    setOpen(false);
  };
  const pick = (s: Section | null) => {
    setOpen(false);
    goTo(s);
  };
  const list = <SectionList sections={sections} active={active} onPick={pick} />;
  const heading = 'text-xs font-semibold uppercase tracking-wider text-dark-5 dark:text-dark-6';
  const iconButton = 'grid h-7 w-7 place-items-center rounded-md text-dark-5 hover:bg-gray-2 hover:text-dark dark:text-dark-6 dark:hover:bg-white/5 dark:hover:text-white';

  if (asColumn) {
    return (
      <nav aria-label="On this page" className="scrollbar-thin sticky top-[var(--header-height,5rem)] max-h-[calc(100vh-var(--header-height,5rem))] w-[200px] shrink-0 overflow-y-auto py-6 pr-5 print:hidden 2xl:w-[220px]">
        <div className="mb-2 flex items-center justify-between pl-3">
          <span className={heading}>On this page</span>
          <button type="button" className={iconButton} onClick={() => hide(true)} aria-label="Hide page menu" title="Hide page menu"><PanelRightClose size={16} /></button>
        </div>
        {list}
      </nav>
    );
  }
  return (
    <div ref={popup} className="print:hidden">
      {/* As wide as the page margin, so it never covers figures. */}
      <button
        ref={tab}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="fixed right-0 top-1/2 z-20 flex w-6 -translate-y-1/2 flex-col items-center gap-2 rounded-l-lg bg-primary py-3 text-white shadow-float"
      >
        <ListTree size={14} />
        <span className="text-[11px] font-semibold leading-none [writing-mode:vertical-rl]">On this page</span>
      </button>
      {open && (
        <nav aria-label="On this page" className="scrollbar-thin fixed right-8 top-1/2 z-30 max-h-[70vh] w-[260px] max-w-[calc(100vw-3rem)] -translate-y-1/2 overflow-y-auto rounded-card border border-stroke bg-white p-4 shadow-float dark:border-stroke-dark dark:bg-surface-dark">
          <div className="mb-2 flex h-7 items-center justify-between pl-3">
            <span className={heading}>On this page</span>
            {columnFits && <button type="button" className={iconButton} onClick={() => hide(false)} aria-label="Keep page menu open" title="Keep page menu open"><PanelRightOpen size={16} /></button>}
          </div>
          {list}
        </nav>
      )}
    </div>
  );
}

function SectionList({ sections, active, onPick }: { sections: Section[]; active: number; onPick: (s: Section | null) => void }) {
  const list = useRef<HTMLUListElement>(null);
  // Keeps the marked section in sight when the menu itself is taller than the screen, without moving the page.
  useEffect(() => {
    const item = list.current?.querySelector<HTMLElement>('[aria-current]');
    const box = list.current?.closest('nav');
    if (!item || !box) return;
    const i = item.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (i.top < b.top) box.scrollTop -= b.top - i.top + 8;
    else if (i.bottom > b.bottom) box.scrollTop += i.bottom - b.bottom + 8;
  }, [active]);
  const item = 'block w-full border-l-2 py-1.5 pl-3 pr-1 text-left text-sm transition';
  return (
    <ul ref={list}>
      {sections.map((s, i) => (
        <li key={i}>
          <button
            type="button"
            onClick={() => onPick(s)}
            aria-current={i === active ? 'location' : undefined}
            title={s.title}
            className={cn(item, s.sub && 'pl-6 text-[13px]', i === active
              ? 'border-primary font-medium text-primary'
              : 'border-stroke text-dark-4 hover:border-dark-6 hover:text-dark dark:border-stroke-dark dark:text-dark-6 dark:hover:text-white')}
          >
            <span className="line-clamp-2">{s.title}</span>
          </button>
        </li>
      ))}
      <li className="mt-3">
        <button type="button" onClick={() => onPick(null)} className="flex items-center gap-1.5 pl-3 text-xs font-medium text-dark-5 hover:text-primary dark:text-dark-6">
          <ArrowUp size={14} />Back to top
        </button>
      </li>
    </ul>
  );
}
