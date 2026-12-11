-- Envelope budgeting register: PostgreSQL DDL (v3: per-month dollar budgets)
--
-- WARNING: the DROP section below deletes every table in this schema and all
-- of its data. Remove or comment it out if you are running against a database
-- that holds data you want to keep.
--
-- Conventions
--   * Money is integer cents. Positive = money in, negative = money out.
--   * Balances are derived with SUM(); nothing stores a running balance.
--   * Budget months are stored as the first day of the month.
--   * Each category has a fixed budget (cents) per month. Deposits are spread
--     across the categories in proportion to what each still needs that month;
--     once every budget is fully funded, further deposits go to Misc.

BEGIN;

-- ---------------------------------------------------------------------------
-- Drop anything from a previous run (dependency order: views, tables, functions, types)
-- ---------------------------------------------------------------------------
DROP VIEW IF EXISTS category_month_funding;
DROP VIEW IF EXISTS category_month_activity;
DROP VIEW IF EXISTS category_balances;
DROP VIEW IF EXISTS account_balances;

-- CASCADE also removes the constraint triggers attached to these tables.
DROP TABLE IF EXISTS splits          CASCADE;
DROP TABLE IF EXISTS transactions    CASCADE;
DROP TABLE IF EXISTS category_months CASCADE;
DROP TABLE IF EXISTS categories      CASCADE;
DROP TABLE IF EXISTS accounts        CASCADE;

DROP FUNCTION IF EXISTS allocate_deposit(date, integer);
DROP FUNCTION IF EXISTS apply_plan_forward(date, date);
DROP FUNCTION IF EXISTS roll_forward_month(date);
DROP FUNCTION IF EXISTS check_month_plan();
DROP FUNCTION IF EXISTS check_txn_splits();

DROP TYPE IF EXISTS cleared_status;
DROP TYPE IF EXISTS txn_kind;
DROP TYPE IF EXISTS account_type;

-- ---------------------------------------------------------------------------
-- Types
-- ---------------------------------------------------------------------------
CREATE TYPE account_type AS ENUM
    ('checking', 'savings', 'credit_card', 'cash', 'loan', 'other');

CREATE TYPE txn_kind AS ENUM (
    'normal',         -- purchase or other single-account entry, split across categories
    'deposit',        -- income; splits come from allocate_deposit()
    'transfer',       -- one half of an account-to-account transfer (no splits)
    'envelope_move'   -- category-to-category move (no account, total = 0)
);

CREATE TYPE cleared_status AS ENUM ('uncleared', 'cleared', 'reconciled');

