import { ArItem, Prisma } from '@prisma/client';
import { d, Decimal } from '@fintrack/shared';
import { Tx } from '../prisma/prisma.service';
import { dec } from '../ap/ap-common';

export { dec, s4, iso, addDays, resolveAccounts, assertApprovalLimit } from '../ap/ap-common';

type ItemAmounts = Pick<ArItem, 'amount' | 'amountSettled' | 'amountCredited' | 'amountWrittenOff' | 'amountTransferred'>;

/** Open balance of a receivable item. */
export function itemOpen(i: ItemAmounts): Decimal {
  return dec(i.amount).minus(dec(i.amountSettled)).minus(dec(i.amountCredited)).minus(dec(i.amountWrittenOff)).minus(dec(i.amountTransferred));
}

/** Settlement status follows from the amounts: any reduction short of the full amount is PARTIALLY_SETTLED. */
export function itemStatus(i: ItemAmounts): 'POSTED' | 'PARTIALLY_SETTLED' | 'SETTLED' {
  const open = itemOpen(i);
  if (open.lte(0)) return 'SETTLED';
  return open.eq(dec(i.amount)) ? 'POSTED' : 'PARTIALLY_SETTLED';
}

/** Lock items in id order so concurrent allocations / credits / write-offs serialise without deadlocks. */
export async function lockItems(tx: Tx, ids: string[]) {
  const sorted = [...new Set(ids)].sort();
  if (!sorted.length) return;
  await tx.$queryRaw`SELECT id FROM ar_items WHERE id = ANY(${sorted}::uuid[]) ORDER BY id FOR UPDATE`;
}

export type ItemDelta = Partial<Record<'amountSettled' | 'amountCredited' | 'amountWrittenOff' | 'amountTransferred', Decimal>>;

/** Apply amount changes to an item (caller holds the row lock) and re-derive its status. DB CHECKs are the final guard. */
export async function bumpItem(tx: Tx, itemId: string, delta: ItemDelta): Promise<ArItem> {
  const data: Prisma.ArItemUpdateInput = {};
  for (const [k, v] of Object.entries(delta)) if (v && !v.isZero()) (data as Record<string, unknown>)[k] = { increment: v.toFixed(4) };
  const updated = await tx.arItem.update({ where: { id: itemId }, data });
  const status = itemStatus(updated);
  return status === updated.status ? updated : tx.arItem.update({ where: { id: itemId }, data: { status } });
}

export const arControlKey = (debtorType: string) => `AR_CONTROL:${debtorType}`;

export const sumDec = <T>(rows: T[], f: (r: T) => Decimal) => rows.reduce((a, r) => a.plus(f(r)), d(0));

export const daysBetween = (from: Date, to: Date) => Math.floor((to.getTime() - from.getTime()) / 86_400_000);
