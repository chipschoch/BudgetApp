// src/categoryRoutes.ts

import express from 'express';
import type { Router } from 'express';
import type { Pool } from 'pg';
import {
  activateCategory,
  createCategory,
  deactivateCategory,
  getCategory,
  listCategories,
  renameCategory,
} from './categoryService.js';
import { bodyOf, parseId, wrap } from './http.js';

export function categoryRouter(pool: Pool): Router {
  const r = express.Router();

  // GET /categories?includeInactive=true
  r.get('/categories', wrap(async (req, res) => {
    const includeInactive = req.query.includeInactive === 'true';
    res.json(await listCategories(pool, { includeInactive }));
  }));

  r.get('/categories/:id', wrap(async (req, res) => {
    res.json(await getCategory(pool, parseId(req.params.id)));
  }));

  // body: { name }
  r.post('/categories', wrap(async (req, res) => {
    const category = await createCategory(pool, bodyOf<{ name: unknown }>(req.body));
    res.status(201).json(category);
  }));

  // body: { name }
  r.patch('/categories/:id', wrap(async (req, res) => {
    res.json(await renameCategory(pool, parseId(req.params.id), bodyOf<{ name: unknown }>(req.body)));
  }));

  r.post('/categories/:id/activate', wrap(async (req, res) => {
    res.json(await activateCategory(pool, parseId(req.params.id)));
  }));

  // 409 if the balance is not zero or it is the current/upcoming Misc category.
  // Response: { category, removedFromMonths }
  r.post('/categories/:id/deactivate', wrap(async (req, res) => {
    res.json(await deactivateCategory(pool, parseId(req.params.id)));
  }));

  return r;
}
