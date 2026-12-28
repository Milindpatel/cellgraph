import {
  compareScalars,
  Errors,
  isError,
  isRange,
  normalizeNumber,
  parseNumeric,
  toBoolean,
  toNumber,
  toText,
  type CellError,
  type RangeValue,
  type Scalar,
  type Value,
} from './values.js';

/** Lazily evaluated argument, so IF/IFERROR/AND/OR can short-circuit. */
export type Thunk = () => Value;

export interface FunctionDef {
  minArgs: number;
  maxArgs: number;
  /** Lazy functions receive thunks; eager ones receive evaluated values. */
  lazy?: boolean;
  call(args: Value[] | Thunk[]): Value;
}

type Eager = (args: Value[]) => Value;
type Lazy = (args: Thunk[]) => Value;

const INF = Number.POSITIVE_INFINITY;

function eager(minArgs: number, maxArgs: number, fn: Eager): FunctionDef {
  return { minArgs, maxArgs, call: (a) => fn(a as Value[]) };
}
function lazy(minArgs: number, maxArgs: number, fn: Lazy): FunctionDef {
  return { minArgs, maxArgs, lazy: true, call: (a) => fn(a as Thunk[]) };
}

/** Collapse a value to a scalar; a range in scalar position is a #VALUE! error (no implicit intersection). */
export function scalarOf(v: Value): Scalar {
  if (isRange(v)) {
    if (v.rows === 1 && v.cols === 1) return v.values[0]![0]!;
    return Errors.value;
  }
  return v;
}

function num(v: Value): number | CellError {
  return toNumber(scalarOf(v));
}

/** Validate a numeric result: NaN/Infinity become #NUM!. */
function result(n: number): Scalar {
  return Number.isFinite(n) ? normalizeNumber(n) : Errors.num;
}

/**
 * Collect numbers for aggregate functions with spreadsheet rules:
 * values inside ranges skip text/booleans/blanks; direct arguments are coerced.
 * The first error encountered is returned.
 */
function collectNumbers(args: Value[]): number[] | CellError {
  const out: number[] = [];
  for (const a of args) {
    if (isRange(a)) {
      for (const row of a.values)
        for (const v of row) {
          if (isError(v)) return v;
          if (typeof v === 'number') out.push(v);
        }
    } else {
      if (a === null) continue;
      const n = toNumber(a);
      if (isError(n)) return n;
      out.push(n);
    }
  }
  return out;
}

function flatten(v: Value): Scalar[] {
  if (isRange(v)) return v.values.flat();
  return [v];
}

function aggregate(fn: (xs: number[]) => Scalar): FunctionDef {
  return eager(1, INF, (args) => {
    const xs = collectNumbers(args);
    return isError(xs) ? xs : fn(xs);
  });
}

function numeric1(fn: (x: number) => number): FunctionDef {
  return eager(1, 1, ([a]) => {
    const x = num(a!);
    return isError(x) ? x : result(fn(x));
  });
}

function text1(fn: (s: string) => Value): FunctionDef {
  return eager(1, 1, ([a]) => {
    const s = toText(scalarOf(a!));
    return isError(s) ? s : fn(s);
  });
}

/** Criteria for SUMIF/COUNTIF: ">5", "<>x", "=10", "abc", 7, and wildcards * and ?. */
export function buildCriteria(criterion: Scalar): (v: Scalar) => boolean {
  if (typeof criterion !== 'string') {
    return (v) => !isError(v) && !isError(criterion) && v !== null && compareScalars(v, criterion) === 0;
  }
  const m = /^(<=|>=|<>|=|<|>)?(.*)$/s.exec(criterion)!;
  const op = m[1] ?? '=';
  const operandText = m[2]!;
  const asNum = parseNumeric(operandText);
  const operand: Scalar = asNum !== null ? asNum : operandText;
  const wildcard = typeof operand === 'string' && /[*?]/.test(operand) && (op === '=' || op === '<>');
  const re = wildcard
    ? new RegExp(
        `^${operandText
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.')}$`,
        'is',
      )
    : null;
  return (v) => {
    if (isError(v)) return false;
    if (re) {
      const hit = typeof v === 'string' && re.test(v);
      return op === '=' ? hit : !hit;
    }
    if (operandText === '' && op === '=') return v === null || v === '';
    if (operandText === '' && op === '<>') return v !== null && v !== '';
    if (v === null) return op === '<>';
    // Ordering comparisons only apply between like types.
    if (op !== '=' && op !== '<>' && typeof v !== typeof operand) return false;
    const c = compareScalars(v, operand);
    switch (op) {
      case '=':
        return c === 0 && typeof v === typeof operand;
      case '<>':
        return !(c === 0 && typeof v === typeof operand);
      case '<':
        return c < 0;
      case '>':
        return c > 0;
      case '<=':
        return c <= 0;
      default:
        return c >= 0;
    }
  };
}

