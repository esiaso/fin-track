/**
 * Publishes the UAT cases (cases.ts) as docs/uat/test-scripts.md and docs/uat/FinTrack-UAT-workbook.xlsx.
 *   pnpm --filter @fintrack/api uat:docs
 */
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import ExcelJS from 'exceljs';
import { CASES, SIGN_OFF, TESTERS, UatCase } from './cases';
import { payerFiles } from './payer-files';

const OUT = path.resolve(__dirname, '..', '..', '..', '..', 'docs', 'uat');
const who = (k: string) => TESTERS.find((t) => t.key === k)!;
const areas = [...new Set(CASES.map((c) => c.area))];

function markdown(): string {
  const out: string[] = [];
  out.push('# UAT test scripts', '');
  out.push('Step-by-step tests for the finance team, run against the UAT company. How to set up the environment and sign in is in [README.md](README.md). Record results in the workbook ([FinTrack-UAT-workbook.xlsx](FinTrack-UAT-workbook.xlsx)), which has the same cases.', '');
  out.push(`${CASES.length} cases in ${areas.length} areas. Cases marked **control** check that something is refused.`, '');
  out.push('Generated from `apps/api/scripts/uat/cases.ts` by `pnpm --filter @fintrack/api uat:docs`. Edit the cases there, not here.', '');
  out.push('## Testers', '', '| Sign in as | Role | Tests |', '|---|---|---|');
  for (const t of TESTERS) {
    const ids = CASES.filter((c) => c.tester === t.key || c.with === t.key).map((c) => c.id);
    out.push(`| ${t.name} | ${t.role} | ${ids.join(', ') || '—'} |`);
  }
  out.push('');
  for (const area of areas) {
    out.push(`## ${area}`, '');
    for (const c of CASES.filter((x) => x.area === area)) out.push(...caseMd(c));
  }
  out.push('## Sign-off', '', 'Each area is signed off by its owner once its cases pass. The full checklist with signature lines is on the *Sign-off* sheet of the workbook.', '');
  out.push('| Area | Checks | Signed off by |', '|---|---|---|');
  for (const s of SIGN_OFF) out.push(`| ${s.area} | ${s.checks.join('; ')} | ${s.signer} |`);
  out.push('');
  return out.join('\n');
}

function caseMd(c: UatCase): string[] {
  const t = who(c.tester);
  const lines = [`### ${c.id}. ${c.title}${c.control ? ' (control)' : ''}`, '', `**Tester:** ${t.name} (${t.role})${c.with ? `, with ${who(c.with).name} (${who(c.with).role})` : ''}`, '', `*Why:* ${c.why}`, '', '**Steps**', ''];
  c.steps.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
  lines.push('', '**Expected**', '');
  c.expected.forEach((e) => lines.push(`* ${e}`));
  lines.push('');
  return lines;
}