-- ---------------------------------------------------------------------------
-- Accounts: where the money physically is.
-- ---------------------------------------------------------------------------
CREATE TABLE accounts (
    id                     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name                   text           NOT NULL UNIQUE,
    type                   account_type   NOT NULL,
    opening_balance_cents  integer        NOT NULL DEFAULT 0,
    is_closed              boolean        NOT NULL DEFAULT false,
    created_at             timestamptz    NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Categories: envelope identity only. Per-month settings (budget amount, Misc,
-- ordering) live in category_months.
-- ---------------------------------------------------------------------------
CREATE TABLE categories (
    id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name       text    NOT NULL UNIQUE,
    is_active  boolean NOT NULL DEFAULT true   -- false = retired for good
);

-- ---------------------------------------------------------------------------
-- Category months: which envelopes exist in a given month and how much each
-- one is budgeted for. A row means "in that month's budget"; no row means not.
-- ---------------------------------------------------------------------------
CREATE TABLE category_months (
    month         date    NOT NULL
                  CONSTRAINT month_is_first_of_month
                  CHECK (month = date_trunc('month', month)::date),
    category_id   integer NOT NULL REFERENCES categories (id) ON DELETE CASCADE,
    budget_cents  integer NOT NULL DEFAULT 0
                  CONSTRAINT cm_budget_nonnegative CHECK (budget_cents >= 0),
    is_misc       boolean NOT NULL DEFAULT false,  -- receives overflow and rounding remainder
    sort_order    integer NOT NULL DEFAULT 0,
    PRIMARY KEY (month, category_id),
    CONSTRAINT misc_has_no_budget CHECK (NOT is_misc OR budget_cents = 0)
);

-- At most one Misc category per month.
CREATE UNIQUE INDEX only_one_misc_per_month ON category_months (month) WHERE is_misc;
CREATE INDEX cm_category_idx ON category_months (category_id);

-- ---------------------------------------------------------------------------
-- Transactions: register entry header.
-- ---------------------------------------------------------------------------
CREATE TABLE transactions (
    id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id    integer        REFERENCES accounts (id) ON DELETE RESTRICT,  -- NULL only for envelope_move
    kind          txn_kind       NOT NULL DEFAULT 'normal',
    txn_date      date           NOT NULL,
    payee         text,
    memo          text,
    check_number  text,
    total_cents   integer        NOT NULL,            -- signed, as it affects the account
    cleared       cleared_status NOT NULL DEFAULT 'uncleared',
    transfer_id   uuid,                               -- both halves of a transfer share this
    import_key    text,                               -- de-dupe key for QIF/OFX/CSV imports
    created_at    timestamptz    NOT NULL DEFAULT now(),
    updated_at    timestamptz    NOT NULL DEFAULT now(),

    CONSTRAINT account_required_unless_envelope_move
        CHECK ((kind = 'envelope_move') = (account_id IS NULL)),
    CONSTRAINT transfer_has_transfer_id
        CHECK ((kind = 'transfer') = (transfer_id IS NOT NULL)),
    CONSTRAINT envelope_move_total_zero
        CHECK (kind <> 'envelope_move' OR total_cents = 0)
);

CREATE INDEX txn_account_date_idx ON transactions (account_id, txn_date);
CREATE INDEX txn_transfer_idx     ON transactions (transfer_id);
CREATE INDEX txn_kind_date_idx    ON transactions (kind, txn_date);
CREATE UNIQUE INDEX txn_import_key_idx
    ON transactions (account_id, import_key) WHERE import_key IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Splits: how a transaction is divided across categories.
-- ---------------------------------------------------------------------------
CREATE TABLE splits (
    id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transaction_id  integer NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
    category_id     integer NOT NULL REFERENCES categories (id)   ON DELETE RESTRICT,
    amount_cents    integer NOT NULL CONSTRAINT split_nonzero CHECK (amount_cents <> 0),
    memo            text
);

CREATE INDEX split_txn_idx      ON splits (transaction_id);
CREATE INDEX split_category_idx ON splits (category_id);

-- ---------------------------------------------------------------------------
-- Cross-row rule, checked at COMMIT (deferred) so a transaction and its splits
-- can be inserted in any order within one database transaction:
--   normal / deposit : SUM(splits) = total_cents (so at least one split)
--   envelope_move    : SUM(splits) = 0, at least one split
--   transfer         : no splits at all
-- ---------------------------------------------------------------------------
CREATE FUNCTION check_txn_splits() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    tid   integer;
    k     txn_kind;
    tot   integer;
    n     bigint;
    s     bigint;
BEGIN
    IF TG_TABLE_NAME = 'splits' THEN
        IF TG_OP = 'DELETE' THEN tid := OLD.transaction_id; ELSE tid := NEW.transaction_id; END IF;
    ELSE
        tid := NEW.id;
    END IF;

    SELECT kind, total_cents INTO k, tot FROM transactions WHERE id = tid;
    IF NOT FOUND THEN
        RETURN NULL;  -- transaction was deleted (cascade); nothing to check
    END IF;

    SELECT count(*), COALESCE(sum(amount_cents), 0) INTO n, s
    FROM splits WHERE transaction_id = tid;

    IF k = 'transfer' THEN
        IF n <> 0 THEN
            RAISE EXCEPTION 'transaction % is a transfer and must have no splits', tid;
        END IF;
    ELSIF n = 0 THEN
        RAISE EXCEPTION 'transaction % must have at least one split', tid;
    ELSIF s <> tot THEN
        RAISE EXCEPTION 'splits for transaction % sum to % but total is %', tid, s, tot;
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER txn_splits_balanced
    AFTER INSERT OR UPDATE ON transactions
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION check_txn_splits();

CREATE CONSTRAINT TRIGGER split_balanced
    AFTER INSERT OR UPDATE OR DELETE ON splits
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION check_txn_splits();

-- ---------------------------------------------------------------------------
-- Month plan rule, checked at COMMIT (deferred) so a whole month's plan can be
-- rewritten in one database transaction. A month that has any rows must have
-- exactly one Misc category. A month with no rows simply has no plan yet.
-- Budgets may total any amount.
-- ---------------------------------------------------------------------------
CREATE FUNCTION check_month_plan() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    m     date := COALESCE(NEW.month, OLD.month);
    n     bigint;
    misc  bigint;
BEGIN
    SELECT count(*), count(*) FILTER (WHERE is_misc)
      INTO n, misc
      FROM category_months WHERE month = m;

    IF n = 0 THEN RETURN NULL; END IF;   -- month has no plan (yet)
    IF misc <> 1 THEN
        RAISE EXCEPTION 'budget month % must have exactly one Misc category (has %)', m, misc;
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER month_plan_valid
    AFTER INSERT OR UPDATE OR DELETE ON category_months
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION check_month_plan();

-- ---------------------------------------------------------------------------
-- Start a new month from the most recent earlier plan (active categories only).
-- Returns the number of rows created; 0 if the month already has a plan or
-- there is no earlier plan to copy.
-- ---------------------------------------------------------------------------
CREATE FUNCTION roll_forward_month(target date) RETURNS integer
LANGUAGE sql AS $$
    WITH ins AS (
        INSERT INTO category_months (month, category_id, budget_cents, is_misc, sort_order)
        SELECT date_trunc('month', target)::date,
               cm.category_id, cm.budget_cents, cm.is_misc, cm.sort_order
        FROM category_months cm
        JOIN categories c ON c.id = cm.category_id AND c.is_active
        WHERE cm.month = (SELECT max(month) FROM category_months
                          WHERE month < date_trunc('month', target)::date)
        ON CONFLICT DO NOTHING
        RETURNING 1
    )
    SELECT count(*)::int FROM ins;
$$;

-- ---------------------------------------------------------------------------
-- Overwrite every existing later month's plan with the source month's plan.
-- Months with no plan are left alone (roll_forward_month fills them on first
-- use). Retired categories are skipped. Returns the number of months rewritten.
-- Call inside a database transaction; plan validation fires at COMMIT.
-- ---------------------------------------------------------------------------
CREATE FUNCTION apply_plan_forward(source date, through date DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    src  date := date_trunc('month', source)::date;
    thru date := date_trunc('month', through)::date;  -- stays NULL if through is NULL
    m    date;
    cnt  integer := 0;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM category_months WHERE month = src) THEN
        RAISE EXCEPTION 'budget month % has no plan to apply forward', src;
    END IF;

    FOR m IN
        SELECT DISTINCT month FROM category_months
        WHERE month > src AND (thru IS NULL OR month <= thru)
        ORDER BY month
    LOOP
        DELETE FROM category_months WHERE month = m;

        INSERT INTO category_months (month, category_id, budget_cents, is_misc, sort_order)
        SELECT m, cm.category_id, cm.budget_cents, cm.is_misc, cm.sort_order
        FROM category_months cm
        JOIN categories c ON c.id = cm.category_id AND c.is_active
        WHERE cm.month = src;

        cnt := cnt + 1;
    END LOOP;

    RETURN cnt;
END;
$$;

-- ---------------------------------------------------------------------------
-- Deposit allocation. Given a deposit's date and amount, returns the split rows
-- (category_id, amount_cents) to insert for it. It does not insert anything.
--
--   * The month is the deposit's txn_date month. If it has no plan, the plan is
--     rolled forward from the most recent earlier month.
--   * Each non-Misc category "needs" budget_cents minus what deposits in that
--     month have already given it.
--   * If the deposit covers everything still needed, every category is filled
--     to its budget and the rest goes to Misc.
--   * Otherwise the deposit is spread across categories in proportion to what
--     each still needs, rounded down to whole cents. The leftover cents go to
--     Misc. (Because every category is funded at the same rate, this is the
--     same as splitting by budget.)
--   * Categories receiving nothing are omitted (splits cannot be zero).
--
-- Run it in the same database transaction as the inserts. It locks the month's
-- plan rows so two simultaneous deposits cannot both see the same funding.
-- When editing an existing deposit, delete its old splits first (same
-- transaction), then call this.
-- ---------------------------------------------------------------------------
CREATE FUNCTION allocate_deposit(p_txn_date date, p_amount_cents integer)
RETURNS TABLE (out_category_id integer, out_amount_cents integer)
LANGUAGE plpgsql AS $$
DECLARE
    m date := date_trunc('month', p_txn_date)::date;
BEGIN
    IF p_amount_cents <= 0 THEN
        RAISE EXCEPTION 'deposit amount must be positive (got %)', p_amount_cents;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM category_months WHERE month = m) THEN
        PERFORM roll_forward_month(m);
        IF NOT EXISTS (SELECT 1 FROM category_months WHERE month = m) THEN
            RAISE EXCEPTION 'budget month % has no plan and no earlier plan to copy', m;
        END IF;
    END IF;

    -- Serialize concurrent deposits into the same month.
    PERFORM 1 FROM category_months WHERE month = m FOR UPDATE;

    RETURN QUERY
    WITH funded AS (
        SELECT s.category_id, SUM(s.amount_cents) AS cents
        FROM splits s
        JOIN transactions t ON t.id = s.transaction_id
        WHERE t.kind = 'deposit'
          AND t.txn_date >= m
          AND t.txn_date <  (m + interval '1 month')::date
        GROUP BY s.category_id
    ),
    need AS (
        SELECT cm.category_id,
               GREATEST(cm.budget_cents - COALESCE(f.cents, 0), 0)::bigint AS rem
        FROM category_months cm
        LEFT JOIN funded f ON f.category_id = cm.category_id
        WHERE cm.month = m AND NOT cm.is_misc
    ),
    tot AS (
        SELECT COALESCE(SUM(rem), 0) AS r FROM need
    ),
    shares AS (
        SELECT n.category_id,
               CASE WHEN t.r = 0                        THEN 0
                    WHEN p_amount_cents::bigint >= t.r  THEN n.rem
                    ELSE p_amount_cents::bigint * n.rem / t.r
               END AS share
        FROM need n CROSS JOIN tot t
    ),
    pos AS (
        SELECT sh.category_id, sh.share FROM shares sh WHERE sh.share > 0
    )
    SELECT p.category_id, p.share::int
    FROM pos p
    UNION ALL
    SELECT mc.category_id,
           (p_amount_cents - COALESCE((SELECT SUM(share) FROM pos), 0))::int
    FROM category_months mc
    WHERE mc.month = m AND mc.is_misc
      AND p_amount_cents - COALESCE((SELECT SUM(share) FROM pos), 0) > 0;
