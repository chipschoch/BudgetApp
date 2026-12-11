// src/accountService.ts
//
// Account management: list, create, update, close, reopen.
//
// Accounts are where money physically lives (checking, savings, credit cards,
// and so on). Balances are derived from the opening balance plus transactions
// (the account_balances view); nothing here stores a balance.
//
// Accounts are never deleted, because transactions reference them. Close an
// account instead: it stays in the history but can't take new deposits.

import type { Pool, PoolClient } from 'pg';
import { ServiceError, formatCents, withClient, withTransaction } from './common.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const ACCOUNT_TYPES = ['checking', 'savings', 'credit_card', 'cash', 'loan', 'other'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export interface Account {
  id: number;
  name: string;
  type: AccountType;
  openingBalanceCents: number;
  balanceCents: number; // opening balance plus all transactions
  isClosed: boolean;
  createdAt: string; // ISO 8601
}

export interface NewAccount {
  name: string;
  type: AccountType;
  openingBalanceCents?: number; // may be negative (credit cards, loans); default 0
}

/** Only the fields present are changed. */
export interface AccountPatch {
  name?: string;
  type?: AccountType;
  openingBalanceCents?: number;
}

type AccountRow = {
  id: number;
  name: string;
  type: AccountType;
  opening_balance_cents: number;
  balance_cents: number;
  is_closed: boolean;
  created_at: Date;
};

const NAME_MAX = 100;
const INT4_MIN = -2147483648;
const INT4_MAX = 2147483647;

// ---------------------------------------------------------------------------
// Validation and mapping
// ---------------------------------------------------------------------------

function toAccount(r: AccountRow): Account {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    openingBalanceCents: r.opening_balance_cents,
    balanceCents: r.balance_cents,
    isClosed: r.is_closed,
    createdAt: r.created_at.toISOString(),
  };
}

/** Trim, collapse inner whitespace, and require a sensible length. */
function parseName(raw: unknown): string {
  if (typeof raw !== 'string') throw new ServiceError('name must be a string');
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name.length === 0) throw new ServiceError('name must not be empty');
  if (name.length > NAME_MAX) throw new ServiceError(`name must be at most ${NAME_MAX} characters`);
  return name;
}

function parseType(raw: unknown): AccountType {
  const match = ACCOUNT_TYPES.find((t) => t === raw);
  if (!match) throw new ServiceError(`type must be one of: ${ACCOUNT_TYPES.join(', ')}`);
  return match;
}

