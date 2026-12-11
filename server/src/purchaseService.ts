// src/purchaseService.ts
//
// Purchases and refunds: the 'normal' transaction kind. One account entry,
// divided across one or more categories.
//
// Sign convention (the same as the database): amounts are signed as they
// affect the account. A purchase is negative; a refund is positive. Split
// amounts use the same sign, and must add up to the transaction amount.
//
// Rules
//   * The account must be open. Categories must be active; an existing
//     transaction may keep a category that has since been retired.
//   * Spending is not restricted to categories in the month's plan, and an
//     envelope may go negative.
//   * A reconciled transaction's amount, date, account and categories are
//     locked. Set cleared to 'cleared' (in the same request is fine) to unlock.

import type { Pool, PoolClient } from 'pg';
import {
  ServiceError,
  assertAccountOpen,
  assertCategoriesUsable,
  formatCents,
  isRealDate,
  optionalText,
  parseCleared,
  parseRecordId,
  parseSignedCents,
  withClient,
  withTransaction,
  wrongKindError,
} from './common.js';
import type { ClearedStatus } from './common.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PurchaseSplitInput {
  categoryId: number;
  amountCents: number; // signed like the transaction; not zero
  memo?: string | null;
}

export interface NewPurchase {
  accountId: number;
  txnDate: string; // YYYY-MM-DD
  amountCents: number; // signed: negative = purchase, positive = refund
  /** One category for the whole amount. Use this or splits, not both. */
  categoryId?: number;
  splits?: PurchaseSplitInput[];
  payee?: string | null;
  memo?: string | null;
  checkNumber?: string | null;
  cleared?: ClearedStatus;
  importKey?: string | null;
}

/**
 * Only the fields present are changed. If the amount changes on a
 * transaction with more than one split, provide splits too.
 */
export interface PurchasePatch {
  accountId?: number;
  txnDate?: string;
  amountCents?: number;
  categoryId?: number;
  splits?: PurchaseSplitInput[];
  payee?: string | null;
  memo?: string | null;
  checkNumber?: string | null;
  cleared?: ClearedStatus;
}

export interface PurchaseSplit {
  categoryId: number;
  categoryName: string;
  amountCents: number;
  memo: string | null;
}

export interface Purchase {
  id: number;
  accountId: number;
  txnDate: string;
  payee: string | null;
  memo: string | null;
  checkNumber: string | null;
  totalCents: number;
  cleared: ClearedStatus;
  importKey: string | null;
  splits: PurchaseSplit[];
}

type HeaderRow = {
  id: number;
  account_id: number | null;
  kind: string;
  txn_date: string;
  payee: string | null;
  memo: string | null;
  check_number: string | null;
  total_cents: number;
  cleared: ClearedStatus;
  import_key: string | null;
};

type SplitRow = {
  category_id: number;
  category_name: string;
  amount_cents: number;
  memo: string | null;
};

type ValidSplit = { categoryId: number; amountCents: number; memo: string | null };

type ValidHeader = {
  accountId: number;
  txnDate: string;
  amountCents: number;
  cleared: ClearedStatus | undefined;
  payee: string | null;
  memo: string | null;
  checkNumber: string | null;
  importKey: string | null;
};

const MAX_SPLITS = 100;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type UnvalidatedHeader = {
  accountId: unknown;
  txnDate: unknown;
  amountCents: unknown;
  cleared?: unknown;
  payee?: unknown;
  memo?: unknown;
  checkNumber?: unknown;
  importKey?: unknown;
};

function parseHeader(h: UnvalidatedHeader): ValidHeader {
  if (!isRealDate(h.txnDate)) throw new ServiceError('txnDate must be a valid YYYY-MM-DD date');
  return {
    accountId: parseRecordId('accountId', h.accountId),
    txnDate: h.txnDate,
    amountCents: parseSignedCents('amountCents', h.amountCents),
    cleared: parseCleared(h.cleared),
    payee: optionalText('payee', h.payee),
    memo: optionalText('memo', h.memo),
    checkNumber: optionalText('checkNumber', h.checkNumber, 50),
    importKey: optionalText('importKey', h.importKey, 200),
  };
}

