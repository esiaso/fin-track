import { budgetForecastProblem, cashForecastProblem, EngineFinding, fillTokens, findingProblem, nextFindingStatus, numberKey, ruleQuality } from './intelligence';

const finding = (x: Partial<EngineFinding> = {}): EngineFinding => ({
  rule: 'DUPLICATE_INVOICE', category: 'DUPLICATE_TRANSACTION', domain: 'AP', title: 'Twice', period: '2026-11', key: 'a|b', refs: [{ id: 'a', role: 'SUSPECT' }, { id: 'b', role: 'COMPARISON' }],
  subject: null, party: null, account: null, facility: null, department: null, exposure: '100.0000', risk: 'LOW', confidence: 0.7, evidence: [{ label: 'x', kind: 'COUNT', value: '1' }],
  explanation: 'Something to check', recommendation: 'Please check it', ...x,
});
const amounts = new Map([['a', '100.0000'], ['b', '900.0000']]);

describe('finding checks', () => {
  it('accepts a finding within its suspect records', () => expect(findingProblem(finding(), amounts, new Map())).toBeNull());
  it('refuses records that were never sent, and repeats', () => {
    expect(findingProblem(finding({ refs: [{ id: 'z', role: 'SUSPECT' }] }), amounts, new Map())).toMatch(/not sent/);
    expect(findingProblem(finding({ refs: [{ id: 'a', role: 'SUSPECT' }, { id: 'a', role: 'SUSPECT' }] }), amounts, new Map())).toMatch(/twice/);
  });
  it('does not count comparison records towards the exposure', () => expect(findingProblem(finding({ exposure: '100.0001' }), amounts, new Map())).toMatch(/more exposure/));
  it('limits a subject finding by the subject', () => {
    const f = finding({ refs: [], subject: 'vh', exposure: '50.0000' });
    expect(findingProblem(f, amounts, new Map([['vh', '50']]))).toBeNull();
    expect(findingProblem(f, amounts, new Map([['vh', '49']]))).toMatch(/subject allows/);
    expect(findingProblem(f, amounts, new Map())).toMatch(/neither/);
  });
});

describe('forecast checks', () => {
  const week = { week: 1, start: '2026-12-07', end: '2026-12-13', known_in: '10.0000', known_out: '4.0000', expected_in: '20.0000', expected_out: '4.0000', closing_known: '106.0000', closing_expected: '116.0000', closing_cautious: null };
  const known = [{ inflow: '10', outflow: '4' }];
  it('ties to the opening balance and the booked items', () => {
    expect(cashForecastProblem([week], '100', known)).toBeNull();
    expect(cashForecastProblem([week], '101', known)).toMatch(/add up/);
    expect(cashForecastProblem([week], '100', [{ inflow: '11', outflow: '4' }])).toMatch(/booked items/);
    expect(cashForecastProblem([week], '100', [])).toMatch(/number of weeks/);
  });
  const row = { id: 'v', appropriation: '100.0000', actual: '40.0000', forecast: '90.0000', low: '80.0000', high: '95.0000', method: 'NONE' as const, months_used: 3, status: 'ON_TRACK' as const, confidence: 0.6 };
  it('does not let a budget or an actual change', () => {
    const sent = [{ id: 'v', appropriation: '100', actual: '40' }];
    expect(budgetForecastProblem([row], sent)).toBeNull();
    expect(budgetForecastProblem([{ ...row, actual: '41.0000' }], sent)).toMatch(/changed/);
    expect(budgetForecastProblem([{ ...row, low: '10.0000', forecast: '30.0000' }], sent)).toMatch(/range/);
    expect(budgetForecastProblem([{ ...row, id: 'w' }], sent)).toMatch(/unknown/);
  });
});

describe('workflow', () => {
  it('needs a second person for high risk only', () => {
    expect(nextFindingStatus('INVESTIGATING', 'CONCLUDE', 'HIGH')).toBe('AWAITING_REVIEW');
    expect(nextFindingStatus('INVESTIGATING', 'CONCLUDE', 'LOW')).toBe('CLOSED');
    expect(nextFindingStatus('CLOSED', 'ASSIGN', 'LOW')).toBeNull();
    expect(nextFindingStatus('OPEN', 'ACCEPT', 'HIGH')).toBeNull();
  });
});

it('compares document numbers by their meaning', () => {
  expect(numberKey('inv-0045/A')).toBe(numberKey('INV 45 A'));
  expect(numberKey('INV-100')).toBe('INV100');
});
it('fills tokens and never leaves one behind', () => expect(fillTokens('{T1} from {PARTY} and {T9}', { T1: 'INV-1', PARTY: 'Acme' })).toBe('INV-1 from Acme and the record'));
it('rates a rule only once ten findings are closed', () => {
  expect(ruleQuality([{ rule: 'A', outcome: 'FALSE_ALARM', count: 3 }, { rule: 'A', outcome: 'CONFIRMED', count: 7 }, { rule: 'A', outcome: null, count: 5 }])[0]).toMatchObject({ raised: 15, closed: 10, usefulShare: '70' });
  expect(ruleQuality([{ rule: 'A', outcome: 'CONFIRMED', count: 9 }])[0].usefulShare).toBeNull();
});
