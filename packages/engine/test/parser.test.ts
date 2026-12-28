import { describe, expect, it } from 'vitest';
import { FormulaSyntaxError, parseFormula, printFormula } from '../src/index.js';

const roundTrip = (src: string) => printFormula(parseFormula(src));

describe('parser', () => {
  it('parses references, ranges and sheet-qualified references', () => {
    expect(parseFormula('A1')).toMatchObject({ type: 'ref', sheet: null, ref: { row: 0, col: 0 } });
    expect(parseFormula('$B$7')).toMatchObject({ type: 'ref', ref: { row: 6, col: 1, rowAbs: true, colAbs: true } });
    expect(parseFormula('Data!C3:A1')).toMatchObject({
      type: 'range',
      sheet: 'Data',
      start: { row: 0, col: 0 },
      end: { row: 2, col: 2 },
    });
    expect(parseFormula("'Q1 Sales'!A1")).toMatchObject({ type: 'ref', sheet: 'Q1 Sales' });
  });

  it('follows Excel operator precedence', () => {
    // unary minus binds tighter than ^, so -2^2 = 4
    expect(parseFormula('-2^2')).toMatchObject({ type: 'binary', op: '^', left: { type: 'unary' } });
    expect(parseFormula('1+2*3')).toMatchObject({ type: 'binary', op: '+', right: { type: 'binary', op: '*' } });
    expect(parseFormula('1&2=12')).toMatchObject({ type: 'binary', op: '=', left: { op: '&' } });
    expect(parseFormula('2^3^2')).toMatchObject({ type: 'binary', op: '^', left: { type: 'binary', op: '^' } });
  });

  it('canonicalises function names and round-trips text', () => {
    expect(roundTrip('sum( a1:b2 , 3 )')).toBe('SUM(A1:B2,3)');
    expect(roundTrip('IF(A1>=10,"big ""x""",-(B2%))')).toBe('IF(A1>=10,"big ""x""",-(B2%))');
    expect(roundTrip("'My Sheet'!$A$1+Other!B2")).toBe("'My Sheet'!$A$1+Other!B2");
    expect(roundTrip('#REF!+1')).toBe('#REF!+1');
    expect(roundTrip('TRUE<>false')).toBe('TRUE<>FALSE');
  });

  it('reports syntax errors with a position', () => {
    for (const bad of ['1+', 'SUM(1,', '(1', '1 2', '"open', 'A1:', 'Sheet1!foo', '1A', '@']) {
      expect(() => parseFormula(bad), bad).toThrow(FormulaSyntaxError);
    }
    try {
      parseFormula('1+*2');
    } catch (e) {
      expect((e as FormulaSyntaxError).position).toBe(2);
    }
  });

  it('rejects pathologically deep nesting instead of overflowing the stack', () => {
    expect(() => parseFormula('('.repeat(1000) + '1' + ')'.repeat(1000))).toThrow(/nested too deeply/);
  });

  it('treats unknown bare identifiers as names (evaluated to #NAME?)', () => {
    expect(parseFormula('revenue')).toEqual({ type: 'name', name: 'revenue' });
  });
});
