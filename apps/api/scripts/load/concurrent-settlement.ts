/**
 * Load test of concurrent settlement, against a running stack and a UAT company built by scripts/uat.
 *
 *   UAT_TOKENS_FILE=uat-tokens.json pnpm --filter @fintrack/api load:settlement
 *
 * It fires many identical settlement requests at once and checks that money is never applied twice:
 *   1. AP: N people schedule the same supplier invoice in full, at the same moment. Exactly one run may get it.
 *   2. AR: N allocations of the same unapplied cash to the same open item. Exactly one may succeed.
 *   2b. Fixed assets: N capitalisations of what is left on one supplier invoice line, and N depreciation runs for
 *       one period. Exactly one of each may succeed, and the line is never capitalised beyond its amount.
 *   2c. Payer files: N uploads of the same remittance file, then N applies of one upload by the checker. Exactly
 *       one of each may succeed, and the payment is recorded once.
 *   3. Read load: the busiest screens' API calls from several users in parallel, with latency percentiles.
 * Changes data: run it on a throwaway UAT build, never on the one the finance team is testing.
 * Exits non-zero if an invariant breaks or p95 latency exceeds LOAD_P95_MS (default 1500 ms).
 */
import { readFileSync } from 'fs';
import { randomUUID } from 'crypto';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;
const file = process.env.UAT_TOKENS_FILE ?? 'uat-tokens.json';
const T = JSON.parse(readFileSync(file, 'utf8')) as { api: string; company: { id: string }; users: Record<string, { token: string }> };
const API = (process.env.UAT_API_URL ?? T.api).replace(/\/$/, '');
const C = T.company.id;
const N = Number(process.env.LOAD_CONCURRENCY ?? 25);
const P95 = Number(process.env.LOAD_P95_MS ?? 1500);
const failures: string[] = [];

