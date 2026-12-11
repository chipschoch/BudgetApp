// src/planService.ts
//
// Monthly budget plans (the category_months table): which categories are in a
// month's budget, how much each is budgeted for, and which one is Misc.
//
// A month with no rows has no plan yet. Saving a plan replaces the month's
// rows in one database transaction; the deferred trigger then double-checks
// that the month has exactly one Misc category.
//
// Changing a plan only affects deposits allocated afterward. Existing
// deposits keep the splits they already have; call reallocateMonth (in the
// deposit service) if you want them redistributed under the new plan.

import type { Pool, PoolClient } from 'pg';
import { ServiceError, normalizeMonth, withClient, withTransaction } from './common.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PlanItem {
  categoryId: number;
  name: string;
  budgetCents: number;
  isMisc: boolean;
  sortOrder: number;
}

export interface MonthPlan {
  month: string; // first of the month, YYYY-MM-DD
  exists: boolean; // false when the month has no plan yet
  items: PlanItem[];
  totalBudgetCents: number;
  depositCount: number; // deposits already dated in this month
}

export interface PlanItemInput {
  categoryId: number;
  budgetCents?: number; // default 0; must be 0 for the Misc category
  isMisc?: boolean; // default false
  sortOrder?: number; // default: position in the list
}

export interface SavePlanInput {
  items: PlanItemInput[];
  /** Also overwrite the plan of every later month that already has one. */
  applyForward?: boolean;
  /** With applyForward: stop at this month (YYYY-MM or YYYY-MM-DD, inclusive). */
  through?: string;
}

export interface RemovedWithBalance {
  categoryId: number;
  name: string;
  balanceCents: number;
}

export interface SavePlanResult {
  plan: MonthPlan;
  /** Later months whose plans were overwritten (0 unless applyForward). */
  monthsUpdated: number;
  /** Categories dropped from this month that still hold money, for the UI to flag. */
  removedWithBalance: RemovedWithBalance[];
}

export interface PlannedMonth {
  month: string;
  categoryCount: number;
  totalBudgetCents: number;
}

type PlanRow = {
  category_id: number;
  name: string;
  budget_cents: number;
  is_misc: boolean;
  sort_order: number;
};

type ValidItem = {
  categoryId: number;
  budgetCents: number;
  isMisc: boolean;
  sortOrder: number;
};

const MAX_ITEMS = 500;
const INT4_MAX = 2147483647;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function parseItems(raw: unknown): ValidItem[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ServiceError('items must be a non-empty array');
  }
  if (raw.length > MAX_ITEMS) throw new ServiceError(`items must have at most ${MAX_ITEMS} entries`);

  const seen = new Set<number>();
  const out: ValidItem[] = [];

  raw.forEach((entry: unknown, index: number) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ServiceError(`items[${index}] must be an object`);
    }
    const e = entry as Record<string, unknown>;

    const categoryId = e.categoryId;
    if (typeof categoryId !== 'number' || !Number.isSafeInteger(categoryId) || categoryId <= 0) {
      throw new ServiceError(`items[${index}].categoryId must be a positive integer`);
    }
    if (seen.has(categoryId)) throw new ServiceError(`category ${categoryId} appears more than once`);
    seen.add(categoryId);

    const budget = e.budgetCents === undefined ? 0 : e.budgetCents;
    if (
      typeof budget !== 'number' ||
      !Number.isSafeInteger(budget) ||
      budget < 0 ||
      budget > INT4_MAX
    ) {
      throw new ServiceError(`items[${index}].budgetCents must be a non-negative integer number of cents`);
    }

    const isMisc = e.isMisc === undefined ? false : e.isMisc;
    if (typeof isMisc !== 'boolean') throw new ServiceError(`items[${index}].isMisc must be true or false`);
    if (isMisc && budget !== 0) {
      throw new ServiceError('The Misc category takes the remainder and must have a budget of 0');
    }

    const sortOrder = e.sortOrder === undefined ? index : e.sortOrder;
    if (typeof sortOrder !== 'number' || !Number.isSafeInteger(sortOrder) || Math.abs(sortOrder) > INT4_MAX) {
      throw new ServiceError(`items[${index}].sortOrder must be an integer`);
    }

    out.push({ categoryId, budgetCents: budget, isMisc, sortOrder });
  });

  const miscCount = out.filter((i) => i.isMisc).length;
  if (miscCount !== 1) {
    throw new ServiceError(`A plan must have exactly one Misc category (got ${miscCount})`);
  }
  return out;
}

