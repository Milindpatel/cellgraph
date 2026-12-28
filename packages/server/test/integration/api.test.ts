import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '../../src/db.js';
import { cellMap, createWorkbook, makeApp, postOps, resetDatabase, snapshot } from './helpers.js';

let pool: Pool;
let app: FastifyInstance;

beforeAll(async () => {
  pool = await resetDatabase();
  app = await makeApp(pool);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('workbook API', () => {
  it('creates a workbook, applies a batch and serves computed values', async () => {
    const id = await createWorkbook(app, ['Sheet1', 'Rates']);
    const res = await postOps(app, id, 0, [
      { type: 'set', sheet: 'Rates', cell: 'A1', raw: '0.13' },
      { type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '100' },
      { type: 'set', sheet: 'Sheet1', cell: 'A2', raw: '250' },
      { type: 'set', sheet: 'Sheet1', cell: 'A3', raw: '=sum(a1:a2)*(1+rates!a1)' },
      { type: 'set', sheet: 'Sheet1', cell: 'B1', raw: 'label, with "quotes"' },
    ]);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.revision).toBe(1);
    expect(body.evaluated).toBe(1);

    const snap = await snapshot(app, id);
    expect(snap.revision).toBe(1);
    expect(snap.sheets).toEqual(['Sheet1', 'Rates']);
    expect(cellMap(snap).A3).toEqual({ raw: '=SUM(A1:A2)*(1+Rates!A1)', value: 395.5 });

    const edit = await postOps(app, id, 1, [{ type: 'set', sheet: 'Rates', cell: 'A1', raw: '0' }]);
    expect(edit.json().changes.map((c: { a1: string; value: unknown }) => [c.a1, c.value])).toEqual(
      expect.arrayContaining([
        ['A1', 0],
        ['A3', 350],
      ]),
    );
  });

  it('reports errors and cycles as values', async () => {
    const id = await createWorkbook(app);
    const res = await postOps(app, id, 0, [
      { type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '=B1' },
      { type: 'set', sheet: 'Sheet1', cell: 'B1', raw: '=A1' },
      { type: 'set', sheet: 'Sheet1', cell: 'C1', raw: '=1/0' },
    ]);
    expect(res.json().cycles).toBe(2);
    const cells = cellMap(await snapshot(app, id));
    expect(cells.A1!.value).toEqual({ error: '#CYCLE!' });
    expect(cells.C1!.value).toEqual({ error: '#DIV/0!' });
  });

  it('validates input and leaves the workbook untouched on failure', async () => {
    const id = await createWorkbook(app);
    await postOps(app, id, 0, [{ type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '1' }]);

    expect((await postOps(app, id, 1, [{ type: 'nope' }])).statusCode).toBe(400);
    const syntax = await postOps(app, id, 1, [
      { type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '999' },
      { type: 'set', sheet: 'Sheet1', cell: 'A2', raw: '=SUM(' },
    ]);
    expect(syntax.statusCode).toBe(422);
    expect(syntax.json().error).toBe('formula_syntax');
    expect((await postOps(app, id, 1, [{ type: 'set', sheet: 'Missing', cell: 'A1', raw: '1' }])).statusCode).toBe(422);
    expect((await postOps(app, id, 5, [{ type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '1' }])).statusCode).toBe(400);
    expect((await postOps(app, id, 1, [{ type: 'addSheet', name: 'sheet1' }])).statusCode).toBe(409);

    // A partially applied batch (structural op succeeded, then a set failed) must be rolled back
    // in the database AND in the cached engine.
    const partial = await postOps(app, id, 1, [
      { type: 'insertRows', sheet: 'Sheet1', at: 0, count: 5 },
      { type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '=(' },
    ]);
    expect(partial.statusCode).toBe(422);

    const snap = await snapshot(app, id);
    expect(snap.revision).toBe(1);
    expect(cellMap(snap)).toEqual({ A1: { raw: '1', value: 1 } });
  });

  it('returns 404 for unknown workbooks and routes', async () => {
    expect(
      (await app.inject({ method: 'GET', url: '/api/workbooks/00000000-0000-0000-0000-000000000000' })).statusCode,
    ).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/workbooks/not-a-uuid' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/nope' })).statusCode).toBe(404);
  });

  it('rebases a stale edit over a concurrent row insert, rewriting its formula', async () => {
    const id = await createWorkbook(app);
    await postOps(app, id, 0, [
      { type: 'set', sheet: 'Sheet1', cell: 'A1', raw: '10' },
      { type: 'set', sheet: 'Sheet1', cell: 'A2', raw: '20' },
    ]);
    // Alice inserts two rows at the top (revision 2).
    await postOps(app, id, 1, [{ type: 'insertRows', sheet: 'Sheet1', at: 0, count: 2 }], 'alice');
    // Bob, still on revision 1, writes B2 = A2*2 next to "20".
    const bob = await postOps(app, id, 1, [{ type: 'set', sheet: 'Sheet1', cell: 'B2', raw: '=A2*2' }], 'bob');
    expect(bob.statusCode).toBe(200);
    expect(bob.json().rebasedOver).toBe(1);
    expect(bob.json().ops).toEqual([{ type: 'set', sheet: 'Sheet1', row: 3, col: 1, raw: '=A4*2' }]);

    const cells = cellMap(await snapshot(app, id));
    expect(cells.A4).toEqual({ raw: '20', value: 20 });
    expect(cells.B4).toEqual({ raw: '=A4*2', value: 40 });
  });

  it('rejects a stale edit to a row that was deleted concurrently', async () => {
    const id = await createWorkbook(app);
    await postOps(app, id, 0, [{ type: 'set', sheet: 'Sheet1', cell: 'A3', raw: 'doomed' }]);
    await postOps(app, id, 1, [{ type: 'deleteRows', sheet: 'Sheet1', at: 2 }]);
    const res = await postOps(app, id, 1, [{ type: 'set', sheet: 'Sheet1', cell: 'B3', raw: 'x' }]);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('conflict');
  });

  it('serialises concurrent writers into a gap-free revision sequence', async () => {
    const id = await createWorkbook(app);
    const writers = Array.from({ length: 25 }, (_, i) =>
      postOps(app, id, 0, [{ type: 'set', sheet: 'Sheet1', row: i, col: 0, raw: String(i + 1) }]),
    );
    const results = await Promise.all(writers);
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(results.map((r) => r.json().revision).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 25 }, (_, i) => i + 1),
    );

    await postOps(app, id, 25, [{ type: 'set', sheet: 'Sheet1', cell: 'B1', raw: '=SUM(A1:A25)' }]);
    expect(cellMap(await snapshot(app, id)).B1!.value).toBe(325);

    const log = await app.inject({ method: 'GET', url: `/api/workbooks/${id}/ops?after=20&limit=3` });
    expect(log.json().ops.map((o: { revision: number }) => o.revision)).toEqual([21, 22, 23]);
  });

  it('exports CSV and traces dependencies', async () => {
    const id = await createWorkbook(app);
    await postOps(app, id, 0, [
      { type: 'set', sheet: 'Sheet1', cell: 'A1', raw: 'name' },
      { type: 'set', sheet: 'Sheet1', cell: 'B1', raw: 'a,b' },
      { type: 'set', sheet: 'Sheet1', cell: 'A2', raw: '2' },
      { type: 'set', sheet: 'Sheet1', cell: 'C2', raw: '=A2*3' },
      { type: 'set', sheet: 'Sheet1', cell: 'C3', raw: '=1/0' },
    ]);
    const csv = await app.inject({ method: 'GET', url: `/api/workbooks/${id}/sheets/Sheet1/export.csv` });
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.body).toBe('name,"a,b",\r\n2,,6\r\n,,#DIV/0!\r\n');

    const trace = await app.inject({ method: 'GET', url: `/api/workbooks/${id}/sheets/Sheet1/cells/A2/trace` });
    expect(trace.json()).toMatchObject({ cell: { a1: 'A2', value: 2 }, precedents: [], dependents: ['C2'] });
  });
});
