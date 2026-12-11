// src/purchaseRoutes.ts
//
// Purchases and refunds. Amounts are signed as they affect the account:
// negative = purchase, positive = refund.

import express from 'express';
import type { Router } from 'express';
import type { Pool } from 'pg';
import {
  createPurchase,
  deletePurchase,
  getPurchase,
  updatePurchase,
} from './purchaseService.js';
import type { NewPurchase, PurchasePatch } from './purchaseService.js';
import { bodyOf, parseId, wrap } from './http.js';

export function purchaseRouter(pool: Pool): Router {
  const r = express.Router();

  // body: { accountId, txnDate, amountCents, categoryId | splits, payee?, memo?,
  //         checkNumber?, cleared?, importKey? }
  // splits: [{ categoryId, amountCents, memo? }, ...] summing to amountCents
  r.post('/purchases', wrap(async (req, res) => {
    res.status(201).json(await createPurchase(pool, bodyOf<NewPurchase>(req.body)));
  }));

  r.get('/purchases/:id', wrap(async (req, res) => {
    res.json(await getPurchase(pool, parseId(req.params.id)));
  }));

  // Partial update. Reconciled transactions lock amount, date, account and categories (409).
  r.patch('/purchases/:id', wrap(async (req, res) => {
    res.json(await updatePurchase(pool, parseId(req.params.id), bodyOf<PurchasePatch>(req.body)));
  }));

  r.delete('/purchases/:id', wrap(async (req, res) => {
    res.json(await deletePurchase(pool, parseId(req.params.id)));
  }));

  return r;
}
