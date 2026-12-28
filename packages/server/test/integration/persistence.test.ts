import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '../../src/db.js';
import { cellMap, createWorkbook, makeApp, postOps, resetDatabase, snapshot, waitFor } from './helpers.js';

let pool: Pool;
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  pool = await resetDatabase();
});
afterAll(async () => {
  for (const a of apps) await a.close();
  await pool.end();
});

async function instance(listen = true): Promise<FastifyInstance> {
  const app = await makeApp(pool, listen);
  apps.push(app);
  return app;
}

describe('persistence and multiple instances', () => {
  it('a fresh instance rebuilds identical state from the database after structural edits', async () => {
    const a = await instance(false);
    const id = await createWorkbook(a, ['Sheet1', 'Summary']);
    await postOps(a, id, 0, [
      { type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '1' },
      { type: 'set', sheet: 'Sheet1', cell: 'A2', raw: '2' },
      { type: 'set', sheet: 'Sheet1', cell: 'A3', raw: '3' },
      { type: 'set', sheet: 'Summary', cell: 'A1', raw: '=SUM(Sheet1!A1:A3)' },
      { type: 'set', sheet: 'Summary', cell: 'A2', raw: '=Sheet1!A2' },
    ]);
    await postOps(a, id, 1, [
      { type: 'deleteRows', sheet: 'Sheet1', at: 1 },
      { type: 'insertCols', sheet: 'Sheet1', at: 0, count: 2 },
      { type: 'fill', sheet: 'Sheet1', from: { row: 0, col: 2 }, to: { row: 0, col: 3, rows: 2, cols: 1 } },
      { type: 'addSheet', name: 'Notes' },
      { type: 'set', sheet: 'Notes', cell: 'A1', raw: '=Summary!A1' },
    ]);
    const before = await snapshot(a, id);
    expect(cellMap(before, 'Summary')).toEqual({
      A1: { raw: '=SUM(Sheet1!C1:C2)', value: 4 },
      A2: { raw: '=#REF!', value: { error: '#REF!' } },
    });

    const b = await instance(false);
    const after = await snapshot(b, id);
    expect(after).toEqual(before);
    expect(after.sheets).toEqual(['Sheet1', 'Summary', 'Notes']);
  });

  it('keeps instances in sync: writes on one are pushed live to WebSocket clients of another', async () => {
    const a = await instance(true);
    const b = await instance(true);
    const id = await createWorkbook(a);
    await postOps(a, id, 0, [
      { type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '5' },
      { type: 'set', sheet: 'Sheet1', cell: 'B1', raw: '=A1*A1' },
    ]);
    // Warm B's cache so it has to catch up via LISTEN/NOTIFY rather than load fresh.
    expect(cellMap(await snapshot(b, id)).B1!.value).toBe(25);

    await b.listen({ port: 0, host: '127.0.0.1' });
    const addr = b.server.address() as { port: number };
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/workbooks/${id}/live`);
    const messages: { type: string; revision?: number; changes?: { a1: string; value: unknown }[] }[] = [];
    ws.on('message', (d) => messages.push(JSON.parse(d.toString())));
    await waitFor(() => messages.find((m) => m.type === 'hello'));

    await postOps(a, id, 1, [{ type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '7' }], 'writer-on-a');
    const batch = await waitFor(() => messages.find((m) => m.type === 'batch'));
    expect(batch.revision).toBe(2);
    expect(batch.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ a1: 'A1', value: 7 }),
        expect.objectContaining({ a1: 'B1', value: 49 }),
      ]),
    );
    ws.close();

    // B's cached engine is current, and writes through B continue the sequence.
    const res = await postOps(b, id, 2, [{ type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '2' }]);
    expect(res.json().revision).toBe(3);
    expect(cellMap(await snapshot(a, id)).B1!.value).toBe(4);
  });

  it('interleaved writes through two instances converge', async () => {
    const a = await instance(true);
    const b = await instance(true);
    const id = await createWorkbook(a);
    const jobs = [];
    for (let i = 0; i < 20; i++) {
      const target = i % 2 ? a : b;
      jobs.push(postOps(target, id, 0, [{ type: 'set', sheet: 'Sheet1', row: i, col: 0, raw: String(i) }]));
    }
    const res = await Promise.all(jobs);
    expect(res.every((r) => r.statusCode === 200)).toBe(true);
    const sa = await snapshot(a, id);
    const sb = await snapshot(b, id);
    expect(sa).toEqual(sb);
    expect(sa.revision).toBe(20);
    expect(sa.cells).toHaveLength(20);
  });
});
