import { d } from './money';
import { creditStatus, DEFAULT_CREDIT_SETTINGS, DEFAULT_DUNNING_RULES, DEFAULT_LETTER_TEMPLATES, dunningStepFor, paymentPlanState, renderLetter, unknownPlaceholders } from './credit';

const s = DEFAULT_CREDIT_SETTINGS;

describe('credit status', () => {
  it('suspends over the limit or past the suspension days', () => {
    expect(creditStatus({ exposure: d(1001), limit: d(1000), maxOverdueDays: 0, settings: s }).status).toBe('SUSPENDED');
    expect(creditStatus({ exposure: d(10), limit: null, maxOverdueDays: 90, settings: s }).status).toBe('SUSPENDED');
  });
  it('watches near the limit or past the watch days', () => {
    expect(creditStatus({ exposure: d(900), limit: d(1000), maxOverdueDays: 0, settings: s }).status).toBe('WATCH');
    expect(creditStatus({ exposure: d(1000), limit: d(1000), maxOverdueDays: 0, settings: s }).status).toBe('WATCH');
    expect(creditStatus({ exposure: d(10), limit: null, maxOverdueDays: 60, settings: s }).status).toBe('WATCH');
  });
  it('is active otherwise', () => {
    expect(creditStatus({ exposure: d(899), limit: d(1000), maxOverdueDays: 59, settings: s })).toEqual({ status: 'ACTIVE', reason: 'Oldest item 59 days past due' });
  });
});

describe('dunning ladder', () => {
  const r = DEFAULT_DUNNING_RULES;
  it('picks the highest step reached and sends it once', () => {
    expect(dunningStepFor(29, r, 0)).toBeNull();
    expect(dunningStepFor(30, r, 0)?.code).toBe('STATEMENT');
    expect(dunningStepFor(61, r, 0)?.code).toBe('LETTER_2'); // jumps straight to the second reminder
    expect(dunningStepFor(75, r, 3)).toBeNull(); // already sent
    expect(dunningStepFor(91, r, 3)?.code).toBe('LEGAL');
  });
  it('skips inactive steps', () => {
    const off = r.map((x) => (x.code === 'LETTER_2' ? { ...x, active: false } : x));
    expect(dunningStepFor(61, off, 0)?.code).toBe('LETTER_1');
  });
});

describe('letters', () => {
  it('default wording uses only known placeholders', () => {
    for (const t of DEFAULT_LETTER_TEMPLATES) expect(unknownPlaceholders(t.subject + t.body)).toEqual([]);
  });
  it('flags unknown placeholders and renders known ones', () => {
    expect(unknownPlaceholders('Dear {{payer.name}}, {{ secret.thing }}')).toEqual(['secret.thing']);
    expect(renderLetter('Dear {{ payer.name }} ({{payer.code}})', { 'payer.name': 'AAR', 'payer.code': 'AAR' })).toBe('Dear AAR (AAR)');
  });
});

describe('payment plans', () => {
  const plan = [{ dueDate: '2026-12-10', amount: d(1000) }, { dueDate: '2027-01-10', amount: d(1000) }];
  it('is active while collections keep up', () => {
    expect(paymentPlanState(plan, d(0), '2026-12-10').state).toBe('ACTIVE'); // due today, not yet late
    expect(paymentPlanState(plan, d(1000), '2026-12-20').state).toBe('ACTIVE');
  });
  it('breaks when an instalment date passes short', () => {
    expect(paymentPlanState(plan, d(400), '2026-12-11')).toMatchObject({ state: 'BROKEN' });
    expect(paymentPlanState(plan, d(400), '2026-12-11').shortBy.toFixed(0)).toBe('600');
  });
  it('completes when the total is collected', () => {
    expect(paymentPlanState(plan, d(2000), '2026-12-01').state).toBe('COMPLETED');
  });
});