async function call(who: string, method: string, path: string, body?: unknown) {
  const t0 = performance.now();
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${T.users[who].token}`, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: Json = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  return { status: res.status, json, ms: performance.now() - t0 };
}
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : 0;
};
const tally = (rs: { status: number }[]) => rs.reduce<Record<number, number>>((m, r) => ((m[r.status] = (m[r.status] ?? 0) + 1), m), {});

async function apRace() {
  const due = (await call('apOfficer', 'GET', `/ap/due?companyId=${C}&asOf=2026-12-31`)).json as Json[];
  const inv = due?.find((x) => Number(x.payable) > 0);
  if (!inv) return void failures.push('AP: no payable invoice to race on');
  const rs = await Promise.all(Array.from({ length: N }, () => call('apOfficer', 'POST', '/ap/payment-runs', { companyId: C, paymentDate: '2026-11-30', currency: inv.currency ?? 'KES', items: [{ invoiceId: inv.id, amount: inv.payable }] })));
  const ok = rs.filter((r) => r.status === 201 || r.status === 200);
  const after = ((await call('apOfficer', 'GET', `/ap/due?companyId=${C}&asOf=2026-12-31`)).json as Json[]).find((x) => x.id === inv.id);
  console.log(`AP  ${N} concurrent runs for ${inv.invoiceNumber} (${inv.payable}): ${JSON.stringify(tally(rs))}; payable afterwards ${after?.payable ?? '0'}; p95 ${pct(rs.map((r) => r.ms), 95).toFixed(0)} ms`);
  if (ok.length !== 1) failures.push(`AP: ${ok.length} runs scheduled the same invoice (expected exactly 1)`);
  if (rs.some((r) => r.status >= 500)) failures.push('AP: server errors under contention');
  // Leave the invoice payable again for the testers.
  for (const r of ok) await call('apOfficer', 'POST', `/ap/payment-runs/${r.json.id}/cancel`, {});
}

async function arRace() {
  const rems = (await call('arOfficer', 'GET', `/ar/remittances?companyId=${C}&take=200`)).json.items as Json[];
  for (const rem of rems ?? []) {
    if (!(Number(rem.unallocated) > 0) || rem.party !== 'PAYER') continue;
    const items = (await call('arOfficer', 'GET', `/ar/open-items?companyId=${C}&payerId=${rem.payerId}`)).json as Json[];
    const item = items?.find((o) => Number(o.open) > 0 && o.currency === rem.currency);
    if (!item) continue;
    const amount = Math.min(Number(rem.unallocated), Number(item.open)).toFixed(2);
    const rs = await Promise.all(Array.from({ length: N }, () => call('arOfficer', 'POST', `/ar/remittances/${rem.id}/allocations`, { allocations: [{ itemId: item.id, amount }] })));
    const ok = rs.filter((r) => r.status === 201 || r.status === 200);
    const back = (await call('arOfficer', 'GET', `/ar/remittances/${rem.id}`)).json;
    console.log(`AR  ${N} concurrent allocations of ${amount} from ${rem.reference}: ${JSON.stringify(tally(rs))}; unapplied afterwards ${back.unallocated}; p95 ${pct(rs.map((r) => r.ms), 95).toFixed(0)} ms`);
    if (ok.length !== 1) failures.push(`AR: ${ok.length} allocations succeeded (expected exactly 1)`);
    if (Number(back.unallocated) < -0.0001) failures.push('AR: remittance over-allocated');
    if (rs.some((r) => r.status >= 500)) failures.push('AR: server errors under contention');
    return;
  }
  failures.push('AR: no remittance with unapplied cash and an open item to race on');
}

async function assetRace() {
  const cand = ((await call('maker', 'GET', `/assets/candidates?companyId=${C}`)).json as Json[])?.find((c) => c.accountCode === '1600');
  const cats = (await call('maker', 'GET', `/assets/categories?companyId=${C}`)).json as Json[];
  const cat = cats?.find((c) => c.code === 'MEDICAL_EQUIPMENT');
  if (!cand || !cat) return void failures.push('Assets: no supplier invoice line on 1600 to race on');
  const rs = await Promise.all(Array.from({ length: N }, (_, i) => call('maker', 'POST', '/assets', { companyId: C, categoryId: cat.id, source: 'AP_INVOICE', apInvoiceId: cand.apInvoiceId, apInvoiceLineNo: cand.lineNo, description: `Load test ${i}`, cost: cand.remaining, inServiceDate: '2026-11-01' })));
  const ok = rs.filter((r) => r.status === 201);
  const after = ((await call('maker', 'GET', `/assets/candidates?companyId=${C}`)).json as Json[]).find((c) => c.apInvoiceId === cand.apInvoiceId && c.lineNo === cand.lineNo);
  console.log(`FA  ${N} concurrent capitalisations of ${cand.invoiceNumber} line ${cand.lineNo} (${cand.remaining}): ${JSON.stringify(tally(rs))}; left afterwards ${after?.remaining ?? '0'}; p95 ${pct(rs.map((r) => r.ms), 95).toFixed(0)} ms`);
  if (ok.length !== 1) failures.push(`Assets: ${ok.length} capitalisations of the same line (expected exactly 1)`);
  if (rs.some((r) => r.status >= 500)) failures.push('Assets: server errors under contention');
  for (const r of ok) await call('maker', 'POST', `/assets/${r.json.id}/reject`, { reason: 'Load test, cancelled' });

  const periods = (await call('maker', 'GET', `/periods?companyId=${C}`)).json as Json[];
  const dec = periods?.find((p) => p.code === '2026-12');
  const runs = (await call('maker', 'GET', `/assets/depreciation?companyId=${C}`)).json as Json[];
  if (!dec || runs?.some((r) => r.periodId === dec.id && ['DRAFT', 'POSTED'].includes(r.status))) return;
  const ds = await Promise.all(Array.from({ length: N }, () => call('maker', 'POST', '/assets/depreciation', { companyId: C, periodId: dec.id })));
  const dok = ds.filter((r) => r.status === 201);
  console.log(`FA  ${N} concurrent depreciation runs for 2026-12: ${JSON.stringify(tally(ds))}`);
  if (dok.length !== 1) failures.push(`Assets: ${dok.length} depreciation runs for one period (expected exactly 1)`);
  if (ds.some((r) => r.status >= 500)) failures.push('Assets: server errors preparing depreciation under contention');
  for (const r of dok) await call('maker', 'POST', `/assets/depreciation/${r.json.id}/reject`, { reason: 'Load test, cancelled' });
}

async function uploadRace() {
  const payers = (await call('arOfficer', 'GET', `/ar/payers?companyId=${C}`)).json as Json[];
  const sha = payers?.find((p) => p.code === 'SHA');
  const items = sha ? ((await call('arOfficer', 'GET', `/ar/open-items?companyId=${C}&payerId=${sha.id}`)).json as Json[]) : [];
  const item = items?.find((o) => Number(o.open) >= 100 && o.currency === 'KES');
  if (!item) return void failures.push('Uploads: no open SHA item to pay');
  const ref = `LOAD-EFT-${randomUUID().slice(0, 8)}`;
  const csv = `Payment reference,Payment date,Invoice number,Amount paid\r\n${ref},2026-11-30,${item.invoice.invoiceNumber},100.00\r\n`;
  const content = Buffer.from(csv).toString('base64');
  const ups = await Promise.all(Array.from({ length: N }, () => call('arOfficer', 'POST', '/ar/imports', { companyId: C, payerId: sha.id, kind: 'REMITTANCE', fileName: 'load.csv', content })));
  const uok = ups.filter((r) => r.status === 201);
  console.log(`UPL ${N} concurrent uploads of one file: ${JSON.stringify(tally(ups))}; p95 ${pct(ups.map((r) => r.ms), 95).toFixed(0)} ms`);
  if (uok.length !== 1) failures.push(`Uploads: ${uok.length} copies of the same file accepted (expected exactly 1)`);
  if (ups.some((r) => r.status >= 500)) failures.push('Uploads: server errors under contention');
  if (!uok.length) return;
  const id = uok[0].json.id;
  const aps = await Promise.all(Array.from({ length: N }, () => call('debtManager', 'POST', `/ar/imports/${id}/apply`, {})));
  const aok = aps.filter((r) => r.status === 200);
  const rems = ((await call('arOfficer', 'GET', `/ar/remittances?companyId=${C}&take=200`)).json.items as Json[]).filter((r) => r.reference === ref);
  console.log(`UPL ${N} concurrent applies of ${uok[0].json.importNo}: ${JSON.stringify(tally(aps))}; remittances recorded ${rems.length}; p95 ${pct(aps.map((r) => r.ms), 95).toFixed(0)} ms`);
  if (aok.length !== 1) failures.push(`Uploads: ${aok.length} applies of one upload succeeded (expected exactly 1)`);
  if (rems.length !== 1) failures.push(`Uploads: payment ${ref} recorded ${rems.length} times`);
  if (aps.some((r) => r.status >= 500)) failures.push('Uploads: server errors applying under contention');
}

async function readLoad() {
  const paths = [`/ar/invoices?companyId=${C}`, `/ap/invoices?companyId=${C}`, `/journals?companyId=${C}`, `/payroll/batches?companyId=${C}`, `/cash/position?companyId=${C}`, `/doctors?companyId=${C}`, `/kpis/scorecards?companyId=${C}`, `/assets?companyId=${C}`, `/ar/imports?companyId=${C}`];
  const who = ['controller', 'auditor', 'checker']; // roles that can read every screen below
  const total = Number(process.env.LOAD_READS ?? 280);
  const lat: number[] = [];
  let errors = 0;
  let next = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: 20 }, async () => {
    while (next < total) {
      const i = next++;
      const r = await call(who[i % who.length], 'GET', paths[i % paths.length]);
      lat.push(r.ms);
      if (r.status >= 400) errors++;
    }
  }));
  const secs = (performance.now() - t0) / 1000;
  console.log(`GET ${total} reads, 20 at a time: ${(total / secs).toFixed(0)}/s; p50 ${pct(lat, 50).toFixed(0)} ms, p95 ${pct(lat, 95).toFixed(0)} ms, max ${Math.max(...lat).toFixed(0)} ms; errors ${errors}`);
  if (errors) failures.push(`Reads: ${errors} errors`);
  if (pct(lat, 95) > P95) failures.push(`Reads: p95 ${pct(lat, 95).toFixed(0)} ms is above ${P95} ms`);
}

(async () => {
  console.log(`Load test against ${API}, company ${C}, ${N} concurrent requests per race\n`);
  await apRace();
  await arRace();
  await assetRace();
  await uploadRace();
  await readLoad();
  if (failures.length) {
    console.error(`\nFAILED:\n${failures.map((f) => `  - ${f}`).join('\n')}`);
    process.exit(1);
  }
  console.log('\nAll invariants held.');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