async function workbook(file: string) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'FinTrack';
  wb.created = new Date('2026-11-30T00:00:00Z');
  const navy = 'FF1E2A4A';
  const head = (ws: ExcelJS.Worksheet) => {
    const r = ws.getRow(1);
    r.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: navy } };
    r.alignment = { vertical: 'middle', wrapText: true };
    r.height = 22;
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  };

  const intro = wb.addWorksheet('Start here');
  intro.columns = [{ width: 110 }];
  [
    'FinTrack user acceptance testing',
    '',
    '1. The UAT environment holds a demo hospital group with a year of activity in every module (see docs/uat/README.md).',
    '2. Each tester signs in as the user named on the Testers sheet. Until SynergyOne sign-in is connected, paste the token you were given on the sign-in page.',
    '3. Work through your cases on the Test cases sheet. Record Pass, Fail, Blocked or Not run, the date, and a note. Add a row on the Defects sheet for every Fail.',
    '4. Cases marked "control" check that something is refused. They pass when the system says no.',
    '5. When an area has passed, its owner signs it off on the Sign-off sheet.',
    '',
    'Some cases change data that other cases read. Follow the order in the sheet within each area.',
  ].forEach((t, i) => {
    const c = intro.getCell(i + 1, 1);
    c.value = t;
    c.alignment = { wrapText: true, vertical: 'top' };
    if (i === 0) c.font = { bold: true, size: 16, color: { argb: navy } };
  });

  const ts = wb.addWorksheet('Testers');
  ts.columns = [{ header: 'Sign in as', key: 'name', width: 34 }, { header: 'Role', key: 'role', width: 32 }, { header: 'Does', key: 'does', width: 60 }, { header: 'Cases', key: 'cases', width: 40 }, { header: 'Assigned tester (name)', key: 'person', width: 28 }];
  for (const t of TESTERS) ts.addRow({ ...t, cases: CASES.filter((c) => c.tester === t.key || c.with === t.key).map((c) => c.id).join(', ') });
  head(ts);

  const cs = wb.addWorksheet('Test cases');
  cs.columns = [
    { header: 'ID', key: 'id', width: 8 }, { header: 'Area', key: 'area', width: 18 }, { header: 'Title', key: 'title', width: 34 },
    { header: 'Sign in as', key: 'tester', width: 22 }, { header: 'Control', key: 'control', width: 9 }, { header: 'Steps', key: 'steps', width: 60 },
    { header: 'Expected result', key: 'expected', width: 55 }, { header: 'Result', key: 'result', width: 11 }, { header: 'Date', key: 'date', width: 12 },
    { header: 'Tested by', key: 'by', width: 18 }, { header: 'Defect #', key: 'defect', width: 10 }, { header: 'Notes', key: 'notes', width: 40 },
  ];
  for (const c of CASES) {
    const row = cs.addRow({
      id: c.id, area: c.area, title: c.title, tester: who(c.tester).name + (c.with ? `\nwith ${who(c.with).name}` : ''), control: c.control ? 'control' : '',
      steps: c.steps.map((s, i) => `${i + 1}. ${s}`).join('\n'), expected: c.expected.map((e) => `• ${e}`).join('\n'),
    });
    row.alignment = { wrapText: true, vertical: 'top' };
  }
  head(cs);
  cs.autoFilter = { from: 'A1', to: 'L1' };
  const last = CASES.length + 1;
  for (let r = 2; r <= last; r++) {
    cs.getCell(`H${r}`).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Pass,Fail,Blocked,Not run"'] };
    cs.getCell(`I${r}`).dataValidation = { type: 'date', allowBlank: true, operator: 'greaterThan', formulae: [new Date('2026-01-01')] };
    cs.getCell(`I${r}`).numFmt = 'dd mmm yyyy';
  }
  cs.addConditionalFormatting({
    ref: `H2:H${last}`,
    rules: [
      { type: 'containsText', operator: 'containsText', text: 'Pass', priority: 1, style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFD1FAE5' } } } },
      { type: 'containsText', operator: 'containsText', text: 'Fail', priority: 2, style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFEE2E2' } } } },
      { type: 'containsText', operator: 'containsText', text: 'Blocked', priority: 3, style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFEF3C7' } } } },
    ],
  });

  const sum = wb.addWorksheet('Summary');
  sum.columns = [{ header: 'Area', key: 'a', width: 26 }, { header: 'Cases', key: 'n', width: 8 }, { header: 'Pass', key: 'p', width: 8 }, { header: 'Fail', key: 'f', width: 8 }, { header: 'Blocked', key: 'b', width: 9 }, { header: 'Not yet run', key: 'r', width: 12 }];
  const rng = (col: string) => `'Test cases'!$${col}$2:$${col}$${last}`;
  areas.forEach((a, i) => {
    const r = i + 2;
    sum.addRow({ a });
    sum.getCell(`B${r}`).value = { formula: `COUNTIF(${rng('B')},A${r})` };
    sum.getCell(`C${r}`).value = { formula: `COUNTIFS(${rng('B')},A${r},${rng('H')},"Pass")` };
    sum.getCell(`D${r}`).value = { formula: `COUNTIFS(${rng('B')},A${r},${rng('H')},"Fail")` };
    sum.getCell(`E${r}`).value = { formula: `COUNTIFS(${rng('B')},A${r},${rng('H')},"Blocked")` };
    sum.getCell(`F${r}`).value = { formula: `B${r}-C${r}-D${r}-E${r}` };
  });
  const t = areas.length + 2;
  sum.getCell(`A${t}`).value = 'Total';
  for (const col of ['B', 'C', 'D', 'E', 'F']) sum.getCell(`${col}${t}`).value = { formula: `SUM(${col}2:${col}${t - 1})` };
  sum.getRow(t).font = { bold: true };
  head(sum);

  const df = wb.addWorksheet('Defects');
  df.columns = [{ header: 'Defect #', key: 'n', width: 10 }, { header: 'Case ID', key: 'c', width: 9 }, { header: 'Raised by', key: 'by', width: 18 }, { header: 'Date', key: 'd', width: 12 }, { header: 'What happened', key: 'w', width: 50 }, { header: 'What was expected', key: 'e', width: 40 }, { header: 'Severity', key: 's', width: 12 }, { header: 'Status', key: 'st', width: 12 }, { header: 'Fixed in', key: 'f', width: 14 }, { header: 'Re-tested by / date', key: 'r', width: 22 }];
  head(df);
  for (let r = 2; r <= 101; r++) {
    df.getCell(`G${r}`).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Critical,High,Medium,Low"'] };
    df.getCell(`H${r}`).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Open,Fixed,Re-tested,Accepted"'] };
  }

  const so = wb.addWorksheet('Sign-off');
  so.columns = [{ header: 'Area', key: 'a', width: 28 }, { header: 'Check', key: 'c', width: 70 }, { header: 'Done (Y/N)', key: 'd', width: 11 }, { header: 'Signed off by (role)', key: 's', width: 28 }, { header: 'Name', key: 'n', width: 24 }, { header: 'Signature', key: 'g', width: 20 }, { header: 'Date', key: 't', width: 12 }];
  for (const s of SIGN_OFF) {
    s.checks.forEach((c, i) => {
      const row = so.addRow({ a: i === 0 ? s.area : '', c, s: i === 0 ? s.signer : '' });
      row.alignment = { wrapText: true, vertical: 'top' };
      row.getCell(3).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Y,N"'] };
    });
  }
  head(so);

  await wb.xlsx.writeFile(file);
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const seen = new Set<string>();
  for (const c of CASES) {
    if (seen.has(c.id)) throw new Error(`Duplicate case id ${c.id}`);
    seen.add(c.id);
    if (!TESTERS.some((t) => t.key === c.tester) || (c.with && !TESTERS.some((t) => t.key === c.with))) throw new Error(`Unknown tester in ${c.id}`);
  }
  writeFileSync(path.join(OUT, 'test-scripts.md'), markdown());
  await workbook(path.join(OUT, 'FinTrack-UAT-workbook.xlsx'));
  mkdirSync(path.join(OUT, 'files'), { recursive: true });
  for (const f of await payerFiles()) writeFileSync(path.join(OUT, 'files', f.name), f.content);
  console.log(`Wrote ${CASES.length} cases to ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
