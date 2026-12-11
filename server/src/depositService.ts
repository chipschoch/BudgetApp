// src/depositService.ts
//
// Deposit handling for the envelope budget. The allocation maths lives in the
// database (allocate_deposit()); this service wraps it in transactions,
// validates input, and keeps a month's deposits consistent when one is edited
// or deleted.

import type { Pool, PoolClient } from 'pg';
import {
  ServiceError,
  assertAccountOpen,
  isRealDate,
  monthStart,
  normalizeMonth,
  optionalText,
  parseCleared,
  withClient,
  withTransaction,
} from './common.js';
import type { ClearedStatus } from './common.js';

export type { ClearedStatus } from './common.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

const INT4_MAX = 2147483647;

export interface NewDeposit {
  accountId: number;
  txnDate: string; // YYYY-MM-DD
  amountCents: number; // positive
  payee?: string | null;
  memo?: string | null;
  checkNumber?: string | null;
  cleared?: ClearedStatus;
  importKey?: string | null;
}

/** Only the fields present are changed. Use null to clear payee, memo or checkNumber. */
export interface DepositPatch {
  accountId?: number;
  txnDate?: string;
  amountCents?: number;
  payee?: string | null;
  memo?: string | null;
  checkNumber?: string | null;
  cleared?: ClearedStatus;
}

export interface DepositSplit {
  categoryId: number;
  categoryName: string;
  amountCents: number;
}

export interface Deposit {
  id: number;
  accountId: number;
  txnDate: string;
  payee: string | null;
  memo: string | null;
  checkNumber: string | null;
  totalCents: number;
  cleared: ClearedStatus;
  importKey: string | null;
  splits: DepositSplit[];
}

export interface MonthFundingRow {
  categoryId: number;
  name: string;
  isMisc: boolean;
  sortOrder: number;
  budgetCents: number;
  fundedCents: number;
  remainingCents: number;
}

type DepositRow = {
  id: number;
  account_id: number;
  txn_date: string;
  payee: string | null;
  memo: string | null;
  check_number: string | null;
  total_cents: number;
  cleared: ClearedStatus;
  import_key: string | null;
};

type SplitRow = { category_id: number; category_name: string; amount_cents: number };

