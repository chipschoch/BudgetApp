// src/accountRoutes.ts

import express from 'express';
import type { Router } from 'express';
import type { Pool } from 'pg';
import {
  closeAccount,
  createAccount,
  getAccount,
  listAccounts,
  reopenAccount,
  updateAccount,
} from './accountService.js';
import type { AccountPatch, NewAccount } from './accountService.js';
import { bodyOf, parseId, wrap } from './http.js';

export function accountRouter(pool: Pool): Router {
  const r = express.Router();

  // GET /accounts?includeClosed=true
  r.get('/accounts', wrap(async (req, res) => {
    const includeClosed = req.query.includeClosed === 'true';
    res.json(await listAccounts(pool, { includeClosed }));
  }));

  r.get('/accounts/:id', wrap(async (req, res) => {
    res.json(await getAccount(pool, parseId(req.params.id)));
  }));

  // body: { name, type, openingBalanceCents? }
  // type: checking | savings | credit_card | cash | loan | other
  r.post('/accounts', wrap(async (req, res) => {
    const account = await createAccount(pool, bodyOf<NewAccount>(req.body));
    res.status(201).json(account);
  }));

  // body: any of { name, type, openingBalanceCents }
  r.patch('/accounts/:id', wrap(async (req, res) => {
    res.json(await updateAccount(pool, parseId(req.params.id), bodyOf<AccountPatch>(req.body)));
  }));

  // 409 if the balance is not zero.
  r.post('/accounts/:id/close', wrap(async (req, res) => {
    res.json(await closeAccount(pool, parseId(req.params.id)));
  }));

  r.post('/accounts/:id/reopen', wrap(async (req, res) => {
    res.json(await reopenAccount(pool, parseId(req.params.id)));
  }));

  return r;
}
