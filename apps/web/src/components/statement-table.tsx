import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import type { StatementFigures, StatementSection } from '@/lib/api';
import { formatAmount } from '@/lib/utils';

const tone = (v: string) => (Number(v) < 0 ? 'text-red' : '');

/** One statement (income statement or balance sheet) as sections of accounts with current, comparative and change. */
export function StatementTable({ sections, currentLabel, comparativeLabel, footer }: { sections: StatementSection[]; currentLabel: string; comparativeLabel: string; footer: { label: string; figures: StatementFigures; strong?: boolean }[] }) {
  return (
    <Table>
      <THead><tr><TH>Account</TH><TH className="text-right">{currentLabel}</TH><TH className="text-right">{comparativeLabel}</TH><TH className="text-right">Change</TH></tr></THead>
      <tbody>
        {sections.map((s) => (
          <SectionRows key={s.type} s={s} />
        ))}
        {!sections.some((s) => s.rows.length) && <EmptyRow cols={4}>Nothing posted for these dates.</EmptyRow>}
        {footer.map((f) => (
          <TR key={f.label} className="bg-gray-1 dark:bg-white/[0.03]">
            <TD className={f.strong ? 'font-bold text-dark dark:text-white' : 'font-semibold text-dark dark:text-white'}>{f.label}</TD>
            <TD className={`text-right font-semibold tabular-nums ${tone(f.figures.current)}`}>{formatAmount(f.figures.current, '')}</TD>
            <TD className={`text-right font-semibold tabular-nums ${tone(f.figures.comparative)}`}>{formatAmount(f.figures.comparative, '')}</TD>
            <TD className={`text-right font-semibold tabular-nums ${tone(f.figures.variance)}`}>{formatAmount(f.figures.variance, '')}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function SectionRows({ s }: { s: StatementSection }) {
  return (
    <>
      <tr data-subsection={s.title}><td colSpan={4} className="px-4 pb-1 pt-4 text-xs font-semibold uppercase tracking-wide text-dark-5 dark:text-dark-6">{s.title}</td></tr>
      {s.rows.map((r) => (
        <TR key={r.accountId}>
          <TD className="text-dark dark:text-white">{r.code ? <span className="mr-2 font-medium">{r.code}</span> : null}{r.name}</TD>
          <TD className={`text-right tabular-nums ${tone(r.current)}`}>{formatAmount(r.current, '')}</TD>
          <TD className={`text-right tabular-nums ${tone(r.comparative)}`}>{formatAmount(r.comparative, '')}</TD>
          <TD className={`text-right tabular-nums ${tone(r.variance)}`}>{formatAmount(r.variance, '')}</TD>
        </TR>
      ))}
      <TR>
        <TD className="font-semibold text-dark dark:text-white">Total {s.title.toLowerCase()}</TD>
        <TD className="text-right font-semibold tabular-nums">{formatAmount(s.total.current, '')}</TD>
        <TD className="text-right font-semibold tabular-nums">{formatAmount(s.total.comparative, '')}</TD>
        <TD className="text-right font-semibold tabular-nums">{formatAmount(s.total.variance, '')}</TD>
      </TR>
    </>
  );
}
