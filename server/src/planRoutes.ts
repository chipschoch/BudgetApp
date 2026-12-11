// src/planRoutes.ts
//
// :month is YYYY-MM or YYYY-MM-DD (normalized to the first of the month).

import express from 'express';
import type { Router } from 'express';
import type { Pool } from 'pg';
import {
  getPlan,
  listPlannedMonths,
  previewApplyForward,
  rollForwardPlan,
  savePlan,
} from './planService.js';
import type { SavePlanInput } from './planService.js';
import { bodyOf, wrap } from './http.js';

export function planRouter(pool: Pool): Router {
  const r = express.Router();

  // Every month that has a plan: [{ month, categoryCount, totalBudgetCents }]
  r.get('/plans', wrap(async (_req, res) => {
    res.json(await listPlannedMonths(pool));
  }));

  // A month's plan. A month with no plan returns { exists: false, items: [] }.
  r.get('/months/:month/plan', wrap(async (req, res) => {
    res.json(await getPlan(pool, req.params.month));
  }));

  // Replace a month's plan.
  // body: {
  //   items: [{ categoryId, budgetCents?, isMisc?, sortOrder? }, ...],  // exactly one isMisc
  //   applyForward?: boolean,  // also overwrite later months that already have a plan
  //   through?: string         // with applyForward: last month to overwrite
  // }
  // Response: { plan, monthsUpdated, removedWithBalance }
  r.put('/months/:month/plan', wrap(async (req, res) => {
    res.json(await savePlan(pool, req.params.month, bodyOf<SavePlanInput>(req.body)));
  }));

  // Which later months applying this plan forward would overwrite.
  // GET /months/2026-12/plan/forward-preview?through=2027-03  ->  { months: [...] }
  r.get('/months/:month/plan/forward-preview', wrap(async (req, res) => {
    res.json(await previewApplyForward(pool, req.params.month, req.query.through));
  }));

  // Start a month from the most recent earlier plan.
  r.post('/months/:month/plan/roll-forward', wrap(async (req, res) => {
    res.status(201).json(await rollForwardPlan(pool, req.params.month));
  }));

  return r;
}
