// src/http.ts
//
// Express helpers shared by the routers.
//
// Wiring example:
//
//   import express from 'express';
//   import pg from 'pg';
//   import { depositRouter } from './depositRoutes.js';
//   import { categoryRouter } from './categoryRoutes.js';
//   import { errorHandler } from './http.js';
//
//   const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
//   const app = express();
//   app.use(express.json());
//   app.use('/api', depositRouter(pool), categoryRouter(pool));
//   app.use(errorHandler);

import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';
import { ServiceError } from './common.js';

/** Wrap an async handler so a rejected promise reaches the error handler. */
export function wrap(fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
}

/** Parse a positive integer route parameter. */
export function parseId(raw: unknown, what = 'id'): number {
  const n = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) throw new ServiceError(`${what} must be a positive integer`);
  return n;
}

/** Require a JSON object body. The result is not validated; services do that. */
export function bodyOf<T extends object>(raw: unknown): T {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ServiceError('A JSON object body is required');
  }
  return raw as T;
}

export const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  if (err instanceof ServiceError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  // Malformed JSON and similar errors raised by Express body parsing.
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: 'Bad request' });
    return;
  }
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parse a UUID route parameter. */
export function parseUuid(raw: unknown, what = 'id'): string {
  if (typeof raw !== 'string' || !UUID_RE.test(raw)) throw new ServiceError(`${what} must be a UUID`);
  return raw.toLowerCase();
}
