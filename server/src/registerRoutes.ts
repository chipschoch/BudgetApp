// src/registerRoutes.ts

import express from 'express';
import type { Router } from 'express';
import type { Pool } from 'pg';
import { listRegister } from './registerService.js';
import { wrap } from './http.js';

export function registerRouter(pool: Pool): Router {
  const r = express.Router();

  // GET /transactions?accountId=1&month=2026-12&kind=normal&limit=200&offset=0
  // Every filter is optional. Newest first.
  r.get('/transactions', wrap(async (req, res) => {
    res.json(await listRegister(pool, req.query));
  }));

  return r;
}
