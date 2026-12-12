// src/registerService.ts
//
// Read-only register listing: transactions of every kind with the categories
// each one touches. Used by the register and budget screens.
//
// When the listing is for one account (accountId given), every entry also
// carries `balanceCents`: the account's running balance after that entry,
// like Quicken's register. It is the opening balance plus every transaction up
// to and including the entry, in (date, id) order, computed over the account's
// WHOLE history before the month/kind filters and paging are applied, so it is
// correct on any page or filtered view. Nothing is stored; it is derived on each
// request, so edits, deletes and back-dated entries are always reflected.
// Without accountId there is no meaningful balance and the field is null.

import type { Pool } from 'pg';
import { ServiceError, normalizeMonth } from './common.js';
import type { ClearedStatus } from './common.js';

export type TxnKind = 'normal' | 'deposit' | 'transfer' | 'envelope_move';

const KINDS: readonly TxnKind[] = ['normal', 'deposit', 'transfer', 'envelope_move'];
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

export interface RegisterQuery {
  accountId?: unknown; // only this account's entries (excludes envelope moves)
  range?: unknown; // YYYY-MM or YYYY-MM-DD
  kind?: unknown;
  order?: unknown; // 'asc' (oldest first, like Quicken) or 'desc' (newest first, the default)
  limit?: unknown;
  offset?: unknown;
}

export interface RegisterCategory {
  categoryId: number;
  name: string;
  amountCents: number;
  memo: string | null;
}

export interface RegisterEntry {
  id: number;
  kind: TxnKind;
  accountId: number | null; // null for envelope moves
  accountName: string | null;
  txnDate: string;
  payee: string | null;
  memo: string | null;
  checkNumber: string | null;
  totalCents: number; // signed as it affects the account
  balanceCents: number | null; // account balance after this entry; null unless accountId was given
  cleared: ClearedStatus;
  transferId: string | null;
  transferAccountName: string | null; // the other account, for transfers
  categories: RegisterCategory[];
}

type Row = {
  id: number;
  kind: TxnKind;
  account_id: number | null;
  account_name: string | null;
  txn_date: string;
  payee: string | null;
  memo: string | null;
  check_number: string | null;
  total_cents: number;
  balance_cents: string | null; // bigint, which node-postgres returns as a string
  cleared: ClearedStatus;
  transfer_id: string | null;
  transfer_account_name: string | null;
  categories: RegisterCategory[];
};

/** undefined, null or '' -> null; otherwise an integer within [min, max]. */
function optionalInt(field: string, raw: unknown, min: number, max: number): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new ServiceError(`${field} must be an integer between ${min} and ${max}`);
  }
  return n;
}

export const DATE_RANGES = [
  'date-all',
  'date-this-month',
  'date-last-month',
  'date-last-30',
  'date-last-60',
  'date-last-90',
  'date-last-12-month',
  'date-this-quarter',
  'date-last-quarter',
  'date-this-year',
  'date-last-year',
] as const;
export type DateRange = (typeof DATE_RANGES)[number];

export async function listRegister(pool: Pool, q: RegisterQuery): Promise<RegisterEntry[]> {
  const accountId = optionalInt('accountId', q.accountId, 1, 2147483647);
  const limit = optionalInt('limit', q.limit, 1, MAX_LIMIT) ?? DEFAULT_LIMIT;
  const offset = optionalInt('offset', q.offset, 0, 2147483647) ?? 0;

  let range: DateRange = 'date-all';
  if (q.range !== undefined && q.range !== '') {
    const found = DATE_RANGES.find((r) => r === q.range);
    if (!found) throw new ServiceError(`range must be one of: ${DATE_RANGES.join(', ')}`);
    range = found;
  }

  let kind: TxnKind | null = null;
  if (q.kind !== undefined && q.kind !== '') {
    kind = KINDS.find((k) => k === q.kind) ?? null;
    if (!kind) throw new ServiceError(`kind must be one of: ${KINDS.join(', ')}`);
  }

  let direction: 'asc' | 'desc' = 'desc';
  if (q.order !== undefined && q.order !== '') {
    const order = typeof q.order === 'string' ? q.order.toLowerCase() : '';
    if (order === 'asc') direction = 'asc';
    else if (order === 'desc') direction = 'desc';
    else throw new ServiceError("order must be 'asc' or 'desc'");
  }

  const { rows } = await pool.query<Row>(
    `SELECT * FROM list_transactions(
       $1::int, $2::text, $3::txn_kind, $4::text, $5::int, $6::int
     )`,
    [accountId, range, kind, direction, limit, offset]
  );

  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    accountId: r.account_id,
    accountName: r.account_name,
    txnDate: r.txn_date,
    payee: r.payee,
    memo: r.memo,
    checkNumber: r.check_number,
    totalCents: r.total_cents,
    balanceCents: r.balance_cents === null ? null : Number(r.balance_cents),
    cleared: r.cleared,
    transferId: r.transfer_id,
    transferAccountName: r.transfer_account_name,
    categories: r.categories,
  }));
}