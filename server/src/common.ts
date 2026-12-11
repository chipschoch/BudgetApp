// src/common.ts
//
// Shared pieces: the error type, transaction helpers, and small validators.
// Money is integer cents; dates are 'YYYY-MM-DD' strings.

import pg from 'pg';
import type { Pool, PoolClient } from 'pg';

// Return DATE columns as plain 'YYYY-MM-DD' strings instead of JS Date objects
// (which shift with the server's timezone). This is global to the pg module.
pg.types.setTypeParser(pg.types.builtins.DATE, (value: string) => value);

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ServiceError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
  }
}

type PgErrorInfo = { code: string; constraint?: string | undefined; message: string };

function pgErrorOf(e: unknown): PgErrorInfo | null {
  if (typeof e !== 'object' || e === null) return null;
  const { code, constraint, message } = e as Record<string, unknown>;
  if (typeof code !== 'string' || typeof message !== 'string') return null;
  return { code, constraint: typeof constraint === 'string' ? constraint : undefined, message };
}

/** Turn database errors from our own constraints and SQL functions into ServiceErrors. */
function translateError(e: unknown): unknown {
  if (e instanceof ServiceError) return e;
  const pgErr = pgErrorOf(e);
  if (!pgErr) return e;

  // Unique violation
  if (pgErr.code === '23505') {
    if (pgErr.constraint === 'txn_import_key_idx') {
      return new ServiceError('A transaction with that import key already exists for this account', 409);
    }
    if (pgErr.constraint === 'categories_name_key') {
      return new ServiceError('A category with that name already exists', 409);
    }
    if (pgErr.constraint === 'accounts_name_key') {
      return new ServiceError('An account with that name already exists', 409);
    }
    return new ServiceError('A record with those values already exists', 409);
  }
  // RAISE EXCEPTION from our SQL functions and triggers
  if (pgErr.code === 'P0001') return new ServiceError(pgErr.message, 409);
  return e;
}

// ---------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------

/**
 * Run fn inside BEGIN/COMMIT on one connection. The deferred split and plan
 * validation triggers fire at COMMIT, so their errors surface from here.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw translateError(e);
  } finally {
    client.release();
  }
}

/** Run fn on a pooled connection without a transaction (for reads). */
export async function withClient<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Dates, money and validation
// ---------------------------------------------------------------------------

export function isRealDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** '2026-12-17' -> '2026-12-01' */
export function monthStart(txnDate: string): string {
  return `${txnDate.slice(0, 7)}-01`;
}

/** Accepts 'YYYY-MM' or 'YYYY-MM-DD'; returns the first day of that month. */
export function normalizeMonth(input: unknown): string {
  const s = typeof input === 'string' ? input : '';
  const full = /^\d{4}-\d{2}$/.test(s) ? `${s}-01` : s;
  if (!isRealDate(full)) throw new ServiceError('month must be YYYY-MM or YYYY-MM-DD');
  return monthStart(full);
}

/** null/undefined -> null; a string -> itself; anything else is a 400. */
export function optionalText(field: string, value: unknown, max = 500): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new ServiceError(`${field} must be a string`);
  if (value.length > max) throw new ServiceError(`${field} must be at most ${max} characters`);
  return value;
}

/** 12345 -> '$123.45', -5 -> '-$0.05' */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

// ---------------------------------------------------------------------------
// Shared parsing and lookups used by the transaction services
// ---------------------------------------------------------------------------

export type ClearedStatus = 'uncleared' | 'cleared' | 'reconciled';

export const CLEARED_STATUSES: readonly ClearedStatus[] = ['uncleared', 'cleared', 'reconciled'];

export const INT4_MAX = 2147483647;

/** undefined -> undefined; a valid status -> itself; anything else is a 400. */
export function parseCleared(raw: unknown, field = 'cleared'): ClearedStatus | undefined {
  if (raw === undefined) return undefined;
  const match = CLEARED_STATUSES.find((c) => c === raw);
  if (!match) throw new ServiceError(`${field} must be one of: ${CLEARED_STATUSES.join(', ')}`);
  return match;
}

/** A positive integer id from a request body. */
export function parseRecordId(field: string, raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0 || raw > INT4_MAX) {
    throw new ServiceError(`${field} must be a positive integer`);
  }
  return raw;
}

/** Cents that must be greater than zero. */
export function parsePositiveCents(field: string, raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0 || raw > INT4_MAX) {
    throw new ServiceError(`${field} must be a positive integer number of cents`);
  }
  return raw;
}

/** Cents that may be negative but not zero. */
export function parseSignedCents(field: string, raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw === 0 || Math.abs(raw) > INT4_MAX) {
    throw new ServiceError(`${field} must be a non-zero integer number of cents`);
  }
  return raw;
}

export async function assertAccountOpen(client: PoolClient, accountId: number): Promise<void> {
  const { rows } = await client.query<{ is_closed: boolean }>(
    'SELECT is_closed FROM accounts WHERE id = $1',
    [accountId]
  );
  const account = rows[0];
  if (!account) throw new ServiceError(`account ${accountId} not found`, 404);
  if (account.is_closed) throw new ServiceError(`account ${accountId} is closed`, 409);
}

/**
 * Every category must exist and be active, except ids listed in allowInactive
 * (for example a category an existing transaction already uses).
 */
export async function assertCategoriesUsable(
  client: PoolClient,
  ids: readonly number[],
  opts: { allowInactive?: ReadonlySet<number> } = {}
): Promise<void> {
  const unique = [...new Set(ids)];
  const { rows } = await client.query<{ id: number; name: string; is_active: boolean }>(
    'SELECT id, name, is_active FROM categories WHERE id = ANY($1::int[])',
    [unique]
  );
  const byId = new Map(rows.map((r) => [r.id, r] as const));
  for (const id of unique) {
    const cat = byId.get(id);
    if (!cat) throw new ServiceError(`category ${id} not found`, 404);
    if (!cat.is_active && !opts.allowInactive?.has(id)) {
      throw new ServiceError(`category "${cat.name}" is inactive`, 409);
    }
  }
}

const KIND_ENDPOINTS: Record<string, string> = {
  deposit: '/deposits',
  normal: '/purchases',
  transfer: '/transfers',
  envelope_move: '/envelope-moves',
};

/** The error for using a transaction through the wrong kind's endpoint. */
export function wrongKindError(id: number, kind: string): ServiceError {
  const endpoint = KIND_ENDPOINTS[kind];
  const hint = endpoint ? `; use ${endpoint}` : '';
  return new ServiceError(`transaction ${id} is a ${kind} transaction${hint}`, 409);
}
