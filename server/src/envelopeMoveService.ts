// src/envelopeMoveService.ts
//
// Envelope moves: shift money from one category to another without touching
// any account. Stored as an 'envelope_move' transaction with no account, a
// total of 0, and two splits that cancel out (negative on the source,
// positive on the destination).
//
// Use this to cover an overspent envelope, rebalance, or empty a category
// before deactivating it.
//
// Rules
//   * The two categories must differ. The destination must be active; the
//     source may be a retired category (to drain it).
//   * The source is allowed to go negative.

import type { Pool, PoolClient } from 'pg';
import {
  ServiceError,
  assertCategoriesUsable,
  isRealDate,
  optionalText,
  parsePositiveCents,
  parseRecordId,
  withClient,
  withTransaction,
  wrongKindError,
} from './common.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface NewEnvelopeMove {
  txnDate: string; // YYYY-MM-DD
  fromCategoryId: number;
  toCategoryId: number;
  amountCents: number; // positive
  memo?: string | null;
}

/** Only the fields present are changed. */
export interface EnvelopeMovePatch {
  txnDate?: string;
  fromCategoryId?: number;
  toCategoryId?: number;
  amountCents?: number;
  memo?: string | null;
}

export interface EnvelopeMove {
  id: number;
  txnDate: string;
  memo: string | null;
  amountCents: number; // always positive
  fromCategoryId: number;
  fromCategoryName: string;
  toCategoryId: number;
  toCategoryName: string;
}

type HeaderRow = { id: number; kind: string; txn_date: string; memo: string | null };
type SplitRow = { category_id: number; category_name: string; amount_cents: number };

type Unvalidated = {
  txnDate: unknown;
  fromCategoryId: unknown;
  toCategoryId: unknown;
  amountCents: unknown;
  memo?: unknown;
};

type Valid = {
  txnDate: string;
  fromCategoryId: number;
  toCategoryId: number;
  amountCents: number;
  memo: string | null;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseMove(m: Unvalidated): Valid {
  if (!isRealDate(m.txnDate)) throw new ServiceError('txnDate must be a valid YYYY-MM-DD date');
  const fromCategoryId = parseRecordId('fromCategoryId', m.fromCategoryId);
  const toCategoryId = parseRecordId('toCategoryId', m.toCategoryId);
  if (fromCategoryId === toCategoryId) {
    throw new ServiceError('fromCategoryId and toCategoryId must be different categories');
  }
  return {
    txnDate: m.txnDate,
    fromCategoryId,
    toCategoryId,
    amountCents: parsePositiveCents('amountCents', m.amountCents),
    memo: optionalText('memo', m.memo),
  };
}

async function insertMoveSplits(client: PoolClient, txnId: number, m: Valid): Promise<void> {
  await client.query(
    `INSERT INTO splits (transaction_id, category_id, amount_cents)
     SELECT $1, t.category_id, t.amount_cents
     FROM unnest($2::int[], $3::int[]) WITH ORDINALITY AS t(category_id, amount_cents, ord)
     ORDER BY t.ord`,
    [txnId, [m.fromCategoryId, m.toCategoryId], [-m.amountCents, m.amountCents]]
  );
}

async function loadMove(client: PoolClient, id: number): Promise<EnvelopeMove> {
  const h = await client.query<HeaderRow>(
    'SELECT id, kind, txn_date, memo FROM transactions WHERE id = $1',
    [id]
  );
  const header = h.rows[0];
  if (!header) throw new ServiceError(`envelope move ${id} not found`, 404);
  if (header.kind !== 'envelope_move') throw wrongKindError(id, header.kind);

  const s = await client.query<SplitRow>(
    `SELECT s.category_id, c.name AS category_name, s.amount_cents
     FROM splits s JOIN categories c ON c.id = s.category_id
     WHERE s.transaction_id = $1
     ORDER BY s.amount_cents`,
    [id]
  );
  const [from, to] = s.rows;
  if (s.rows.length !== 2 || !from || !to || from.amount_cents >= 0 || from.amount_cents + to.amount_cents !== 0) {
    throw new ServiceError(`envelope move ${id} is not a simple two-category move`, 409);
  }

  return {
    id: header.id,
    txnDate: header.txn_date,
    memo: header.memo,
    amountCents: to.amount_cents,
    fromCategoryId: from.category_id,
    fromCategoryName: from.category_name,
    toCategoryId: to.category_id,
    toCategoryName: to.category_name,
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function createEnvelopeMove(pool: Pool, input: NewEnvelopeMove): Promise<EnvelopeMove> {
  const m = parseMove(input);

  return withTransaction(pool, async (client) => {
    await assertCategoriesUsable(client, [m.fromCategoryId, m.toCategoryId], {
      allowInactive: new Set([m.fromCategoryId]),
    });

    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO transactions (account_id, kind, txn_date, memo, total_cents)
       VALUES (NULL, 'envelope_move', $1::date, $2, 0)
       RETURNING id`,
      [m.txnDate, m.memo]
    );
    const created = rows[0];
    if (!created) throw new Error('insert returned no row');

    await insertMoveSplits(client, created.id, m);
    return loadMove(client, created.id);
  });
}

export async function getEnvelopeMove(pool: Pool, id: number): Promise<EnvelopeMove> {
  return withClient(pool, (client) => loadMove(client, id));
}

export async function updateEnvelopeMove(
  pool: Pool,
  id: number,
  patch: EnvelopeMovePatch
): Promise<EnvelopeMove> {
  return withTransaction(pool, async (client) => {
    const lock = await client.query<{ kind: string }>(
      'SELECT kind FROM transactions WHERE id = $1 FOR UPDATE',
      [id]
    );
    const row = lock.rows[0];
    if (!row) throw new ServiceError(`envelope move ${id} not found`, 404);
    if (row.kind !== 'envelope_move') throw wrongKindError(id, row.kind);

    const old = await loadMove(client, id);
    const next = parseMove({
      txnDate: patch.txnDate ?? old.txnDate,
      fromCategoryId: patch.fromCategoryId ?? old.fromCategoryId,
      toCategoryId: patch.toCategoryId ?? old.toCategoryId,
      amountCents: patch.amountCents ?? old.amountCents,
      memo: patch.memo !== undefined ? patch.memo : old.memo,
    });

    await assertCategoriesUsable(client, [next.fromCategoryId, next.toCategoryId], {
      allowInactive: new Set([next.fromCategoryId, old.toCategoryId]),
    });

    await client.query(
      'UPDATE transactions SET txn_date = $2::date, memo = $3, updated_at = now() WHERE id = $1',
      [id, next.txnDate, next.memo]
    );
    await client.query('DELETE FROM splits WHERE transaction_id = $1', [id]);
    await insertMoveSplits(client, id, next);

    return loadMove(client, id);
  });
}

export async function deleteEnvelopeMove(pool: Pool, id: number): Promise<{ deleted: true; id: number }> {
  return withTransaction(pool, async (client) => {
    const lock = await client.query<{ kind: string }>(
      'SELECT kind FROM transactions WHERE id = $1 FOR UPDATE',
      [id]
    );
    const row = lock.rows[0];
    if (!row) throw new ServiceError(`envelope move ${id} not found`, 404);
    if (row.kind !== 'envelope_move') throw wrongKindError(id, row.kind);

    await client.query('DELETE FROM transactions WHERE id = $1', [id]); // splits cascade
    return { deleted: true as const, id };
  });
}
