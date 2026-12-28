import type { Node } from './ast.js';
import { FUNCTIONS, scalarOf, type Thunk } from './functions.js';
import {
  compareScalars,
  Errors,
  isError,
  isRange,
  toNumber,
  toText,
  normalizeNumber,
  CellError,
  type Scalar,
  type Value,
} from './values.js';

export interface EvalContext {
  /** Sheet that owns the formula; unqualified references resolve here. */
  sheet: string;
  hasSheet(name: string): boolean;
  value(sheet: string, row: number, col: number): Scalar;
}

/** Guard against accidentally materialising huge ranges in one formula. */
export const MAX_RANGE_CELLS = 250_000;

export function evaluate(node: Node, ctx: EvalContext): Value {
  switch (node.type) {
    case 'num':
      return node.value;
    case 'str':
      return node.value;
    case 'bool':
      return node.value;
    case 'err':
      return CellError.of(node.code);
    case 'name':
      return Errors.name;
    case 'group':
      return evaluate(node.expr, ctx);
    case 'ref': {
      const sheet = node.sheet ?? ctx.sheet;
      if (!ctx.hasSheet(sheet)) return Errors.ref;
      return ctx.value(sheet, node.ref.row, node.ref.col);
    }
    case 'range': {
      const sheet = node.sheet ?? ctx.sheet;
      if (!ctx.hasSheet(sheet)) return Errors.ref;
      const rows = node.end.row - node.start.row + 1;
      const cols = node.end.col - node.start.col + 1;
      if (rows * cols > MAX_RANGE_CELLS) return Errors.num;
      const values: Scalar[][] = [];
      for (let r = 0; r < rows; r++) {
        const row: Scalar[] = new Array<Scalar>(cols);
        for (let c = 0; c < cols; c++) row[c] = ctx.value(sheet, node.start.row + r, node.start.col + c);
        values.push(row);
      }
      return { kind: 'range', rows, cols, values };
    }
    case 'unary': {
      const n = toNumber(scalarOf(evaluate(node.arg, ctx)));
      if (isError(n)) return n;
      return node.op === '-' ? -n : n;
    }
    case 'percent': {
      const n = toNumber(scalarOf(evaluate(node.arg, ctx)));
      return isError(n) ? n : normalizeNumber(n / 100);
    }
    case 'binary':
      return binary(node.op, scalarOf(evaluate(node.left, ctx)), scalarOf(evaluate(node.right, ctx)));
    case 'call': {
      const fn = FUNCTIONS[node.name];
      if (!fn) return Errors.name;
      if (node.args.length < fn.minArgs || node.args.length > fn.maxArgs) return Errors.value;
      if (fn.lazy) {
        const thunks: Thunk[] = node.args.map((a) => () => evaluate(a, ctx));
        return fn.call(thunks);
      }
      return fn.call(node.args.map((a) => evaluate(a, ctx)));
    }
  }
}

function binary(op: string, a: Scalar, b: Scalar): Scalar {
  if (isError(a)) return a;
  if (isError(b)) return b;
  switch (op) {
    case '&': {
      const x = toText(a);
      const y = toText(b);
      if (isError(x)) return x;
      if (isError(y)) return y;
      return x + y;
    }
    case '=':
      return compareScalars(a, b) === 0;
    case '<>':
      return compareScalars(a, b) !== 0;
    case '<':
      return compareScalars(a, b) < 0;
    case '>':
      return compareScalars(a, b) > 0;
    case '<=':
      return compareScalars(a, b) <= 0;
    case '>=':
      return compareScalars(a, b) >= 0;
  }
  const x = toNumber(a);
  const y = toNumber(b);
  if (isError(x)) return x;
  if (isError(y)) return y;
  let r: number;
  switch (op) {
    case '+':
      r = x + y;
      break;
    case '-':
      r = x - y;
      break;
    case '*':
      r = x * y;
      break;
    case '/':
      if (y === 0) return Errors.div0;
      r = x / y;
      break;
    case '^':
      if (x === 0 && y < 0) return Errors.div0;
      r = x ** y;
      break;
    default:
      return Errors.value;
  }
  return Number.isFinite(r) ? normalizeNumber(r) : Errors.num;
}

/** Final value stored in a cell: ranges collapse to a scalar, and a formula pointing at an empty cell yields 0. */
export function finalizeFormulaValue(v: Value): Scalar {
  const s = isRange(v) ? scalarOf(v) : v;
  return s === null ? 0 : s;
}
