import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { createPool, type Pool } from '../../src/db.js';
import { migrate } from '../../src/migrate.js';

export const DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://postgres:postgres@localhost:5432/cellgraph_test';

export async function resetDatabase(): Promise<Pool> {
  const pool = createPool(DATABASE_URL);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  return pool;
}

export async function makeApp(pool: Pool, listen = false): Promise<FastifyInstance> {
  const app = await buildApp({ pool, databaseUrl: DATABASE_URL, logLevel: 'silent', listen });
  await app.ready();
  return app;
}

export async function createWorkbook(app: FastifyInstance, sheets = ['Sheet1']): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/workbooks', payload: { name: 'Test', sheets } });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json<{ id: string }>().id;
}

export async function postOps(
  app: FastifyInstance,
  id: string,
  baseRevision: number,
  ops: unknown[],
  clientId?: string,
) {
  return app.inject({ method: 'POST', url: `/api/workbooks/${id}/ops`, payload: { baseRevision, ops, clientId } });
}

export interface Snap {
  revision: number;
  sheets: string[];
  cells: { sheet: string; a1: string; raw: string; value: unknown }[];
}

export async function snapshot(app: FastifyInstance, id: string): Promise<Snap> {
  const res = await app.inject({ method: 'GET', url: `/api/workbooks/${id}` });
  if (res.statusCode !== 200) throw new Error(res.body);
  return res.json<Snap>();
}

export function cellMap(s: Snap, sheet = 'Sheet1'): Record<string, { raw: string; value: unknown }> {
  return Object.fromEntries(
    s.cells.filter((c) => c.sheet === sheet).map((c) => [c.a1, { raw: c.raw, value: c.value }]),
  );
}

export async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}
