import { Workbook } from '@cellgraph/engine';
import { describe, expect, it } from 'vitest';
import { ConflictError } from '../../src/errors.js';
import { opBatchSchema, opSchema, rebase, type Op } from '../../src/ops.js';
import { applyBatch } from '../../src/workbook-service.js';

const S = 'Sheet1';
const set = (row: number, col: number, raw: string, sheet = S): Op => ({ type: 'set', sheet, row, col, raw });
const ins = (at: number, count = 1, type: 'insertRows' | 'insertCols' = 'insertRows'): Op => ({
  type,
  sheet: S,
  at,
  count,
});
const del = (at: number, count = 1, type: 'deleteRows' | 'deleteCols' = 'deleteRows'): Op => ({
  type,
  sheet: S,
  at,
  count,
});

describe('op schema', () => {
  it('accepts A1 addressing and defaults structural counts', () => {
    expect(opSchema.parse({ type: 'set', sheet: S, cell: 'C4', raw: '1' })).toEqual(set(3, 2, '1'));
    expect(opSchema.parse({ type: 'insertRows', sheet: S, at: 2 })).toEqual(ins(2));
  });

  it('rejects malformed ops', () => {
    expect(() => opSchema.parse({ type: 'set', sheet: S, cell: 'ZZZZ1', raw: '1' })).toThrow();
    expect(() => opSchema.parse({ type: 'set', sheet: S, raw: '1' })).toThrow();
    expect(() => opSchema.parse({ type: 'deleteRows', sheet: S, at: -1 })).toThrow();
    expect(() => opSchema.parse({ type: 'explode', sheet: S })).toThrow();
    expect(() => opBatchSchema.parse({ baseRevision: 0, ops: [] })).toThrow();
  });
});

describe('rebase (operational transform over structural edits)', () => {
  it('shifts a stale cell edit below a concurrent row insert and rewrites its formula', () => {
    expect(rebase([set(5, 0, '=A5+A1')], [ins(2, 3)])).toEqual([set(8, 0, '=A8+A1')]);
    expect(rebase([set(1, 0, 'x')], [ins(2, 3)])).toEqual([set(1, 0, 'x')]);
  });

  it('rewrites formulas on other sheets that point at the changed sheet', () => {
    expect(rebase([set(0, 0, '=Sheet1!B10', 'Other')], [ins(0)])).toEqual([set(0, 0, '=Sheet1!B11', 'Other')]);
  });

  it('rejects an edit to a row deleted concurrently', () => {
    expect(() => rebase([set(3, 0, 'x')], [del(2, 2)])).toThrow(ConflictError);
    expect(rebase([set(6, 0, 'x')], [del(2, 2)])).toEqual([set(4, 0, 'x')]);
  });

  it('breaks insert ties in favour of the committed op', () => {
    expect(rebase([ins(4)], [ins(4, 2)])).toEqual([ins(6)]);
    expect(rebase([ins(3)], [ins(4, 2)])).toEqual([ins(3)]);
  });

  it('handles delete vs delete and delete vs insert', () => {
    expect(rebase([del(10, 2)], [del(0, 3)])).toEqual([del(7, 2)]);
    expect(rebase([del(0, 2)], [del(5, 3)])).toEqual([del(0, 2)]);
    expect(() => rebase([del(2, 4)], [del(4, 4)])).toThrow(/overlapping/);
    expect(() => rebase([del(2, 4)], [ins(3)])).toThrow(/inside/);
    expect(rebase([ins(3)], [del(2, 4)])).toEqual([ins(2)]);
  });

  it('ignores ops on other axes and other sheets', () => {
    expect(rebase([set(5, 5, 'x')], [ins(0, 1, 'insertCols')])).toEqual([set(5, 6, 'x')]);
    expect(rebase([ins(5)], [ins(0, 1, 'insertCols')])).toEqual([ins(5)]);
    expect(rebase([set(5, 0, 'x', 'Other')], [ins(0)])).toEqual([set(5, 0, 'x', 'Other')]);
  });

  it('transforms committed ops through earlier incoming ops (sequence transform)', () => {
    // Incoming: insert 2 rows at 0, then edit row 10 (which assumes the incoming insert happened).
    // Committed concurrently: insert 1 row at 5 (in base coordinates).
    // After the incoming insert, the committed insert sits at row 7; row 10 is below it -> 11.
    expect(rebase([ins(0, 2), set(10, 0, 'x')], [ins(5)])).toEqual([ins(0, 2), set(11, 0, 'x')]);
  });

  it('converges: both application orders produce the same sheet', () => {
    const base = () => {
      const wb = new Workbook([S]);
      for (let r = 0; r < 10; r++) wb.setCell(S, r, 0, `r${r}`);
      wb.setCell(S, 0, 1, '=COUNTA(A1:A10)');
      return wb;
    };
    const clientA: Op[] = [ins(3, 2), set(9, 0, 'edited-by-A')];
    const clientB: Op[] = [del(6, 1), set(1, 0, 'edited-by-B')];

    const ab = base();
    applyBatch(ab, clientA);
    applyBatch(ab, rebase(clientB, clientA));

    const ba = base();
    applyBatch(ba, clientB);
    applyBatch(ba, rebase(clientA, clientB));

    expect(ab.snapshot()).toEqual(ba.snapshot());
    expect(ab.getCell(S, 0, 1).raw).toBe('=COUNTA(A1:A11)'); // +2 inserted, -1 deleted
  });
});
