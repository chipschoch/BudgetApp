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
  month?: unknown; // YYYY-MM or YYYY-MM-DD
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

export async function listRegister(pool: Pool, q: RegisterQuery): Promise<RegisterEntry[]> {
  const accountId = optionalInt('accountId', q.accountId, 1, 2147483647);
  const limit = optionalInt('limit', q.limit, 1, MAX_LIMIT) ?? DEFAULT_LIMIT;
  const offset = optionalInt('offset', q.offset, 0, 2147483647) ?? 0;

  const month = q.month === undefined || q.month === '' ? null : normalizeMonth(q.month);

  let kind: TxnKind | null = null;
  if (q.kind !== undefined && q.kind !== '') {
    kind = KINDS.find((k) => k === q.kind) ?? null;
    if (!kind) throw new ServiceError(`kind must be one of: ${KINDS.join(', ')}`);
  }

  // Display order. Only these two literals ever reach the SQL text.
  let direction: 'ASC' | 'DESC' = 'DESC';
  if (q.order !== undefined && q.order !== '') {
    const order = typeof q.order === 'string' ? q.order.toLowerCase() : '';
    if (order === 'asc') direction = 'ASC';
    else if (order === 'desc') direction = 'DESC';
    else throw new ServiceError("order must be 'asc' or 'desc'");
  }

  const { rows } = await pool.query<Row>(
    `WITH ledger AS (
       -- Running balance over the account's whole history, before any filtering.
       -- Empty when no account is requested, so balance_cents is then null.
       SELECT t.id,
              (a.opening_balance_cents
                 + SUM(t.total_cents) OVER (
                     PARTITION BY t.account_id
                     ORDER BY t.txn_date, t.id
                     ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                   ))::bigint AS balance_cents
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
        WHERE t.account_id = $1::int
     )
     SELECT t.id, t.kind, t.account_id, a.name AS account_name, t.txn_date,
            t.payee, t.memo, t.check_number, t.total_cents, l.balance_cents,
            t.cleared, t.transfer_id,
            (SELECT a2.name
               FROM transactions t2
               JOIN accounts a2 ON a2.id = t2.account_id
              WHERE t2.transfer_id = t.transfer_id AND t2.id <> t.id
              LIMIT 1) AS transfer_account_name,
            COALESCE(
              (SELECT json_agg(json_build_object(
                        'categoryId', s.category_id,
                        'name', c.name,
                        'amountCents', s.amount_cents,
                        'memo', s.memo) ORDER BY s.id)
                 FROM splits s JOIN categories c ON c.id = s.category_id
                WHERE s.transaction_id = t.id),
              '[]'::json) AS categories
       FROM transactions t
       LEFT JOIN accounts a ON a.id = t.account_id
       LEFT JOIN ledger l ON l.id = t.id
      WHERE ($1::int IS NULL OR t.account_id = $1::int)
        AND ($2::date IS NULL
             OR (t.txn_date >= $2::date AND t.txn_date < ($2::date + interval '1 month')))
        AND ($3::txn_kind IS NULL OR t.kind = $3::txn_kind)
      ORDER BY t.txn_date ${direction}, t.id ${direction}
      LIMIT $4 OFFSET $5`,
    [accountId, month, kind, limit, offset]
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
