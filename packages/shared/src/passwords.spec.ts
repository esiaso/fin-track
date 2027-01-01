import { passwordProblems, USERNAME_PATTERN } from './passwords';

describe('password rules', () => {
  const owner = { email: 'jane.wanjiku@hospital.example', username: 'jwanjiku', displayName: 'Jane Wanjiku' };
  it('accepts a long password with a letter and a number', () => expect(passwordProblems('maize-river-41-lamp', owner)).toEqual([]));
  it.each([
    ['short1', 'Use at least 12 characters.'],
    ['a1'.repeat(101), 'Use at most 200 characters.'],
    ['only-letters-here', 'Include a letter and a number.'],
    ['1234567890123', 'Include a letter and a number.'],
    ['aaaaaaaaaaaa1', 'Use at least 5 different characters.'],
    ['my-WANJIKU-pass-1', 'Leave out your name, username and email.'],
  ])('refuses %s', (p, why) => expect(passwordProblems(p, owner)).toContain(why));
  it('keeps usernames apart from email addresses', () => {
    expect(USERNAME_PATTERN.test('j.wanjiku-2')).toBe(true);
    for (const bad of ['jo', 'Jane', 'jane@hospital', '.jane', 'jane w']) expect(USERNAME_PATTERN.test(bad)).toBe(false);
  });
});
