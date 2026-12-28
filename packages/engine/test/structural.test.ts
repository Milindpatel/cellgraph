import { describe, expect, it } from 'vitest';
import { CellError, shiftSpan, Workbook } from '../src/index.js';

const S = 'Sheet1';
const REF = CellError.of('#REF!');

function sample(): Workbook {
  const wb = new Workbook([S, 'Other']);
  wb.setCells([
    { sheet: S, row: 0, col: 0, raw: '1' }, // A1
    { sheet: S, row: 1, col: 0, raw: '2' }, // A2
    { sheet: S, row: 2, col: 0, raw: '3' }, // A3
    { sheet: S, row: 3, col: 0, raw: '=SUM(A1:A3)' }, // A4
    { sheet: S, row: 3, col: 1, raw: '=$A$3*10' }, // B4
    { sheet: 'Other', row: 0, col: 0, raw: '=Sheet1!A2+Sheet1!A4' },
  ]);
  return wb;
}

describe('span shifting', () => {
  it('expands on inner insert, shrinks on delete, vanishes when fully deleted', () => {
    expect(shiftSpan(0, 4, { kind: 'insert', at: 2, count: 3 })).toEqual([0, 7]);
    expect(shiftSpan(0, 4, { kind: 'insert', at: 5, count: 3 })).toEqual([0, 4]);
    expect(shiftSpan(2, 4, { kind: 'insert', at: 0, count: 1 })).toEqual([3, 5]);
    expect(shiftSpan(0, 4, { kind: 'delete', at: 1, count: 2 })).toEqual([0, 2]);
    expect(shiftSpan(2, 4, { kind: 'delete', at: 0, count: 3 })).toEqual([0, 1]);
    expect(shiftSpan(2, 4, { kind: 'delete', at: 2, count: 3 })).toBeNull();
  });
});

describe('structural edits', () => {
  it('inserting rows moves cells and rewrites references on every sheet', () => {
    const wb = sample();
    wb.insertRows(S, 1, 2);
    expect(wb.getCell(S, 5, 0).raw).toBe('=SUM(A1:A5)'); // range expanded
    expect(wb.getCell(S, 5, 1).raw).toBe('=$A$5*10'); // absolute refs move too
    expect(wb.getValue(S, 5, 0)).toBe(6);
    expect(wb.getCell('Other', 0, 0).raw).toBe('=Sheet1!A4+Sheet1!A6');
    expect(wb.getValue('Other', 0, 0)).toBe(8);
    // new cells in the expanded range participate in recalculation
    wb.setCell(S, 1, 0, '100');
    expect(wb.getValue(S, 5, 0)).toBe(106);
  });

  it('deleting a referenced row turns point refs into #REF! and shrinks ranges', () => {
    const wb = sample();
    const r = wb.deleteRows(S, 1, 1); // delete row 2 (A2)
    expect(wb.getCell(S, 2, 0).raw).toBe('=SUM(A1:A2)');
    expect(wb.getValue(S, 2, 0)).toBe(4);
    expect(wb.getCell('Other', 0, 0).raw).toBe('=#REF!+Sheet1!A3');
    expect(wb.getValue('Other', 0, 0)).toBe(REF);
    expect(r.changed.some((c) => c.sheet === S && c.row === 3 && c.raw === '')).toBe(true);
  });

  it('deleting a whole referenced range gives #REF!', () => {
    const wb = sample();
    wb.deleteRows(S, 0, 3);
    expect(wb.getCell(S, 0, 0).raw).toBe('=SUM(#REF!)');
    expect(wb.getValue(S, 0, 0)).toBe(REF);
  });

  it('rewrites columns independently of rows', () => {
    const wb = new Workbook([S]);
    wb.setCells([
      { sheet: S, row: 0, col: 0, raw: '2' },
      { sheet: S, row: 0, col: 1, raw: '3' },
      { sheet: S, row: 0, col: 2, raw: '=A1*B1' },
    ]);
    wb.insertCols(S, 1);
    expect(wb.getCell(S, 0, 3).raw).toBe('=A1*C1');
    expect(wb.getValue(S, 0, 3)).toBe(6);
    wb.deleteCols(S, 0);
    expect(wb.getCell(S, 0, 2).raw).toBe('=#REF!*B1');
  });

  it('leaves references to other sheets untouched', () => {
    const wb = sample();
    wb.setCell('Other', 5, 0, '=A1');
    wb.insertRows(S, 0, 1);
    expect(wb.getCell('Other', 5, 0).raw).toBe('=A1');
  });

  it('refuses to push content off the grid and validates arguments', () => {
    const wb = new Workbook([S]);
    wb.setCell(S, 1_048_575, 0, 'last');
    expect(() => wb.insertRows(S, 0, 1)).toThrow(/past the end/);
    expect(() => wb.insertRows(S, 0, 0)).toThrow(/count/);
    expect(() => wb.deleteRows('Nope', 0, 1)).toThrow(/unknown sheet/);
  });
});
