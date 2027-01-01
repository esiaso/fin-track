/** Password sign-in rules shared by the API and the screens (A-PWD-01..06). */
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 200;
export const PASSWORD_RULE = `At least ${PASSWORD_MIN} characters, with a letter and a number, and without your name, username or email.`;

/** Lower case, 3 to 40 characters; no "@", so a username is never mistaken for an email address. */
export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,39}$/;

export interface PasswordOwner { email?: string | null; username?: string | null; displayName?: string | null }

/** What is wrong with a new password, in words for the person choosing it. Empty: it is fine. */
export function passwordProblems(password: string, owner: PasswordOwner = {}): string[] {
  const problems: string[] = [];
  if (password.length < PASSWORD_MIN) problems.push(`Use at least ${PASSWORD_MIN} characters.`);
  if (password.length > PASSWORD_MAX) problems.push(`Use at most ${PASSWORD_MAX} characters.`);
  if (!/\p{L}/u.test(password) || !/\d/.test(password)) problems.push('Include a letter and a number.');
  if (password && new Set(password).size < 5) problems.push('Use at least 5 different characters.');
  const low = password.toLowerCase();
  const own = [owner.username, owner.email?.split('@')[0], ...(owner.displayName ?? '').split(/\s+/)].filter((w): w is string => !!w && w.length >= 4);
  if (own.some((w) => low.includes(w.toLowerCase()))) problems.push('Leave out your name, username and email.');
  return problems;
}
