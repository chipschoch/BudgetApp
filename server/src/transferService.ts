// src/transferService.ts
//
// Account-to-account transfers. A transfer is stored as two transactions that
// share a transfer_id: one on the source account (negative) and one on the
// destination account (positive). Transfers have no splits, so they never
// change envelope balances. That is deliberate: money moving between your own
// accounts (including paying a credit card) doesn't change what is earmarked
// for what. The purchase already reduced the envelope.
//
// Both halves are always created, changed and deleted together, in one
// database transaction. Each half has its own cleared status, because the two
// accounts clear on different statements.
//
// A reconciled half locks the parts of the transfer that affect it: the
// amount, the date, and its own account.

import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  ServiceError,
  assertAccountOpen,
  isRealDate,
  optionalText,
  parseCleared,
  parsePositiveCents,
  parseRecordId,
  withClient,
  withTransaction,
} from './common.js';
import type { ClearedStatus } from './common.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface NewTransfer {
  fromAccountId: number;
  toAccountId: number;
  txnDate: string; // YYYY-MM-DD
  amountCents: number; // positive
  payee?: string | null;
  memo?: string | null;
  /** Initial cleared status for both halves. */
  cleared?: ClearedStatus;
}

/** Only the fields present are changed. */
export interface TransferPatch {
  fromAccountId?: number;
  toAccountId?: number;
  txnDate?: string;
  amountCents?: number;
  payee?: string | null;
  memo?: string | null;
  fromCleared?: ClearedStatus;
  toCleared?: ClearedStatus;
}

export interface TransferSide {
  transactionId: number;
  accountId: number;
  cleared: ClearedStatus;
}

export interface Transfer {
  transferId: string;
  txnDate: string;
  amountCents: number; // always positive
  payee: string | null;
  memo: string | null;
  from: TransferSide;
  to: TransferSide;
}

