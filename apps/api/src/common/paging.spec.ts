import { paging } from './paging';

describe('paging', () => {
  it('uses the default page when nothing is asked for', () => {
    expect(paging()).toEqual({ take: 50, skip: 0 });
    expect(paging('', '', 100)).toEqual({ take: 100, skip: 0 });
  });
  it('takes what is asked for, up to the limit', () => {
    expect(paging('25', '75')).toEqual({ take: 25, skip: 75 });
    expect(paging('5000')).toEqual({ take: 200, skip: 0 });
  });
  it('refuses anything that is not a whole number', () => {
    for (const [t, s] of [['0', '0'], ['-1', '0'], ['ten', '0'], ['25', '-25'], ['25', '1.5']]) expect(() => paging(t, s)).toThrow(/whole number/);
  });
});