/** Turn categoryId or a splits array into validated splits that sum to total. */
function parseSplits(total: number, categoryId: unknown, splits: unknown): ValidSplit[] {
  if (categoryId !== undefined && splits !== undefined) {
    throw new ServiceError('Provide either categoryId or splits, not both');
  }
  if (categoryId !== undefined) {
    return [{ categoryId: parseRecordId('categoryId', categoryId), amountCents: total, memo: null }];
  }
  if (!Array.isArray(splits) || splits.length === 0) {
    throw new ServiceError('categoryId or a non-empty splits array is required');
  }
  if (splits.length > MAX_SPLITS) throw new ServiceError(`splits must have at most ${MAX_SPLITS} entries`);

  const out = splits.map((entry: unknown, index: number): ValidSplit => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ServiceError(`splits[${index}] must be an object`);
    }
    const e = entry as Record<string, unknown>;
    return {
      categoryId: parseRecordId(`splits[${index}].categoryId`, e.categoryId),
      amountCents: parseSignedCents(`splits[${index}].amountCents`, e.amountCents),
      memo: optionalText(`splits[${index}].memo`, e.memo),
    };
  });

  const sum = out.reduce((s, x) => s + x.amountCents, 0);
  if (sum !== total) {
    throw new ServiceError(`splits add up to ${formatCents(sum)} but the amount is ${formatCents(total)}`);
  }
  return out;
}

function splitKey(s: ValidSplit): string {
  return `${s.categoryId}|${s.amountCents}|${s.memo ?? ''}`;
}

