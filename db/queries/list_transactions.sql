DROP FUNCTION IF EXISTS list_transactions(int, text, txn_kind, text, int, int);

CREATE OR REPLACE FUNCTION list_transactions(
  p_account_id int       DEFAULT NULL,
  p_date_range text      DEFAULT 'date-all',
  p_kind       txn_kind  DEFAULT NULL,
  p_direction  text      DEFAULT 'desc',
  p_limit      int       DEFAULT 500,
  p_offset     int       DEFAULT 0
)
RETURNS TABLE (
  id                    int,
  kind                  txn_kind,
  account_id            int,
  account_name          text,
  txn_date              date,
  payee                 text,
  memo                  text,
  check_number          text,
  total_cents           int,
  balance_cents         bigint,
  cleared               cleared_status,
  transfer_id           uuid,
  transfer_account_name text,
  categories            json
)
LANGUAGE plpgsql
STABLE
AS $$
#variable_conflict use_column
DECLARE
  v_today date := current_date;
  v_from  date;   -- inclusive
  v_to    date;   -- exclusive
BEGIN
  IF lower(p_direction) NOT IN ('asc', 'desc') THEN
    RAISE EXCEPTION 'invalid direction: %', p_direction USING ERRCODE = '22023';
  END IF;

  CASE p_date_range
    WHEN 'date-all' THEN
      v_from := NULL; v_to := NULL;
    WHEN 'date-this-month' THEN
      v_from := date_trunc('month', v_today)::date;
      v_to   := (date_trunc('month', v_today) + interval '1 month')::date;
    WHEN 'date-last-month' THEN
      v_from := (date_trunc('month', v_today) - interval '1 month')::date;
      v_to   := date_trunc('month', v_today)::date;
    WHEN 'date-last-30' THEN
      v_from := v_today - 30;
      v_to   := v_today + 1;
    WHEN 'date-last-60' THEN
      v_from := v_today - 60;
      v_to   := v_today + 1;
    WHEN 'date-last-90' THEN
      v_from := v_today - 90;
      v_to   := v_today + 1;
    WHEN 'date-last-12-month' THEN
      v_from := (v_today - interval '12 months')::date;
      v_to   := v_today + 1;
    WHEN 'date-this-quarter' THEN
      v_from := date_trunc('quarter', v_today)::date;
      v_to   := (date_trunc('quarter', v_today) + interval '3 months')::date;
    WHEN 'date-last-quarter' THEN
      v_from := (date_trunc('quarter', v_today) - interval '3 months')::date;
      v_to   := date_trunc('quarter', v_today)::date;
    WHEN 'date-this-year' THEN
      v_from := date_trunc('year', v_today)::date;
      v_to   := (date_trunc('year', v_today) + interval '1 year')::date;
    WHEN 'date-last-year' THEN
      v_from := (date_trunc('year', v_today) - interval '1 year')::date;
      v_to   := date_trunc('year', v_today)::date;
    ELSE
      RAISE EXCEPTION 'invalid date range: %', p_date_range USING ERRCODE = '22023';
  END CASE;

  RETURN QUERY
  WITH ledger AS (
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
     WHERE t.account_id = p_account_id
  )
  SELECT t.id, t.kind, t.account_id, a.name, t.txn_date,
         t.payee, t.memo, t.check_number, t.total_cents, l.balance_cents,
         t.cleared, t.transfer_id,
         (SELECT a2.name
            FROM transactions t2
            JOIN accounts a2 ON a2.id = t2.account_id
           WHERE t2.transfer_id = t.transfer_id AND t2.id <> t.id
           LIMIT 1),
         COALESCE(
           (SELECT json_agg(json_build_object(
                     'categoryId', s.category_id,
                     'name', c.name,
                     'amountCents', s.amount_cents,
                     'memo', s.memo) ORDER BY s.id)
              FROM splits s JOIN categories c ON c.id = s.category_id
             WHERE s.transaction_id = t.id),
           '[]'::json)
    FROM transactions t
    LEFT JOIN accounts a ON a.id = t.account_id
    LEFT JOIN ledger l ON l.id = t.id
   WHERE (p_account_id IS NULL OR t.account_id = p_account_id)
     AND (v_from IS NULL OR (t.txn_date >= v_from AND t.txn_date < v_to))
     AND (p_kind IS NULL OR t.kind = p_kind)
   ORDER BY CASE WHEN lower(p_direction) = 'asc' THEN t.txn_date END ASC,
            CASE WHEN lower(p_direction) = 'asc' THEN t.id END ASC,
            t.txn_date DESC,
            t.id DESC
   LIMIT p_limit OFFSET p_offset;
END;
$$;