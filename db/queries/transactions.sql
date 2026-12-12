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
        WHERE t.account_id = 1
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
                        'amountCents', s.amount_cents) ORDER BY s.id)
                 FROM splits s JOIN categories c ON c.id = s.category_id
                WHERE s.transaction_id = t.id),
              '[]'::json) AS categories
       FROM transactions t
       LEFT JOIN accounts a ON a.id = t.account_id
       LEFT JOIN ledger l ON l.id = t.id
      WHERE (t.account_id = 1)
        AND (t.txn_date >= '2026-01-01'::date AND t.txn_date < ('2026-01-01'::date + interval '12 month'))
      ORDER BY t.txn_date ASC, t.id ASC
      LIMIT 500;