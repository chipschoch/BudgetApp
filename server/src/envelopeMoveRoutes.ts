// src/envelopeMoveRoutes.ts

import express from 'express';
import type { Router } from 'express';
import type { Pool } from 'pg';
import {
  createEnvelopeMove,
  deleteEnvelopeMove,
  getEnvelopeMove,
  updateEnvelopeMove,
} from './envelopeMoveService.js';
import type { EnvelopeMovePatch, NewEnvelopeMove } from './envelopeMoveService.js';
import { bodyOf, parseId, wrap } from './http.js';

export function envelopeMoveRouter(pool: Pool): Router {
  const r = express.Router();

  // body: { txnDate, fromCategoryId, toCategoryId, amountCents, memo? }
  r.post('/envelope-moves', wrap(async (req, res) => {
    res.status(201).json(await createEnvelopeMove(pool, bodyOf<NewEnvelopeMove>(req.body)));
  }));

  r.get('/envelope-moves/:id', wrap(async (req, res) => {
    res.json(await getEnvelopeMove(pool, parseId(req.params.id)));
  }));

  r.patch('/envelope-moves/:id', wrap(async (req, res) => {
    res.json(await updateEnvelopeMove(pool, parseId(req.params.id), bodyOf<EnvelopeMovePatch>(req.body)));
  }));

  r.delete('/envelope-moves/:id', wrap(async (req, res) => {
    res.json(await deleteEnvelopeMove(pool, parseId(req.params.id)));
  }));

  return r;
}