function asRange(v: Value): RangeValue {
  if (isRange(v)) return v;
  return { kind: 'range', rows: 1, cols: 1, values: [[v]] };
}

/** Exact match (case-insensitive) or approximate match on ascending data: index of largest value <= key. */
function lookupIndex(values: Scalar[], key: Exclude<Scalar, CellError>, exact: boolean): number {
  if (exact) {
    if (typeof key === 'string' && /[*?]/.test(key)) {
      const pred = buildCriteria(key);
      return values.findIndex((v) => pred(v));
    }
    return values.findIndex(
      (v) => !isError(v) && v !== null && typeof v === typeof key && compareScalars(v, key) === 0,
    );
  }
  // Binary search like Excel; assumes ascending order and ignores values of other types.
  let lo = 0;
  let hi = values.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = values[mid]!;
    if (isError(v) || v === null || typeof v !== typeof key) {
      // Fall back to a linear scan when types are mixed.
      for (let i = values.length - 1; i >= 0; i--) {
        const w = values[i]!;
        if (!isError(w) && w !== null && typeof w === typeof key && compareScalars(w, key) <= 0) return i;
      }
      return -1;
    }
    if (compareScalars(v, key) <= 0) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

export const FUNCTIONS: Record<string, FunctionDef> = {
  SUM: aggregate((xs) => result(xs.reduce((a, b) => a + b, 0))),
  PRODUCT: aggregate((xs) => result(xs.reduce((a, b) => a * b, 1))),
  AVERAGE: aggregate((xs) => (xs.length === 0 ? Errors.div0 : result(xs.reduce((a, b) => a + b, 0) / xs.length))),
  MIN: aggregate((xs) => (xs.length === 0 ? 0 : Math.min(...xs))),
  MAX: aggregate((xs) => (xs.length === 0 ? 0 : Math.max(...xs))),
  MEDIAN: aggregate((xs) => {
    if (xs.length === 0) return Errors.num;
    const s = [...xs].sort((a, b) => a - b);
    const mid = s.length >> 1;
    return result(s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2);
  }),
  STDEV: aggregate((xs) => {
    if (xs.length < 2) return Errors.div0;
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    return result(Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1)));
  }),
  COUNT: eager(1, INF, (args) => {
    let n = 0;
    for (const a of args) for (const v of flatten(a)) if (typeof v === 'number') n++;
    return n;
  }),
  COUNTA: eager(1, INF, (args) => {
    let n = 0;
    for (const a of args) for (const v of flatten(a)) if (v !== null) n++;
    return n;
  }),
  COUNTBLANK: eager(1, 1, ([a]) => flatten(a!).filter((v) => v === null || v === '').length),

  ABS: numeric1(Math.abs),
  SQRT: eager(1, 1, ([a]) => {
    const x = num(a!);
    if (isError(x)) return x;
    return x < 0 ? Errors.num : result(Math.sqrt(x));
  }),
  INT: numeric1(Math.floor),
  SIGN: numeric1(Math.sign),
  EXP: numeric1(Math.exp),
  LN: eager(1, 1, ([a]) => {
    const x = num(a!);
    if (isError(x)) return x;
    return x <= 0 ? Errors.num : result(Math.log(x));
  }),
  POWER: eager(2, 2, ([a, b]) => {
    const x = num(a!);
    const y = num(b!);
    if (isError(x)) return x;
    if (isError(y)) return y;
    return result(x ** y);
  }),
  MOD: eager(2, 2, ([a, b]) => {
    const x = num(a!);
    const d = num(b!);
    if (isError(x)) return x;
    if (isError(d)) return d;
    if (d === 0) return Errors.div0;
    return result(x - d * Math.floor(x / d)); // sign follows divisor, like Excel
  }),
  ROUND: eager(1, 2, ([a, b]) => {
    const x = num(a!);
    const d = b === undefined ? 0 : num(b);
    if (isError(x)) return x;
    if (isError(d)) return d;
    const f = 10 ** Math.trunc(d);
    // Round half away from zero, compensating for binary representation (1.005 -> 1.01).
    return result((Math.sign(x) * Math.round(normalizeNumber(Math.abs(x) * f))) / f);
  }),

  IF: lazy(2, 3, ([cond, whenTrue, whenFalse]) => {
    const c = toBoolean(scalarOf(cond!()));
    if (isError(c)) return c;
    if (c) return whenTrue!();
    return whenFalse ? whenFalse() : false;
  }),
  IFERROR: lazy(2, 2, ([value, fallback]) => {
    const v = value!();
    return isError(scalarOf(v)) ? fallback!() : v;
  }),
  AND: lazy(1, INF, (args) => {
    for (const t of args) {
      for (const v of flatten(t())) {
        if (v === null || typeof v === 'string') continue;
        const b = toBoolean(v);
        if (isError(b)) return b;
        if (!b) return false;
      }
    }
    return true;
  }),
  OR: lazy(1, INF, (args) => {
    for (const t of args) {
      for (const v of flatten(t())) {
        if (v === null || typeof v === 'string') continue;
        const b = toBoolean(v);
        if (isError(b)) return b;
        if (b) return true;
      }
    }
    return false;
  }),
  NOT: eager(1, 1, ([a]) => {
    const b = toBoolean(scalarOf(a!));
    return isError(b) ? b : !b;
  }),

  ISBLANK: eager(1, 1, ([a]) => scalarOf(a!) === null),
  ISNUMBER: eager(1, 1, ([a]) => typeof scalarOf(a!) === 'number'),
  ISTEXT: eager(1, 1, ([a]) => typeof scalarOf(a!) === 'string'),
  ISERROR: eager(1, 1, ([a]) => isError(scalarOf(a!))),
  NA: eager(0, 0, () => Errors.na),

  CONCAT: eager(1, INF, (args) => {
    let out = '';
    for (const a of args)
      for (const v of flatten(a)) {
        const s = toText(v);
        if (isError(s)) return s;
        out += s;
      }
    return out;
  }),
  CONCATENATE: eager(1, INF, (args) => {
    let out = '';
    for (const a of args) {
      const s = toText(scalarOf(a));
      if (isError(s)) return s;
      out += s;
    }
    return out;
  }),
  LEN: text1((s) => s.length),
  UPPER: text1((s) => s.toUpperCase()),
  LOWER: text1((s) => s.toLowerCase()),
  TRIM: text1((s) => s.trim().replace(/ {2,}/g, ' ')),
  LEFT: eager(1, 2, ([a, b]) => {
    const s = toText(scalarOf(a!));
    const n = b === undefined ? 1 : num(b);
    if (isError(s)) return s;
    if (isError(n)) return n;
    return n < 0 ? Errors.value : s.slice(0, Math.trunc(n));
  }),
  RIGHT: eager(1, 2, ([a, b]) => {
    const s = toText(scalarOf(a!));
    const n = b === undefined ? 1 : num(b);
    if (isError(s)) return s;
    if (isError(n)) return n;
    if (n < 0) return Errors.value;
    const k = Math.trunc(n);
    return k === 0 ? '' : s.slice(-k);
  }),
  MID: eager(3, 3, ([a, b, c]) => {
    const s = toText(scalarOf(a!));
    const start = num(b!);
    const len = num(c!);
    if (isError(s)) return s;
    if (isError(start)) return start;
    if (isError(len)) return len;
    if (start < 1 || len < 0) return Errors.value;
    return s.substr(Math.trunc(start) - 1, Math.trunc(len));
  }),

  SUMIF: eager(2, 3, ([range, crit, sumRange]) => {
    const r = asRange(range!);
    const s = sumRange === undefined ? r : asRange(sumRange);
    const c = scalarOf(crit!);
    if (isError(c)) return c;
    const pred = buildCriteria(c);
    let total = 0;
    for (let i = 0; i < r.rows; i++)
      for (let j = 0; j < r.cols; j++) {
        if (!pred(r.values[i]![j]!)) continue;
        const v = s.values[i]?.[j] ?? null;
        if (isError(v)) return v;
        if (typeof v === 'number') total += v;
      }
    return result(total);
  }),
  COUNTIF: eager(2, 2, ([range, crit]) => {
    const c = scalarOf(crit!);
    if (isError(c)) return c;
    const pred = buildCriteria(c);
    return flatten(range!).filter((v) => pred(v)).length;
  }),
  AVERAGEIF: eager(2, 3, ([range, crit, avgRange]) => {
    const r = asRange(range!);
    const s = avgRange === undefined ? r : asRange(avgRange);
    const c = scalarOf(crit!);
    if (isError(c)) return c;
    const pred = buildCriteria(c);
    let total = 0;
    let n = 0;
    for (let i = 0; i < r.rows; i++)
      for (let j = 0; j < r.cols; j++) {
        if (!pred(r.values[i]![j]!)) continue;
        const v = s.values[i]?.[j] ?? null;
        if (isError(v)) return v;
        if (typeof v === 'number') {
          total += v;
          n++;
        }
      }
    return n === 0 ? Errors.div0 : result(total / n);
  }),

  VLOOKUP: eager(3, 4, ([key, table, colIdx, approx]) => {
    const k = scalarOf(key!);
    if (isError(k)) return k;
    if (k === null) return Errors.na;
    const t = asRange(table!);
    const c = num(colIdx!);
    if (isError(c)) return c;
    const col = Math.trunc(c);
    if (col < 1 || col > t.cols) return Errors.ref;
    let isApprox = true;
    if (approx !== undefined) {
      const b = toBoolean(scalarOf(approx));
      if (isError(b)) return b;
      isApprox = b;
    }
    const idx = lookupIndex(
      t.values.map((row) => row[0]!),
      k,
      !isApprox,
    );
    return idx < 0 ? Errors.na : t.values[idx]![col - 1]!;
  }),
  MATCH: eager(2, 3, ([key, range, type]) => {
    const k = scalarOf(key!);
    if (isError(k)) return k;
    if (k === null) return Errors.na;
    const r = asRange(range!);
    if (r.rows !== 1 && r.cols !== 1) return Errors.na;
    const mt = type === undefined ? 1 : num(type);
    if (isError(mt)) return mt;
    if (mt < 0) return Errors.na; // descending match type not supported
    const idx = lookupIndex(r.values.flat(), k, mt === 0);
    return idx < 0 ? Errors.na : idx + 1;
  }),
  INDEX: eager(2, 3, ([range, rowArg, colArg]) => {
    const r = asRange(range!);
    const rn = num(rowArg!);
    const cn = colArg === undefined ? (r.rows === 1 ? rn : 1) : num(colArg);
    if (isError(rn)) return rn;
    if (isError(cn)) return cn;
    // A single row with one index argument indexes by column.
    const row = colArg === undefined && r.rows === 1 ? 1 : Math.trunc(rn);
    const col = Math.trunc(cn);
    if (row < 1 || col < 1 || row > r.rows || col > r.cols) return Errors.ref;
    return r.values[row - 1]![col - 1]!;
  }),
};

export function isKnownFunction(name: string): boolean {
  return Object.hasOwn(FUNCTIONS, name);
}