function parseOpeningBalance(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < INT4_MIN || raw > INT4_MAX) {
    throw new ServiceError('openingBalanceCents must be an integer number of cents');
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const SELECT_ACCOUNT = `
  SELECT a.id, a.name, a.type, a.opening_balance_cents, b.balance_cents,
         a.is_closed, a.created_at
  FROM accounts a
  JOIN account_balances b ON b.account_id = a.id`;

async function loadAccount(client: PoolClient, id: number): Promise<Account> {
  const { rows } = await client.query<AccountRow>(`${SELECT_ACCOUNT} WHERE a.id = $1`, [id]);
  const row = rows[0];
  if (!row) throw new ServiceError(`account ${id} not found`, 404);
  return toAccount(row);
}

/** Case-insensitive duplicate check (the table's UNIQUE is case-sensitive). */
async function assertNameFree(client: PoolClient, name: string, exceptId?: number): Promise<void> {
  const { rows } = await client.query<{ id: number }>(
    `SELECT id FROM accounts WHERE lower(name) = lower($1) AND id <> COALESCE($2::int, -1)`,
    [name, exceptId ?? null]
  );
  if (rows.length > 0) throw new ServiceError(`An account named "${name}" already exists`, 409);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Open accounts by default; pass includeClosed to see closed ones too. */
export async function listAccounts(
  pool: Pool,
  opts: { includeClosed?: boolean } = {}
): Promise<Account[]> {
  const { rows } = await pool.query<AccountRow>(
    `${SELECT_ACCOUNT}
     WHERE ($1::boolean OR NOT a.is_closed)
     ORDER BY a.is_closed, lower(a.name)`,
    [opts.includeClosed === true]
  );
  return rows.map(toAccount);
}

export async function getAccount(pool: Pool, id: number): Promise<Account> {
  return withClient(pool, (client) => loadAccount(client, id));
}

export async function createAccount(pool: Pool, input: NewAccount): Promise<Account> {
  const name = parseName(input.name);
  const type = parseType(input.type);
  const openingBalanceCents =
    input.openingBalanceCents === undefined ? 0 : parseOpeningBalance(input.openingBalanceCents);

  return withTransaction(pool, async (client) => {
    await assertNameFree(client, name);
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO accounts (name, type, opening_balance_cents)
       VALUES ($1, $2::account_type, $3)
       RETURNING id`,
      [name, type, openingBalanceCents]
    );
    const created = rows[0];
    if (!created) throw new Error('insert returned no row');
    return loadAccount(client, created.id);
  });
}

/**
 * Edit an account's name, type or opening balance. Changing the opening
 * balance changes the account's current balance by the same amount.
 */
export async function updateAccount(pool: Pool, id: number, patch: AccountPatch): Promise<Account> {
  if (
    patch.name === undefined &&
    patch.type === undefined &&
    patch.openingBalanceCents === undefined
  ) {
    throw new ServiceError('Provide at least one of: name, type, openingBalanceCents');
  }

  return withTransaction(pool, async (client) => {
    const cur = await client.query<{ name: string; type: AccountType; opening_balance_cents: number }>(
      'SELECT name, type, opening_balance_cents FROM accounts WHERE id = $1 FOR UPDATE',
      [id]
    );
    const old = cur.rows[0];
    if (!old) throw new ServiceError(`account ${id} not found`, 404);

    const name = patch.name !== undefined ? parseName(patch.name) : old.name;
    const type = patch.type !== undefined ? parseType(patch.type) : old.type;
    const openingBalanceCents =
      patch.openingBalanceCents !== undefined
        ? parseOpeningBalance(patch.openingBalanceCents)
        : old.opening_balance_cents;

    if (name !== old.name) await assertNameFree(client, name, id);

    await client.query(
      `UPDATE accounts
       SET name = $2, type = $3::account_type, opening_balance_cents = $4
       WHERE id = $1`,
      [id, name, type, openingBalanceCents]
    );
    return loadAccount(client, id);
  });
}

/**
 * Close an account. Refused (409) unless its balance is zero, so money is
 * never stranded in an account that can't be used. Closed accounts keep all
 * their history but cannot receive new deposits.
 */
export async function closeAccount(pool: Pool, id: number): Promise<Account> {
  return withTransaction(pool, async (client) => {
    // This lock also makes concurrent inserts of transactions for the account
    // wait (their foreign-key check needs a conflicting lock), so the balance
    // read below can't be stale.
    const cur = await client.query<{ is_closed: boolean }>(
      'SELECT is_closed FROM accounts WHERE id = $1 FOR UPDATE',
      [id]
    );
    const row = cur.rows[0];
    if (!row) throw new ServiceError(`account ${id} not found`, 404);

    const account = await loadAccount(client, id);
    if (row.is_closed) return account;

    if (account.balanceCents !== 0) {
      throw new ServiceError(
        `Account has a balance of ${formatCents(account.balanceCents)}; move it out before closing`,
        409
      );
    }

    await client.query('UPDATE accounts SET is_closed = true WHERE id = $1', [id]);
    return loadAccount(client, id);
  });
}

export async function reopenAccount(pool: Pool, id: number): Promise<Account> {
  return withTransaction(pool, async (client) => {
    const cur = await client.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [id]);
    if (cur.rows.length === 0) throw new ServiceError(`account ${id} not found`, 404);

    await client.query('UPDATE accounts SET is_closed = false WHERE id = $1', [id]);
    return loadAccount(client, id);
  });
}
