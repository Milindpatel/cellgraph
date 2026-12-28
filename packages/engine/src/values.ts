export type ErrorCode = '#DIV/0!' | '#VALUE!' | '#REF!' | '#NAME?' | '#NUM!' | '#N/A' | '#CYCLE!';

export const ERROR_CODES: readonly ErrorCode[] = ['#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A', '#CYCLE!'];

/** Spreadsheet error value. Instances are interned so `===` comparison works. */
export class CellError {
  private static readonly interned = new Map<ErrorCode, CellError>();
  private constructor(readonly code: ErrorCode) {}

  static of(code: ErrorCode): CellError {
    let e = CellError.interned.get(code);
    if (!e) {
      e = new CellError(code);
      CellError.interned.set(code, e);
    }
    return e;
  }

  toString(): string {
    return this.code;
  }

  toJSON(): { error: ErrorCode } {
    return { error: this.code };
  }
}

export const Errors = {
  div0: CellError.of('#DIV/0!'),
  value: CellError.of('#VALUE!'),
  ref: CellError.of('#REF!'),
  name: CellError.of('#NAME?'),
  num: CellError.of('#NUM!'),
  na: CellError.of('#N/A'),
  cycle: CellError.of('#CYCLE!'),
} as const;

/** A scalar cell value. `null` is an empty cell. */
export type Scalar = number | string | boolean | null | CellError;

/** A rectangular block of values produced by a range reference. Row-major. */
export interface RangeValue {
  kind: 'range';
  rows: number;
  cols: number;
  values: Scalar[][];
}

export type Value = Scalar | RangeValue;

export function isError(v: unknown): v is CellError {
  return v instanceof CellError;
}

export function isRange(v: Value): v is RangeValue {
  return typeof v === 'object' && v !== null && !(v instanceof CellError) && v.kind === 'range';
}

/** Round away binary floating-point noise the way spreadsheets display it (15 significant digits). */
export function normalizeNumber(n: number): number {
  if (!Number.isFinite(n)) return n;
  if (n === 0) return 0; // also folds -0
  return Number(n.toPrecision(15));
}

const NUMERIC_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

export function parseNumeric(text: string): number | null {
  const t = text.trim();
  if (t === '' || !NUMERIC_RE.test(t)) return null;
  return Number(t);
}

export function toNumber(v: Scalar): number | CellError {
  if (typeof v === 'number') return v;
  if (v === null) return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof CellError) return v;
  const n = parseNumeric(v);
  return n === null ? Errors.value : n;
}

export function toText(v: Scalar): string | CellError {
  if (v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (v instanceof CellError) return v;
  return formatNumber(v);
}

export function toBoolean(v: Scalar): boolean | CellError {
  if (typeof v === 'boolean') return v;
  if (v === null) return false;
  if (typeof v === 'number') return v !== 0;
  if (v instanceof CellError) return v;
  const u = v.toUpperCase();
  if (u === 'TRUE') return true;
  if (u === 'FALSE') return false;
  return Errors.value;
}

export function formatNumber(n: number): string {
  const v = normalizeNumber(n);
  if (Number.isInteger(v) && Math.abs(v) < 1e21) return v.toString();
  return String(v);
}

/** Type rank used by comparison operators: numbers < text < booleans (Excel ordering). */
function typeRank(v: number | string | boolean): number {
  return typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2;
}

/**
 * Three-way compare two non-error scalars with spreadsheet semantics:
 * empty acts like 0 against numbers, "" against text, FALSE against booleans;
 * text compares case-insensitively.
 */
export function compareScalars(a: Exclude<Scalar, CellError>, b: Exclude<Scalar, CellError>): number {
  if (a === null && b === null) return 0;
  if (a === null) a = typeof b === 'number' ? 0 : typeof b === 'string' ? '' : false;
  if (b === null) b = typeof a === 'number' ? 0 : typeof a === 'string' ? '' : false;
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === 'string' && typeof b === 'string') {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  const x = Number(a);
  const y = Number(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Parse what a user typed into a cell (non-formula input). */
export function parseLiteralInput(raw: string): Scalar {
  if (raw === '') return null;
  const n = parseNumeric(raw);
  if (n !== null) return n;
  const u = raw.trim().toUpperCase();
  if (u === 'TRUE') return true;
  if (u === 'FALSE') return false;
  const err = ERROR_CODES.find((c) => c === u);
  if (err) return CellError.of(err);
  // A leading apostrophe forces text, e.g. '0042
  if (raw.startsWith("'")) return raw.slice(1);
  return raw;
}

export function scalarEquals(a: Scalar, b: Scalar): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b);
  return false;
}
