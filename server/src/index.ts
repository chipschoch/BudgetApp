// src/index.ts
//
// Server entry point: creates the connection pool, mounts the routers under
// /api, and shuts down cleanly on SIGINT/SIGTERM.
//
// Environment variables
//   DATABASE_URL   required, e.g. postgres://user:pass@localhost:5432/budget
//   PORT           optional, default 3000
//   CORS_ORIGIN    optional, e.g. http://localhost:4200 to let the Angular dev
//                  server call the API directly. Leave unset if you use the
//                  Angular dev proxy or serve both from one origin.

process.env.DATABASE_URL = 'postgres://chipschoch:pass@localhost:5432/budget';
process.env.PORT = '4200'

import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import pg from 'pg';
import { accountRouter } from './accountRoutes.js';
import { categoryRouter } from './categoryRoutes.js';
import { depositRouter } from './depositRoutes.js';
import { envelopeMoveRouter } from './envelopeMoveRoutes.js';
import { planRouter } from './planRoutes.js';
import { purchaseRouter } from './purchaseRoutes.js';
import { registerRouter } from './registerRoutes.js';
import { transferRouter } from './transferRoutes.js';
import { errorHandler } from './http.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error(`Invalid PORT: ${process.env.PORT}`);
  process.exit(1);
}

const corsOrigin = process.env.CORS_ORIGIN;

const pool = new pg.Pool({ connectionString: databaseUrl });

// An idle client can error (e.g. the database restarts). Log it rather than crash.
pool.on('error', (err: Error) => {
  console.error('Unexpected error on idle database client', err);
});

const app = express();

// Minimal CORS, only when CORS_ORIGIN is set.
if (corsOrigin) {
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
}

app.use(express.json());

// Liveness plus a database round trip.
app.get('/health', async (_req: Request, res: Response) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('Health check failed', err);
    res.status(503).json({ status: 'database unavailable' });
  }
});

app.use(
  '/api',
  accountRouter(pool),
  categoryRouter(pool),
  planRouter(pool),
  depositRouter(pool),
  purchaseRouter(pool),
  transferRouter(pool),
  envelopeMoveRouter(pool),
  registerRouter(pool)
);

// Unknown /api paths get JSON instead of Express's default HTML page.
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'Not found' });
});

// Must be last.
app.use(errorHandler);

async function main(): Promise<void> {
  // Fail fast if the database is unreachable.
  await pool.query('SELECT 1');

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Budget API listening on http://localhost:${port}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down`);

    server.close(() => {
      pool
        .end()
        .catch((err: unknown) => console.error('Error closing database pool', err))
        .finally(() => process.exit(0));
    });

    // Don't hang forever on open connections.
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error('Failed to start server', err);
  process.exit(1);
});
