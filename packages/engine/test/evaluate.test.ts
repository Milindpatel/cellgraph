import { describe, expect, it } from 'vitest';
import { CellError, Workbook, type Scalar } from '../src/index.js';

function calc(formula: string, cells: Record<string, string> = {}): Scalar {
  const wb = new Workbook(['Sheet1']);
  const edits = Object.entries(cells).map(([a1, raw]) => {
    const m = /^([A-Z]+)(\d+)$/.exec(a1)!;
    return { sheet: 'Sheet1', row: Number(m[2]) - 1, col: m[1]!.charCodeAt(0) - 65, raw };
  });
  edits.push({ sheet: 'Sheet1', row: 99, col: 25, raw: `=${formula}` });
  wb.setCells(edits);
  return wb.getValue('Sheet1', 99, 25);
}
const err = (code: string) => CellError.of(code as never);

describe('evaluation semantics', () => {
  it('does arithmetic with spreadsheet rounding', () => {
    expect(calc('0.1+0.2')).toBe(0.3);
    expect(calc('-2^2')).toBe(4);
    expect(calc('2^3^2')).toBe(64);
    expect(calc('50%*10')).toBe(5);
    expect(calc('1/0')).toBe(err('#DIV/0!'));
    expect(calc('"3"+4')).toBe(7);
    expect(calc('"abc"+1')).toBe(err('#VALUE!'));
    expect(calc('TRUE+1')).toBe(2);
  });

  it('compares like Excel (case-insensitive text, numbers < text < booleans, blank coercion)', () => {
    expect(calc('"abc"="ABC"')).toBe(true);
    expect(calc('1<"a"')).toBe(true);
    expect(calc('"z"<TRUE')).toBe(true);
    expect(calc('A1=0')).toBe(true);
    expect(calc('A1=""')).toBe(true);
  });

  it('concatenates and formats numbers', () => {
    expect(calc('"x"&1.50&TRUE')).toBe('x1.5TRUE');
    expect(calc('CONCAT(A1:A3)', { A1: 'a', A2: '2', A3: 'c' })).toBe('a2c');
  });

  it('aggregates over ranges, skipping text in ranges but coercing direct args', () => {
    const cells = { A1: '1', A2: '2', A3: 'text', A4: 'TRUE', A5: '' };
    expect(calc('SUM(A1:A5)', cells)).toBe(3);
    expect(calc('SUM(A1:A5,"4",TRUE)', cells)).toBe(8);
    expect(calc('AVERAGE(A1:A5)', cells)).toBe(1.5);
    expect(calc('COUNT(A1:A5)', cells)).toBe(2);
    expect(calc('COUNTA(A1:A5)', cells)).toBe(4);
    expect(calc('MAX(A1:A5)', cells)).toBe(2);
    expect(calc('AVERAGE(B1:B3)')).toBe(err('#DIV/0!'));
    expect(calc('MEDIAN(1,5,3,4)')).toBe(3.5);
    expect(calc('ROUND(STDEV(2,4,4,4,5,5,7,9),4)')).toBe(2.1381);
  });

  it('propagates errors from ranges', () => {
    expect(calc('SUM(A1:A2)', { A1: '1', A2: '=1/0' })).toBe(err('#DIV/0!'));
  });

  it('short-circuits IF / IFERROR / AND / OR', () => {
    expect(calc('IF(1>0,"yes",1/0)')).toBe('yes');
    expect(calc('IF(0,1)')).toBe(false);
    expect(calc('IFERROR(1/0,"fallback")')).toBe('fallback');
    expect(calc('AND(TRUE,1,A1:A2)', { A1: 'x', A2: '1' })).toBe(true);
    expect(calc('OR(FALSE,0)')).toBe(false);
    expect(calc('NOT(0)')).toBe(true);
  });

  it('handles text functions', () => {
    expect(calc('UPPER(LEFT("hello",2))&RIGHT("hello",3)&MID("hello",2,3)')).toBe('HElloell');
    expect(calc('LEN(TRIM("  a   b "))')).toBe(3);
  });

  it('rounds half away from zero without float artefacts', () => {
    expect(calc('ROUND(1.005,2)')).toBe(1.01);
    expect(calc('ROUND(-2.5,0)')).toBe(-3);
    expect(calc('ROUND(1234.5,-2)')).toBe(1200);
    expect(calc('MOD(-3,2)')).toBe(1);
  });

  it('supports conditional aggregation with criteria and wildcards', () => {
    const cells = { A1: 'apple', A2: 'banana', A3: 'apricot', B1: '10', B2: '20', B3: '30' };
    expect(calc('SUMIF(A1:A3,"ap*",B1:B3)', cells)).toBe(40);
    expect(calc('COUNTIF(B1:B3,">15")', cells)).toBe(2);
    expect(calc('COUNTIF(A1:A3,"<>banana")', cells)).toBe(2);
    expect(calc('AVERAGEIF(B1:B3,">=20")', cells)).toBe(25);
    expect(calc('SUMIF(B1:B3,20)', cells)).toBe(20);
  });

  it('looks values up with VLOOKUP / MATCH / INDEX', () => {
    const cells = { A1: '1', A2: '5', A3: '10', B1: 'low', B2: 'mid', B3: 'high', C1: 'Ann', C2: 'Bob' };
    expect(calc('VLOOKUP(7,A1:B3,2)', cells)).toBe('mid');
    expect(calc('VLOOKUP(5,A1:B3,2,FALSE)', cells)).toBe('mid');
    expect(calc('VLOOKUP(6,A1:B3,2,FALSE)', cells)).toBe(err('#N/A'));
    expect(calc('VLOOKUP(5,A1:B3,3,FALSE)', cells)).toBe(err('#REF!'));
    expect(calc('MATCH("bob",C1:C2,0)', cells)).toBe(2);
    expect(calc('INDEX(A1:B3,MATCH(10,A1:A3,0),2)', cells)).toBe('high');
    expect(calc('INDEX(A1:A3,4)', cells)).toBe(err('#REF!'));
  });

  it('returns #NAME? for unknown functions and names, #VALUE! for bad arity', () => {
    expect(calc('NOPE(1)')).toBe(err('#NAME?'));
    expect(calc('revenue*2')).toBe(err('#NAME?'));
    expect(calc('ABS(1,2)')).toBe(err('#VALUE!'));
  });

  it('formula pointing at an empty cell yields 0, and a multi-cell range in scalar position is #VALUE!', () => {
    expect(calc('B5')).toBe(0);
    expect(calc('A1:A2+1', { A1: '1', A2: '2' })).toBe(err('#VALUE!'));
  });
});
