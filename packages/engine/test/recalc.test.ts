import { describe, expect, it } from 'vitest';
import { CellError, EngineError, Workbook } from '../src/index.js';

const S = 'Sheet1';

describe('incremental recalculation', () => {
  it('recalculates only the transitive dependents of an edit', () => {
    const wb = new Workbook([S]);
    wb.setCells([
      { sheet: S, row: 0, col: 0, raw: '1' }, // A1
      { sheet: S, row: 1, col: 0, raw: '=A1*2' }, // A2
      { sheet: S, row: 2, col: 0, raw: '=A2+1' }, // A3
      { sheet: S, row: 0, col: 1, raw: '100' }, // B1
      { sheet: S, row: 1, col: 1, raw: '=B1/4' }, // B2 (independent)
      { sheet: S, row: 5, col: 0, raw: '=SUM(A1:A3)' }, // A6
    ]);
    expect(wb.getValue(S, 5, 0)).toBe(1 + 2 + 3);

    const r = wb.setCell(S, 0, 0, '10');
    expect(r.evaluated).toBe(3); // A2, A3, A6 -- not B2
    expect(wb.getValue(S, 2, 0)).toBe(21);
    expect(wb.getValue(S, 5, 0)).toBe(10 + 20 + 21);
    expect(r.changed.map((c) => `${c.row},${c.col}`).sort()).toEqual(['0,0', '1,0', '2,0', '5,0']);
  });

  it('evaluates in topological order regardless of edit order', () => {
    const wb = new Workbook([S]);
    wb.setCells([
      { sheet: S, row: 3, col: 0, raw: '=A3+1' },
      { sheet: S, row: 2, col: 0, raw: '=A2+1' },
      { sheet: S, row: 1, col: 0, raw: '=A1+1' },
      { sheet: S, row: 0, col: 0, raw: '1' },
    ]);
    expect(wb.getValue(S, 3, 0)).toBe(4);
  });

  it('evaluates each dirty cell exactly once in a diamond', () => {
    const wb = new Workbook([S]);
    wb.setCells([
      { sheet: S, row: 0, col: 0, raw: '1' },
      { sheet: S, row: 0, col: 1, raw: '=A1+1' },
      { sheet: S, row: 0, col: 2, raw: '=A1+2' },
      { sheet: S, row: 0, col: 3, raw: '=B1+C1' },
    ]);
    const r = wb.setCell(S, 0, 0, '5');
    expect(r.evaluated).toBe(3);
    expect(wb.getValue(S, 0, 3)).toBe(13);
  });

  it('reports cells that only changed value, and suppresses unchanged ones', () => {
    const wb = new Workbook([S]);
    wb.setCells([
      { sheet: S, row: 0, col: 0, raw: '1' },
      { sheet: S, row: 0, col: 1, raw: '=A1>0' },
    ]);
    const r = wb.setCell(S, 0, 0, '2');
    expect(r.evaluated).toBe(1);
    expect(r.changed.map((c) => c.col)).toEqual([0]); // B1 still TRUE, not reported
  });

  it('marks only true cycle members #CYCLE! and recovers when the cycle is broken', () => {
    const wb = new Workbook([S]);
    wb.setCells([
      { sheet: S, row: 0, col: 0, raw: '=B1+1' }, // A1 -> B1
      { sheet: S, row: 0, col: 1, raw: '=A1+1' }, // B1 -> A1 (cycle)
      { sheet: S, row: 0, col: 2, raw: '=A1*10' }, // C1 downstream of cycle
      { sheet: S, row: 0, col: 3, raw: '=5' }, // D1 independent
      { sheet: S, row: 0, col: 4, raw: '=E1' }, // E1 self-loop
    ]);
    const cyc = CellError.of('#CYCLE!');
    expect(wb.getValue(S, 0, 0)).toBe(cyc);
    expect(wb.getValue(S, 0, 1)).toBe(cyc);
    expect(wb.getValue(S, 0, 2)).toBe(cyc); // propagated, not itself a member
    expect(wb.getValue(S, 0, 3)).toBe(5);
    expect(wb.getValue(S, 0, 4)).toBe(cyc);

    const r = wb.setCell(S, 0, 1, '7');
    expect(r.cycles).toBe(0);
    expect(wb.getValue(S, 0, 0)).toBe(8);
    expect(wb.getValue(S, 0, 2)).toBe(80);
  });

  it('counts only real members as cycles', () => {
    const wb = new Workbook([S]);
    const r = wb.setCells([
      { sheet: S, row: 0, col: 0, raw: '=B1' },
      { sheet: S, row: 0, col: 1, raw: '=A1' },
      { sheet: S, row: 0, col: 2, raw: '=A1' },
    ]);
    expect(r.cycles).toBe(2);
  });

  it('detects cycles through ranges', () => {
    const wb = new Workbook([S]);
    wb.setCell(S, 4, 0, '=SUM(A1:A10)');
    expect(wb.getValue(S, 4, 0)).toBe(CellError.of('#CYCLE!'));
  });

  it('handles long dependency chains without recursion limits', () => {
    const wb = new Workbook([S]);
    const edits = [{ sheet: S, row: 0, col: 0, raw: '1' }];
    for (let r = 1; r < 20_000; r++) edits.push({ sheet: S, row: r, col: 0, raw: `=A${r}+1` });
    wb.setCells(edits);
    expect(wb.getValue(S, 19_999, 0)).toBe(20_000);
    // Close the loop: a 20k-member cycle must not blow the stack.
    const r = wb.setCell(S, 0, 0, '=A20000');
    expect(r.cycles).toBe(20_000);
  });

  it('resolves cross-sheet references, including sheets added later and case-insensitive names', () => {
    const wb = new Workbook(['Summary']);
    wb.setCell('Summary', 0, 0, '=SUM(data!A1:A2)*2');
    expect(wb.getValue('Summary', 0, 0)).toBe(CellError.of('#REF!'));
    wb.addSheet('Data');
    expect(wb.getCell('Summary', 0, 0).raw).toBe('=SUM(Data!A1:A2)*2');
    expect(wb.getValue('Summary', 0, 0)).toBe(0);
    wb.setCells([
      { sheet: 'Data', row: 0, col: 0, raw: '3' },
      { sheet: 'Data', row: 1, col: 0, raw: '4' },
    ]);
    expect(wb.getValue('Summary', 0, 0)).toBe(14);
  });

  it('repairs formulas that referenced a sheet before it existed (same spelling)', () => {
    const wb = new Workbook(['Summary']);
    wb.setCell('Summary', 0, 0, '=Data!A1+1');
    wb.addSheet('Data');
    expect(wb.getValue('Summary', 0, 0)).toBe(1);
  });

  it('validates the whole batch before mutating anything', () => {
    const wb = new Workbook([S]);
    wb.setCell(S, 0, 0, '1');
    expect(() =>
      wb.setCells([
        { sheet: S, row: 0, col: 0, raw: '2' },
        { sheet: S, row: 1, col: 0, raw: '=SUM(' },
      ]),
    ).toThrow(EngineError);
    expect(wb.getValue(S, 0, 0)).toBe(1);
    expect(() => wb.setCell('Nope', 0, 0, '1')).toThrow(/unknown sheet/);
    expect(() => wb.setCell(S, -1, 0, '1')).toThrow(/outside the grid/);
    expect(() => wb.addSheet('sheet1')).toThrow(/already exists/);
    expect(() => wb.addSheet('bad:name')).toThrow(/invalid sheet name/);
  });

  it('clearing a cell reports it and recalculates dependents', () => {
    const wb = new Workbook([S]);
    wb.setCells([
      { sheet: S, row: 0, col: 0, raw: '4' },
      { sheet: S, row: 0, col: 1, raw: '=A1*2' },
    ]);
    const r = wb.setCell(S, 0, 0, '');
    expect(wb.getValue(S, 0, 1)).toBe(0);
    expect(r.changed).toContainEqual({ sheet: S, row: 0, col: 0, raw: '', value: null });
    expect(wb.size).toBe(1);
  });

  it('traces direct precedents and dependents', () => {
    const wb = new Workbook([S, 'Other']);
    wb.setCells([
      { sheet: S, row: 0, col: 0, raw: '1' },
      { sheet: S, row: 1, col: 0, raw: '=A1+SUM(Other!B1:B3)' },
      { sheet: 'Other', row: 0, col: 0, raw: '=Sheet1!A1' },
    ]);
    expect(wb.trace(S, 1, 0).precedents).toEqual(['A1', 'Other!B1:B3']);
    expect(wb.trace(S, 0, 0).dependents).toEqual(['A2', 'Other!A1']);
  });

  it('fills a formula across a range translating relative references', () => {
    const wb = new Workbook([S]);
    wb.setCells([
      { sheet: S, row: 0, col: 0, raw: '1' },
      { sheet: S, row: 1, col: 0, raw: '2' },
      { sheet: S, row: 2, col: 0, raw: '3' },
      { sheet: S, row: 0, col: 1, raw: '=A1*$D$1' },
      { sheet: S, row: 0, col: 3, raw: '10' },
    ]);
    wb.fill(S, { row: 0, col: 1 }, { row: 1, col: 1, rows: 2, cols: 1 });
    expect(wb.getCell(S, 2, 1).raw).toBe('=A3*$D$1');
    expect(wb.getValue(S, 2, 1)).toBe(30);
    wb.fill(S, { row: 0, col: 1 }, { row: 0, col: 0, rows: 1, cols: 1 }); // =@(col -1) -> #REF!
    expect(wb.getCell(S, 0, 0).raw).toBe('=#REF!*$D$1');
  });
});