type TransferRow = {
  id: number;
  account_id: number;
  txn_date: string;
  payee: string | null;
  memo: string | null;
  total_cents: number;
  cleared: ClearedStatus;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read (and optionally lock) both halves; the negative half comes first. */
async function loadHalves(client: PoolClient, transferId: string, lock: boolean): Promise<[TransferRow, TransferRow]> {
  const { rows } = await client.query<TransferRow>(
    `SELECT id, account_id, txn_date, payee, memo, total_cents, cleared
     FROM transactions
     WHERE transfer_id = $1::uuid AND kind = 'transfer'
     ORDER BY total_cents, id
     ${lock ? 'FOR UPDATE' : ''}`,
    [transferId]
  );
  if (rows.length === 0) throw new ServiceError(`transfer ${transferId} not found`, 404);

  const [from, to] = rows;
  if (rows.length !== 2 || !from || !to || from.total_cents >= 0 || from.total_cents + to.total_cents !== 0) {
    throw new ServiceError(
      `transfer ${transferId} is inconsistent (expected two matching halves); fix it in the database`,
      409
    );
  }
  return [from, to];
}

function toTransfer(transferId: string, from: TransferRow, to: TransferRow): Transfer {
  return {
    transferId,
    txnDate: from.txn_date,
    amountCents: to.total_cents,
    payee: from.payee,
    memo: from.memo,
    from: { transactionId: from.id, accountId: from.account_id, cleared: from.cleared },
    to: { transactionId: to.id, accountId: to.account_id, cleared: to.cleared },
  };
}

type Unvalidated = {
  fromAccountId: unknown;
  toAccountId: unknown;
  txnDate: unknown;
  amountCents: unknown;
  payee?: unknown;
  memo?: unknown;
  fromCleared?: unknown;
  toCleared?: unknown;
};

type Valid = {
  fromAccountId: number;
  toAccountId: number;
  txnDate: string;
  amountCents: number;
  payee: string | null;
  memo: string | null;
  fromCleared: ClearedStatus | undefined;
  toCleared: ClearedStatus | undefined;
};

function parseTransfer(t: Unvalidated): Valid {
  if (!isRealDate(t.txnDate)) throw new ServiceError('txnDate must be a valid YYYY-MM-DD date');
  const fromAccountId = parseRecordId('fromAccountId', t.fromAccountId);
  const toAccountId = parseRecordId('toAccountId', t.toAccountId);
  if (fromAccountId === toAccountId) {
    throw new ServiceError('fromAccountId and toAccountId must be different accounts');
  }
  return {
    fromAccountId,
    toAccountId,
    txnDate: t.txnDate,
    amountCents: parsePositiveCents('amountCents', t.amountCents),
    payee: optionalText('payee', t.payee),
    memo: optionalText('memo', t.memo),
    fromCleared: parseCleared(t.fromCleared, 'fromCleared'),
    toCleared: parseCleared(t.toCleared, 'toCleared'),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Move money between two of your accounts. Creates both halves. */
export async function createTransfer(pool: Pool, input: NewTransfer): Promise<Transfer> {
  const t = parseTransfer({
    fromAccountId: input.fromAccountId,
    toAccountId: input.toAccountId,
    txnDate: input.txnDate,
    amountCents: input.amountCents,
    payee: input.payee,
    memo: input.memo,
    fromCleared: input.cleared,
    toCleared: input.cleared,
  });
  const transferId = randomUUID();

  return withTransaction(pool, async (client) => {
    await assertAccountOpen(client, t.fromAccountId);
    await assertAccountOpen(client, t.toAccountId);

    await client.query(
      `INSERT INTO transactions
         (account_id, kind, txn_date, payee, memo, total_cents, cleared, transfer_id)
       VALUES
         ($1, 'transfer', $3::date, $4, $5, $6::int,
          COALESCE($8::cleared_status, 'uncleared'), $9::uuid),
         ($2, 'transfer', $3::date, $4, $5, $7::int,
          COALESCE($8::cleared_status, 'uncleared'), $9::uuid)`,
      [
        t.fromAccountId,
        t.toAccountId,
        t.txnDate,
        t.payee,
        t.memo,
        -t.amountCents,
        t.amountCents,
        t.fromCleared ?? null,
        transferId,
      ]
    );

    const [from, to] = await loadHalves(client, transferId, false);
    return toTransfer(transferId, from, to);
  });
}

export async function getTransfer(pool: Pool, transferId: string): Promise<Transfer> {
  return withClient(pool, async (client) => {
    const [from, to] = await loadHalves(client, transferId, false);
    return toTransfer(transferId, from, to);
  });
}

export async function updateTransfer(pool: Pool, transferId: string, patch: TransferPatch): Promise<Transfer> {
  return withTransaction(pool, async (client) => {
    const [oldFrom, oldTo] = await loadHalves(client, transferId, true);

    const next = parseTransfer({
      fromAccountId: patch.fromAccountId ?? oldFrom.account_id,
      toAccountId: patch.toAccountId ?? oldTo.account_id,
      txnDate: patch.txnDate ?? oldFrom.txn_date,
      amountCents: patch.amountCents ?? oldTo.total_cents,
      payee: patch.payee !== undefined ? patch.payee : oldFrom.payee,
      memo: patch.memo !== undefined ? patch.memo : oldFrom.memo,
      fromCleared: patch.fromCleared ?? oldFrom.cleared,
      toCleared: patch.toCleared ?? oldTo.cleared,
    });
    const fromCleared = next.fromCleared ?? oldFrom.cleared;
    const toCleared = next.toCleared ?? oldTo.cleared;

    const fromAccountChanged = next.fromAccountId !== oldFrom.account_id;
    const toAccountChanged = next.toAccountId !== oldTo.account_id;
    const sharedChange = next.txnDate !== oldFrom.txn_date || next.amountCents !== oldTo.total_cents;

    const fromLocked = oldFrom.cleared === 'reconciled' && fromCleared === 'reconciled';
    const toLocked = oldTo.cleared === 'reconciled' && toCleared === 'reconciled';
    if (((sharedChange || fromAccountChanged) && fromLocked) || ((sharedChange || toAccountChanged) && toLocked)) {
      throw new ServiceError(
        'A reconciled side of this transfer can\'t change its amount, date or account; set that side to "cleared" first',
        409
      );
    }

    if (fromAccountChanged) await assertAccountOpen(client, next.fromAccountId);
    if (toAccountChanged) await assertAccountOpen(client, next.toAccountId);

    const update = `UPDATE transactions
                    SET account_id = $2, txn_date = $3::date, payee = $4, memo = $5,
                        total_cents = $6::int, cleared = $7::cleared_status, updated_at = now()
                    WHERE id = $1`;
    await client.query(update, [
      oldFrom.id, next.fromAccountId, next.txnDate, next.payee, next.memo, -next.amountCents, fromCleared,
    ]);
    await client.query(update, [
      oldTo.id, next.toAccountId, next.txnDate, next.payee, next.memo, next.amountCents, toCleared,
    ]);

    const [from, to] = await loadHalves(client, transferId, false);
    return toTransfer(transferId, from, to);
  });
}

/** Delete both halves. */
export async function deleteTransfer(pool: Pool, transferId: string): Promise<{ deleted: true; transferId: string }> {
  return withTransaction(pool, async (client) => {
    const [from, to] = await loadHalves(client, transferId, true);
    if (from.cleared === 'reconciled' || to.cleared === 'reconciled') {
      throw new ServiceError('A side of this transfer is reconciled; set it to "cleared" before deleting', 409);
    }
    await client.query(`DELETE FROM transactions WHERE transfer_id = $1::uuid AND kind = 'transfer'`, [transferId]);
    return { deleted: true as const, transferId };
  });
}