/** Every category must exist and be active. */
async function assertCategoriesUsable(client: PoolClient, ids: number[]): Promise<void> {
  const { rows } = await client.query<{ id: number; name: string; is_active: boolean }>(
    'SELECT id, name, is_active FROM categories WHERE id = ANY($1::int[])',
    [ids]
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const id of ids) {
    const cat = byId.get(id);
    if (!cat) throw new ServiceError(`category ${id} not found`, 404);
    if (!cat.is_active) {
      throw new ServiceError(`category "${cat.name}" is inactive; reactivate it before adding it to a plan`, 409);
    }
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

async function loadPlan(client: PoolClient, month: string): Promise<MonthPlan> {
  const { rows } = await client.query<PlanRow>(
    `SELECT cm.category_id, c.name, cm.budget_cents, cm.is_misc, cm.sort_order
     FROM category_months cm
     JOIN categories c ON c.id = cm.category_id
     WHERE cm.month = $1::date
     ORDER BY cm.is_misc, cm.sort_order, lower(c.name)`,
    [month]
  );
  const deposits = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n
     FROM transactions
     WHERE kind = 'deposit'
       AND txn_date >= $1::date
       AND txn_date <  ($1::date + interval '1 month')`,
    [month]
  );

  const items: PlanItem[] = rows.map((r) => ({
    categoryId: r.category_id,
    name: r.name,
    budgetCents: r.budget_cents,
    isMisc: r.is_misc,
    sortOrder: r.sort_order,
  }));

  return {
    month,
    exists: items.length > 0,
    items,
    totalBudgetCents: items.reduce((sum, i) => sum + i.budgetCents, 0),
    depositCount: deposits.rows[0]?.n ?? 0,
  };
}

/** Resolve the optional `through` month; it must not be before the source month. */
function parseThrough(month: string, through: unknown): string | null {
  if (through === undefined || through === null) return null;
  const t = normalizeMonth(through);
  if (t < month) throw new ServiceError('through must not be before the month being saved');
  return t;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** A month's plan. A month with no plan returns exists: false and no items. */
export async function getPlan(pool: Pool, month: unknown): Promise<MonthPlan> {
  const m = normalizeMonth(month);
  return withClient(pool, (client) => loadPlan(client, m));
}

/** Every month that has a plan, oldest first, for a month picker. */
export async function listPlannedMonths(pool: Pool): Promise<PlannedMonth[]> {
  const { rows } = await pool.query<{ month: string; category_count: number; total_budget_cents: number }>(
    `SELECT month,
            count(*)::int AS category_count,
            COALESCE(sum(budget_cents), 0)::float8 AS total_budget_cents
     FROM category_months
     GROUP BY month
     ORDER BY month`
  );
  return rows.map((r) => ({
    month: r.month,
    categoryCount: r.category_count,
    totalBudgetCents: r.total_budget_cents,
  }));
}

/**
 * Replace a month's plan. Optionally copy it over every later month that
 * already has a plan (months with no plan are left alone; they are created
 * from the nearest earlier plan when first used).
 */
export async function savePlan(pool: Pool, month: unknown, input: SavePlanInput): Promise<SavePlanResult> {
  const m = normalizeMonth(month);
  const items = parseItems(input.items);

  if (input.applyForward !== undefined && typeof input.applyForward !== 'boolean') {
    throw new ServiceError('applyForward must be true or false');
  }
  const applyForward = input.applyForward === true;
  if (!applyForward && input.through !== undefined) {
    throw new ServiceError('through can only be used with applyForward');
  }
  const through = applyForward ? parseThrough(m, input.through) : null;

  return withTransaction(pool, async (client) => {
    await assertCategoriesUsable(client, items.map((i) => i.categoryId));

    // Lock the month (and the months being overwritten) so a deposit being
    // allocated at the same time sees either the old plan or the new one.
    await client.query(
      `SELECT 1 FROM category_months
       WHERE month >= $1::date AND ($2::date IS NULL OR month <= $2::date)
       ORDER BY month
       FOR UPDATE`,
      [m, applyForward ? through : m]
    );

    // Categories leaving this month's plan while still holding money.
    const removed = await client.query<{ category_id: number; name: string; balance_cents: number }>(
      `SELECT b.category_id, b.name, b.balance_cents
       FROM category_months cm
       JOIN category_balances b ON b.category_id = cm.category_id
       WHERE cm.month = $1::date
         AND cm.category_id <> ALL($2::int[])
         AND b.balance_cents <> 0
       ORDER BY lower(b.name)`,
      [m, items.map((i) => i.categoryId)]
    );

    await client.query('DELETE FROM category_months WHERE month = $1::date', [m]);
    await client.query(
      `INSERT INTO category_months (month, category_id, budget_cents, is_misc, sort_order)
       SELECT $1::date, t.category_id, t.budget_cents, t.is_misc, t.sort_order
       FROM unnest($2::int[], $3::int[], $4::boolean[], $5::int[])
            AS t(category_id, budget_cents, is_misc, sort_order)`,
      [
        m,
        items.map((i) => i.categoryId),
        items.map((i) => i.budgetCents),
        items.map((i) => i.isMisc),
        items.map((i) => i.sortOrder),
      ]
    );

    let monthsUpdated = 0;
    if (applyForward) {
      const r = await client.query<{ n: number }>('SELECT apply_plan_forward($1::date, $2::date) AS n', [
        m,
        through,
      ]);
      monthsUpdated = r.rows[0]?.n ?? 0;
    }

    return {
      plan: await loadPlan(client, m),
      monthsUpdated,
      removedWithBalance: removed.rows.map((r) => ({
        categoryId: r.category_id,
        name: r.name,
        balanceCents: r.balance_cents,
      })),
    };
  });
}

/**
 * Which months applying this month's plan forward would overwrite, so the UI
 * can confirm first ("This replaces the plans for Jan to Mar 2027").
 */
export async function previewApplyForward(
  pool: Pool,
  month: unknown,
  through?: unknown
): Promise<{ months: string[] }> {
  const m = normalizeMonth(month);
  const t = parseThrough(m, through);

  const { rows } = await pool.query<{ month: string }>(
    `SELECT DISTINCT month FROM category_months
     WHERE month > $1::date AND ($2::date IS NULL OR month <= $2::date)
     ORDER BY month`,
    [m, t]
  );
  return { months: rows.map((r) => r.month) };
}

/**
 * Start a month's plan as a copy of the most recent earlier plan (retired
 * categories are skipped). 409 if the month already has a plan; 404 if there
 * is nothing earlier to copy.
 */
export async function rollForwardPlan(pool: Pool, month: unknown): Promise<MonthPlan> {
  const m = normalizeMonth(month);

  return withTransaction(pool, async (client) => {
    const existing = await client.query('SELECT 1 FROM category_months WHERE month = $1::date LIMIT 1', [m]);
    if (existing.rows.length > 0) throw new ServiceError(`budget month ${m} already has a plan`, 409);

    const r = await client.query<{ n: number }>('SELECT roll_forward_month($1::date) AS n', [m]);
    if ((r.rows[0]?.n ?? 0) === 0) {
      throw new ServiceError(`no earlier plan to copy into ${m}; create one with PUT`, 404);
    }
    return loadPlan(client, m);
  });
}