function sameSplits(a: ValidSplit[], b: ValidSplit[]): boolean {
  if (a.length !== b.length) return false;
  const ka = a.map(splitKey).sort();
  const kb = b.map(splitKey).sort();
  return ka.every((k, i) => k === kb[i]);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

async function insertSplits(client: PoolClient, txnId: number, splits: ValidSplit[]): Promise<void> {
  await client.query(
    `INSERT INTO splits (transaction_id, category_id, amount_cents, memo)
     SELECT $1, t.category_id, t.amount_cents, t.memo
     FROM unnest($2::int[], $3::int[], $4::text[])
          WITH ORDINALITY AS t(category_id, amount_cents, memo, ord)
     ORDER BY t.ord`,
    [txnId, splits.map((s) => s.categoryId), splits.map((s) => s.amountCents), splits.map((s) => s.memo)]
  );
}

async function loadSplitRows(client: PoolClient, id: number): Promise<SplitRow[]> {
  const { rows } = await client.query<SplitRow>(
    `SELECT s.category_id, c.name AS category_name, s.amount_cents, s.memo
     FROM splits s JOIN categories c ON c.id = s.category_id
     WHERE s.transaction_id = $1
     ORDER BY s.id`,
    [id]
  );
  return rows;
}

async function loadPurchase(client: PoolClient, id: number): Promise<Purchase> {
  const t = await client.query<HeaderRow>(
    `SELECT id, account_id, kind, txn_date, payee, memo, check_number, total_cents, cleared, import_key
     FROM transactions WHERE id = $1`,
    [id]
  );
  const row = t.rows[0];
  if (!row) throw new ServiceError(`purchase ${id} not found`, 404);
  if (row.kind !== 'normal' || row.account_id === null) throw wrongKindError(id, row.kind);

  const splits = await loadSplitRows(client, id);
  return {
    id: row.id,
    accountId: row.account_id,
    txnDate: row.txn_date,
    payee: row.payee,
    memo: row.memo,
    checkNumber: row.check_number,
    totalCents: row.total_cents,
    cleared: row.cleared,
    importKey: row.import_key,
    splits: splits.map((s) => ({
      categoryId: s.category_id,
      categoryName: s.category_name,
      amountCents: s.amount_cents,
      memo: s.memo,
    })),
  };
}

/** Lock a transaction row and make sure it is a purchase. */
async function lockPurchase(client: PoolClient, id: number): Promise<HeaderRow> {
  const cur = await client.query<HeaderRow>(
    `SELECT id, account_id, kind, txn_date, payee, memo, check_number, total_cents, cleared, import_key
     FROM transactions WHERE id = $1 FOR UPDATE`,
    [id]
  );
  const row = cur.rows[0];
  if (!row) throw new ServiceError(`purchase ${id} not found`, 404);
  if (row.kind !== 'normal') throw wrongKindError(id, row.kind);
  return row;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Record a purchase (negative amount) or refund (positive amount). */
export async function createPurchase(pool: Pool, input: NewPurchase): Promise<Purchase> {
  const h = parseHeader(input);
  const splits = parseSplits(h.amountCents, input.categoryId, input.splits);

  return withTransaction(pool, async (client) => {
    await assertAccountOpen(client, h.accountId);
    await assertCategoriesUsable(client, splits.map((s) => s.categoryId));

    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO transactions
         (account_id, kind, txn_date, payee, memo, check_number, total_cents, cleared, import_key)
       VALUES ($1, 'normal', $2, $3, $4, $5, $6, COALESCE($7::cleared_status, 'uncleared'), $8)
       RETURNING id`,
      [h.accountId, h.txnDate, h.payee, h.memo, h.checkNumber, h.amountCents, h.cleared ?? null, h.importKey]
    );
    const created = rows[0];
    if (!created) throw new Error('insert returned no row');

    await insertSplits(client, created.id, splits);
    return loadPurchase(client, created.id);
  });
}

export async function getPurchase(pool: Pool, id: number): Promise<Purchase> {
  return withClient(pool, (client) => loadPurchase(client, id));
}

export async function updatePurchase(pool: Pool, id: number, patch: PurchasePatch): Promise<Purchase> {
  return withTransaction(pool, async (client) => {
    const old = await lockPurchase(client, id);
    const oldSplitRows = await loadSplitRows(client, id);
    const oldSplits: ValidSplit[] = oldSplitRows.map((s) => ({
      categoryId: s.category_id,
      amountCents: s.amount_cents,
      memo: s.memo,
    }));

    const next = parseHeader({
      accountId: patch.accountId ?? old.account_id,
      txnDate: patch.txnDate ?? old.txn_date,
      amountCents: patch.amountCents ?? old.total_cents,
      cleared: patch.cleared ?? old.cleared,
      payee: patch.payee !== undefined ? patch.payee : old.payee,
      memo: patch.memo !== undefined ? patch.memo : old.memo,
      checkNumber: patch.checkNumber !== undefined ? patch.checkNumber : old.check_number,
    });

    let nextSplits: ValidSplit[];
    if (patch.categoryId !== undefined || patch.splits !== undefined) {
      nextSplits = parseSplits(next.amountCents, patch.categoryId, patch.splits);
    } else if (next.amountCents !== old.total_cents) {
      const only = oldSplits.length === 1 ? oldSplits[0] : undefined;
      if (!only) {
        throw new ServiceError(
          'The amount of a split transaction can only change together with its splits; provide splits'
        );
      }
      nextSplits = [{ ...only, amountCents: next.amountCents }];
    } else {
      nextSplits = oldSplits;
    }

    const accountChanged = next.accountId !== old.account_id;
    const financialChange =
      accountChanged ||
      next.txnDate !== old.txn_date ||
      next.amountCents !== old.total_cents ||
      !sameSplits(nextSplits, oldSplits);

    if (financialChange && old.cleared === 'reconciled' && next.cleared === 'reconciled') {
      throw new ServiceError(
        'Transaction is reconciled; set cleared to "cleared" before changing its amount, date, account or categories',
        409
      );
    }

    if (accountChanged) await assertAccountOpen(client, next.accountId);
    await assertCategoriesUsable(client, nextSplits.map((s) => s.categoryId), {
      allowInactive: new Set(oldSplits.map((s) => s.categoryId)),
    });

    await client.query(
      `UPDATE transactions
       SET account_id = $2, txn_date = $3, total_cents = $4, cleared = $5,
           payee = $6, memo = $7, check_number = $8, updated_at = now()
       WHERE id = $1`,
      [id, next.accountId, next.txnDate, next.amountCents, next.cleared, next.payee, next.memo, next.checkNumber]
    );

    if (!sameSplits(nextSplits, oldSplits)) {
      await client.query('DELETE FROM splits WHERE transaction_id = $1', [id]);
      await insertSplits(client, id, nextSplits);
    }

    return loadPurchase(client, id);
  });
}

export async function deletePurchase(pool: Pool, id: number): Promise<{ deleted: true; id: number }> {
  return withTransaction(pool, async (client) => {
    const old = await lockPurchase(client, id);
    if (old.cleared === 'reconciled') {
      throw new ServiceError('Transaction is reconciled; set cleared to "cleared" before deleting it', 409);
    }
    await client.query('DELETE FROM transactions WHERE id = $1', [id]); // splits cascade
    return { deleted: true as const, id };
  });
}