type FundingRow = {
  category_id: number;
  name: string;
  is_misc: boolean;
  sort_order: number;
  budget_cents: number;
  funded_cents: number;
  remaining_cents: number;
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type Unvalidated = {
  accountId: unknown;
  txnDate: unknown;
  amountCents: unknown;
  cleared?: unknown;
  payee?: unknown;
  memo?: unknown;
  checkNumber?: unknown;
  importKey?: unknown;
};

type ValidDeposit = {
  accountId: number;
  txnDate: string;
  amountCents: number;
  cleared: ClearedStatus | undefined;
  payee: string | null;
  memo: string | null;
  checkNumber: string | null;
  importKey: string | null;
};

/** Request bodies are untyped at runtime, so check everything here. */
function parseDeposit(d: Unvalidated): ValidDeposit {
  const { accountId, txnDate, amountCents, cleared } = d;

  if (typeof accountId !== 'number' || !Number.isSafeInteger(accountId)) {
    throw new ServiceError('accountId must be an integer');
  }
  if (!isRealDate(txnDate)) {
    throw new ServiceError('txnDate must be a valid YYYY-MM-DD date');
  }
  if (
    typeof amountCents !== 'number' ||
    !Number.isSafeInteger(amountCents) ||
    amountCents <= 0 ||
    amountCents > INT4_MAX
  ) {
    throw new ServiceError('amountCents must be a positive integer number of cents');
  }

  const clearedStatus = parseCleared(cleared);

  return {
    accountId,
    txnDate,
    amountCents,
    cleared: clearedStatus,
    payee: optionalText('payee', d.payee),
    memo: optionalText('memo', d.memo),
    checkNumber: optionalText('checkNumber', d.checkNumber, 50),
    importKey: optionalText('importKey', d.importKey, 200),
  };
}

// ---------------------------------------------------------------------------
// Allocation and reading
// ---------------------------------------------------------------------------

/**
 * Ask the database how this deposit divides across the month's categories and
 * insert those splits. allocate_deposit() reads what the month has already
 * received, so call this in the order deposits should be funded.
 */
async function insertAllocation(
  client: PoolClient,
  txnId: number,
  txnDate: string,
  amountCents: number
): Promise<number> {
  const result = await client.query(
    `INSERT INTO splits (transaction_id, category_id, amount_cents)
     SELECT $1, out_category_id, out_amount_cents
     FROM allocate_deposit($2::date, $3::int)`,
    [txnId, txnDate, amountCents]
  );
  return result.rowCount ?? 0;
}

async function loadDeposit(client: PoolClient, id: number): Promise<Deposit> {
  const t = await client.query<DepositRow>(
    `SELECT id, account_id, txn_date, payee, memo, check_number, total_cents, cleared, import_key
     FROM transactions WHERE id = $1 AND kind = 'deposit'`,
    [id]
  );
  const row = t.rows[0];
  if (!row) throw new ServiceError(`deposit ${id} not found`, 404);

  const s = await client.query<SplitRow>(
    `SELECT s.category_id, c.name AS category_name, s.amount_cents
     FROM splits s JOIN categories c ON c.id = s.category_id
     WHERE s.transaction_id = $1
     ORDER BY s.id`,
    [id]
  );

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
    splits: s.rows.map((x) => ({
      categoryId: x.category_id,
      categoryName: x.category_name,
      amountCents: x.amount_cents,
    })),
  };
}

/**
 * Rebuild the splits of every deposit in a month, in date order (then id), as
 * if they had been entered one after another. Runs inside the caller's
 * transaction. Needed after an edit or delete, because later deposits'
 * allocations depended on how much earlier ones had already funded.
 */
