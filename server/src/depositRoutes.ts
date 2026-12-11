// src/depositRoutes.ts

import express from 'express';
import type { Router } from 'express';
import type { Pool } from 'pg';
import {
  createDeposit,
  deleteDeposit,
  getDeposit,
  getMonthFunding,
  reallocateMonth,
  updateDeposit,
} from './depositService.js';
import type { DepositPatch, NewDeposit } from './depositService.js';
import { bodyOf, parseId, wrap } from './http.js';

export function depositRouter(pool: Pool): Router {
  const r = express.Router();

  // Create a deposit; the response includes the generated splits.
  // body: { accountId, txnDate, amountCents, payee?, memo?, checkNumber?, cleared?, importKey? }
  r.post('/deposits', wrap(async (req, res) => {
    const deposit = await createDeposit(pool, bodyOf<NewDeposit>(req.body));
    res.status(201).json(deposit);
  }));

  r.get('/deposits/:id', wrap(async (req, res) => {
    res.json(await getDeposit(pool, parseId(req.params.id)));
  }));

  // Partial update; amount/date changes re-allocate the affected month(s).
  r.patch('/deposits/:id', wrap(async (req, res) => {
    res.json(await updateDeposit(pool, parseId(req.params.id), bodyOf<DepositPatch>(req.body)));
  }));

  r.delete('/deposits/:id', wrap(async (req, res) => {
    res.json(await deleteDeposit(pool, parseId(req.params.id)));
  }));

  // Funding progress for the monthly budget screen. :month is YYYY-MM or YYYY-MM-DD.
  r.get('/months/:month/funding', wrap(async (req, res) => {
    res.json(await getMonthFunding(pool, req.params.month));
  }));

  // Redistribute a month's existing deposits using its current plan.
  r.post('/months/:month/reallocate', wrap(async (req, res) => {
    res.json({ depositsReallocated: await reallocateMonth(pool, req.params.month) });
  }));

  return r;
}