END;
$$;

-- ---------------------------------------------------------------------------
-- Derived balances and activity
-- ---------------------------------------------------------------------------
-- sum() over integer returns bigint, which node-postgres gives you as a
-- string; cast with ::int here or convert in the service.

CREATE VIEW account_balances AS
SELECT a.id AS account_id,
       a.name,
       (a.opening_balance_cents + COALESCE(SUM(t.total_cents), 0))::int AS balance_cents
FROM accounts a
LEFT JOIN transactions t ON t.account_id = a.id
GROUP BY a.id, a.name, a.opening_balance_cents;

-- All-time envelope balance; unspent money carries into later months.
CREATE VIEW category_balances AS
SELECT c.id AS category_id,
       c.name,
       COALESCE(SUM(s.amount_cents), 0)::int AS balance_cents
FROM categories c
LEFT JOIN splits s ON s.category_id = c.id
GROUP BY c.id, c.name;

-- Per-month activity, for the monthly budget screen.
CREATE VIEW category_month_activity AS
SELECT s.category_id,
       date_trunc('month', t.txn_date)::date AS month,
       COALESCE(SUM(s.amount_cents) FILTER (WHERE t.kind = 'deposit'), 0)::int        AS allocated_cents,
       COALESCE(SUM(s.amount_cents) FILTER (WHERE t.kind = 'normal'), 0)::int         AS spent_cents,
       COALESCE(SUM(s.amount_cents) FILTER (WHERE t.kind = 'envelope_move'), 0)::int  AS moved_cents
FROM splits s
JOIN transactions t ON t.id = s.transaction_id
GROUP BY s.category_id, date_trunc('month', t.txn_date);

-- Funding progress per planned category per month: budget vs. deposited so far.
-- Misc rows show a budget of 0 and whatever overflow it has received.
CREATE VIEW category_month_funding AS
SELECT cm.month,
       cm.category_id,
       c.name,
       cm.is_misc,
       cm.sort_order,
       cm.budget_cents,
       COALESCE(a.allocated_cents, 0)                                   AS funded_cents,
       GREATEST(cm.budget_cents - COALESCE(a.allocated_cents, 0), 0)    AS remaining_cents
FROM category_months cm
JOIN categories c ON c.id = cm.category_id
LEFT JOIN category_month_activity a
       ON a.category_id = cm.category_id AND a.month = cm.month;

CREATE INDEX txn_account_date_id ON transactions (account_id, txn_date, id)

COMMIT;