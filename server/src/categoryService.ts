// src/categoryService.ts
//
// Category (envelope) management: list, create, rename, activate, deactivate.
//
// A category is an identity only; which months it appears in, and its budget,
// live in category_months. Creating a category therefore does not add it to
// any month's plan, and activating one does not either.
//
// Categories are never deleted, because splits reference them. Deactivate
// instead: the category stops appearing in new plans, and its history stays.

import type { Pool, PoolClient } from 'pg';
import { ServiceError, formatCents, withClient, withTransaction } from './common.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Category {
  id: number;
  name: string;
  isActive: boolean;
  balanceCents: number; // all-time envelope balance
}

export interface DeactivationResult {
  category: Category;
  /** First-of-month dates (current month onward) whose plans no longer include the category. */
  removedFromMonths: string[];
}

type CategoryRow = {
  id: number;
  name: string;
  is_active: boolean;
  balance_cents: number;
};

const NAME_MAX = 100;

function toCategory(r: CategoryRow): Category {
  return { id: r.id, name: r.name, isActive: r.is_active, balanceCents: r.balance_cents };
}

/** Trim, collapse inner whitespace, and require a sensible length. */
function parseName(raw: unknown): string {
  if (typeof raw !== 'string') throw new ServiceError('name must be a string');
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name.length === 0) throw new ServiceError('name must not be empty');
  if (name.length > NAME_MAX) throw new ServiceError(`name must be at most ${NAME_MAX} characters`);
  return name;
}

async function loadCategory(client: PoolClient, id: number): Promise<Category> {
  const { rows } = await client.query<CategoryRow>(
    `SELECT c.id, c.name, c.is_active, b.balance_cents
     FROM categories c
     JOIN category_balances b ON b.category_id = c.id
     WHERE c.id = $1`,
    [id]
  );
  const row = rows[0];
  if (!row) throw new ServiceError(`category ${id} not found`, 404);
  return toCategory(row);
}

/** Case-insensitive duplicate check (the table's UNIQUE is case-sensitive). */
async function assertNameFree(client: PoolClient, name: string, exceptId?: number): Promise<void> {
  const { rows } = await client.query<{ id: number }>(
    `SELECT id FROM categories WHERE lower(name) = lower($1) AND id <> COALESCE($2::int, -1)`,
    [name, exceptId ?? null]
  );
  if (rows.length > 0) throw new ServiceError(`A category named "${name}" already exists`, 409);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Active categories by default; pass includeInactive to see retired ones too. */
export async function listCategories(
  pool: Pool,
  opts: { includeInactive?: boolean } = {}
): Promise<Category[]> {
  const { rows } = await pool.query<CategoryRow>(
    `SELECT c.id, c.name, c.is_active, b.balance_cents
     FROM categories c
     JOIN category_balances b ON b.category_id = c.id
     WHERE ($1::boolean OR c.is_active)
     ORDER BY c.is_active DESC, lower(c.name)`,
    [opts.includeInactive === true]
  );
  return rows.map(toCategory);
}

export async function getCategory(pool: Pool, id: number): Promise<Category> {
  return withClient(pool, (client) => loadCategory(client, id));
}

export async function createCategory(pool: Pool, input: { name: unknown }): Promise<Category> {
  const name = parseName(input.name);

  return withTransaction(pool, async (client) => {
    await assertNameFree(client, name);
    const { rows } = await client.query<{ id: number }>(
      'INSERT INTO categories (name) VALUES ($1) RETURNING id',
      [name]
    );
    const created = rows[0];
    if (!created) throw new Error('insert returned no row');
    return loadCategory(client, created.id);
  });
}

export async function renameCategory(pool: Pool, id: number, input: { name: unknown }): Promise<Category> {
  const name = parseName(input.name);

  return withTransaction(pool, async (client) => {
    const found = await client.query('SELECT 1 FROM categories WHERE id = $1 FOR UPDATE', [id]);
    if (found.rows.length === 0) throw new ServiceError(`category ${id} not found`, 404);

    await assertNameFree(client, name, id);
    await client.query('UPDATE categories SET name = $2 WHERE id = $1', [id, name]);
    return loadCategory(client, id);
  });
}

/**
 * Bring a retired category back. It is not added to any month's plan; add it
 * through the plan editor for the months where it should receive deposits.
 */
export async function activateCategory(pool: Pool, id: number): Promise<Category> {
  return withTransaction(pool, async (client) => {
    const found = await client.query('SELECT 1 FROM categories WHERE id = $1 FOR UPDATE', [id]);
    if (found.rows.length === 0) throw new ServiceError(`category ${id} not found`, 404);

    await client.query('UPDATE categories SET is_active = true WHERE id = $1', [id]);
    return loadCategory(client, id);
  });
}

/**
 * Retire a category. Refused (409) if
 *   - its all-time balance is not zero (move the money with an envelope move first), or
 *   - it is the Misc category in the plan that is current or upcoming
 *     (choose a different Misc first).
 * On success the category is removed from the current month's plan and every
 * later plan. Earlier months and all past splits are left alone.
 * "Current month" is the database server's current date.
 */
export async function deactivateCategory(pool: Pool, id: number): Promise<DeactivationResult> {
  return withTransaction(pool, async (client) => {
    const found = await client.query<{ is_active: boolean }>(
      'SELECT is_active FROM categories WHERE id = $1 FOR UPDATE',
      [id]
    );
    const row = found.rows[0];
    if (!row) throw new ServiceError(`category ${id} not found`, 404);
    if (!row.is_active) {
      return { category: await loadCategory(client, id), removedFromMonths: [] };
    }

    // Lock this category's plan rows from this month on. A deposit being
    // allocated into those months holds the same locks, so it finishes first.
    await client.query(
      `SELECT 1 FROM category_months
       WHERE category_id = $1 AND month >= date_trunc('month', current_date)::date
       FOR UPDATE`,
      [id]
    );

    // Misc in the plan that the next month would be rolled forward from, or later.
    const misc = await client.query<{ month: string }>(
      `SELECT month FROM category_months
       WHERE category_id = $1 AND is_misc
         AND month >= COALESCE(
               (SELECT max(month) FROM category_months
                WHERE month <= date_trunc('month', current_date)::date),
               date '0001-01-01')
       ORDER BY month
       LIMIT 1`,
      [id]
    );
    const miscMonth = misc.rows[0];
    if (miscMonth) {
      throw new ServiceError(
        `Category is the Misc category for ${miscMonth.month.slice(0, 7)}; choose a different Misc category first`,
        409
      );
    }

    const bal = await client.query<{ balance_cents: number }>(
      'SELECT COALESCE(SUM(amount_cents), 0)::int AS balance_cents FROM splits WHERE category_id = $1',
      [id]
    );
    const balance = bal.rows[0]?.balance_cents ?? 0;
    if (balance !== 0) {
      throw new ServiceError(
        `Category has a balance of ${formatCents(balance)}; move it to another category before deactivating`,
        409
      );
    }

    await client.query('UPDATE categories SET is_active = false WHERE id = $1', [id]);
    const removed = await client.query<{ month: string }>(
      `DELETE FROM category_months
       WHERE category_id = $1 AND month >= date_trunc('month', current_date)::date
       RETURNING month`,
      [id]
    );

    return {
      category: await loadCategory(client, id),
      removedFromMonths: removed.rows.map((r) => r.month).sort(),
    };
  });
}
