import { DomainError } from './errors';

/** Most rows one request may ask for. */
export const MAX_TAKE = 200;

/** The "take" and "skip" query parameters of a list, checked. Lists answer with one page of rows and the total. */
export function paging(take?: string, skip?: string, defaultTake = 50): { take: number; skip: number } {
  const whole = (name: string, v: string | undefined, min: number, fallback: number) => {
    if (v === undefined || v === '') return fallback;
    if (!/^\d{1,9}$/.test(v) || Number(v) < min) throw new DomainError('VALIDATION', `${name} must be a whole number of at least ${min}`, 400);
    return Number(v);
  };
  return { take: Math.min(whole('take', take, 1, defaultTake), MAX_TAKE), skip: whole('skip', skip, 0, 0) };
}
