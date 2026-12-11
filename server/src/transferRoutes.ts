// src/transferRoutes.ts
//
// Transfers are addressed by transferId (a UUID shared by both halves).

import express from 'express';
import type { Router } from 'express';
import type { Pool } from 'pg';
import {
  createTransfer,
  deleteTransfer,
  getTransfer,
  updateTransfer,
} from './transferService.js';
import type { NewTransfer, TransferPatch } from './transferService.js';
import { bodyOf, parseUuid, wrap } from './http.js';

export function transferRouter(pool: Pool): Router {
  const r = express.Router();

  // body: { fromAccountId, toAccountId, txnDate, amountCents, payee?, memo?, cleared? }
  r.post('/transfers', wrap(async (req, res) => {
    res.status(201).json(await createTransfer(pool, bodyOf<NewTransfer>(req.body)));
  }));

  r.get('/transfers/:transferId', wrap(async (req, res) => {
    res.json(await getTransfer(pool, parseUuid(req.params.transferId, 'transferId')));
  }));

  // Partial update of both halves together. Each half has its own cleared status:
  // fromCleared / toCleared.
  r.patch('/transfers/:transferId', wrap(async (req, res) => {
    const id = parseUuid(req.params.transferId, 'transferId');
    res.json(await updateTransfer(pool, id, bodyOf<TransferPatch>(req.body)));
  }));

  r.delete('/transfers/:transferId', wrap(async (req, res) => {
    res.json(await deleteTransfer(pool, parseUuid(req.params.transferId, 'transferId')));
  }));

  return r;
}