async function reallocateMonthTx(client: PoolClient, month: string): Promise<number> {
  const { rows: deposits } = await client.query<{ id: number; txn_date: string; total_cents: number }>(
    `SELECT id, txn_date, total_cents
     FROM transactions
     WHERE kind = 'deposit'
       AND txn_date >= $1::date
       AND txn_date <  ($1::date + interval '1 month')
     ORDER BY txn_date, id`,
    [month]
  );
  if (deposits.length === 0) return 0;

  await client.query('DELETE FROM splits WHERE transaction_id = ANY($1::int[])', [
    deposits.map((d) => d.id),
  ]);
  for (const d of deposits) {
    await insertAllocation(client, d.id, d.txn_date, d.total_cents);
  }
  return deposits.length;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Record a deposit and allocate it across that month's budget categories. */
export async function createDeposit(pool: Pool, input: NewDeposit): Promise<Deposit> {
  const d = parseDeposit(input);

  return withTransaction(pool, async (client) => {
    await assertAccountOpen(client, d.accountId);

    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO transactions
         (account_id, kind, txn_date, payee, memo, check_number, total_cents, cleared, import_key)
       VALUES ($1, 'deposit', $2, $3, $4, $5, $6, COALESCE($7::cleared_status, 'uncleared'), $8)
       RETURNING id`,
      [d.accountId, d.txnDate, d.payee, d.memo, d.checkNumber, d.amountCents, d.cleared ?? null, d.importKey]
    );
    const created = rows[0];
    if (!created) throw new Error('insert returned no row');

    await insertAllocation(client, created.id, d.txnDate, d.amountCents);
    return loadDeposit(client, created.id);
  });
}

export async function getDeposit(pool: Pool, id: number): Promise<Deposit> {
  return withClient(pool, (client) => loadDeposit(client, id));
}

/**
 * Edit a deposit. If the amount or date changes, the affected month(s) are
 * re-allocated so every deposit in them stays consistent.
 */
export async function updateDeposit(pool: Pool, id: number, patch: DepositPatch): Promise<Deposit> {
  return withTransaction(pool, async (client) => {
    const cur = await client.query<DepositRow>(
      `SELECT id, account_id, txn_date, payee, memo, check_number, total_cents, cleared, import_key
       FROM transactions WHERE id = $1 AND kind = 'deposit' FOR UPDATE`,
      [id]
    );
    const old = cur.rows[0];
    if (!old) throw new ServiceError(`deposit ${id} not found`, 404);

    const next = parseDeposit({
      accountId: patch.accountId ?? old.account_id,
      txnDate: patch.txnDate ?? old.txn_date,
      amountCents: patch.amountCents ?? old.total_cents,
      cleared: patch.cleared ?? old.cleared,
      payee: patch.payee !== undefined ? patch.payee : old.payee,
      memo: patch.memo !== undefined ? patch.memo : old.memo,
      checkNumber: patch.checkNumber !== undefined ? patch.checkNumber : old.check_number,
    });
    if (next.accountId !== old.account_id) await assertAccountOpen(client, next.accountId);

    await client.query(
      `UPDATE transactions
       SET account_id = $2, txn_date = $3, total_cents = $4, cleared = $5,
           payee = $6, memo = $7, check_number = $8, updated_at = now()
       WHERE id = $1`,
      [id, next.accountId, next.txnDate, next.amountCents, next.cleared, next.payee, next.memo, next.checkNumber]
    );

    const allocationChanged = next.amountCents !== old.total_cents || next.txnDate !== old.txn_date;
    if (allocationChanged) {
      // Ascending order keeps lock acquisition consistent between concurrent edits.
      const months = [...new Set([monthStart(old.txn_date), monthStart(next.txnDate)])].sort();
      for (const m of months) await reallocateMonthTx(client, m);
    }

    return loadDeposit(client, id);
  });
}

/** Delete a deposit and re-allocate the rest of its month. */
export async function deleteDeposit(pool: Pool, id: number): Promise<{ deleted: true; id: number }> {
  return withTransaction(pool, async (client) => {
    const cur = await client.query<{ txn_date: string }>(
      `SELECT txn_date FROM transactions WHERE id = $1 AND kind = 'deposit' FOR UPDATE`,
      [id]
    );
    const row = cur.rows[0];
    if (!row) throw new ServiceError(`deposit ${id} not found`, 404);

    await client.query('DELETE FROM transactions WHERE id = $1', [id]); // splits cascade
    await reallocateMonthTx(client, monthStart(row.txn_date));
    return { deleted: true as const, id };
  });
}

/**
 * Re-run allocation for every deposit in a month using the month's current
 * plan. Use after editing the month's budgets if you want existing deposits
 * redistributed (normally plan changes only affect later deposits).
 * Returns the number of deposits re-allocated.
 */
export async function reallocateMonth(pool: Pool, month: unknown): Promise<number> {
  const m = normalizeMonth(month);
  return withTransaction(pool, (client) => reallocateMonthTx(client, m));
}

/** Budget vs. funded vs. remaining per category for a month. */
export async function getMonthFunding(pool: Pool, month: unknown): Promise<MonthFundingRow[]> {
  const m = normalizeMonth(month);
  const { rows } = await pool.query<FundingRow>(
    `SELECT category_id, name, is_misc, sort_order, budget_cents, funded_cents, remaining_cents
     FROM category_month_funding
     WHERE month = $1
     ORDER BY is_misc, sort_order, name`,
    [m]
  );
  return rows.map((r) => ({
    categoryId: r.category_id,
    name: r.name,
    isMisc: r.is_misc,
    sortOrder: r.sort_order,
    budgetCents: r.budget_cents,
    fundedCents: r.funded_cents,
    remainingCents: r.remaining_cents,
  }));
}
