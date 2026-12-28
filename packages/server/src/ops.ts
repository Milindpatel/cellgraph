import {
  MAX_COLS,
  MAX_FORMULA_LENGTH,
  MAX_ROWS,
  MAX_STRUCTURAL_COUNT,
  parseA1,
  parseFormula,
  printFormula,
  rewriteForStructuralChange,
  shiftIndex,
  shiftSpan,
  type Axis,
  type StructuralChange,
} from '@cellgraph/engine';
import { z } from 'zod';
import { ConflictError } from './errors.js';

const row = z
  .number()
  .int()
  .min(0)
  .max(MAX_ROWS - 1);
const col = z
  .number()
  .int()
  .min(0)
  .max(MAX_COLS - 1);
const sheet = z.string().min(1).max(64);

/** A set op addresses a cell by {row, col} or, for convenience, by {cell: "B7"}. */
const setOp = z
  .object({
    type: z.literal('set'),
    sheet,
    raw: z.string().max(MAX_FORMULA_LENGTH + 1),
    row: row.optional(),
    col: col.optional(),
    cell: z.string().max(12).optional(),
  })
  .transform((o, ctx) => {
    let r = o.row;
    let c = o.col;
    if (o.cell !== undefined) {
      const a = parseA1(o.cell);
      if (!a) {
        ctx.addIssue({ code: 'custom', message: `invalid cell reference '${o.cell}'`, path: ['cell'] });
        return z.NEVER;
      }
      r = a.row;
      c = a.col;
    }
    if (r === undefined || c === undefined) {
      ctx.addIssue({ code: 'custom', message: 'either cell or row and col are required' });
      return z.NEVER;
    }
    return { type: 'set' as const, sheet: o.sheet, row: r, col: c, raw: o.raw };
  });

const fillOp = z.object({
  type: z.literal('fill'),
  sheet,
  from: z.object({ row, col }),
  to: z.object({ row, col, rows: z.number().int().min(1).max(10_000), cols: z.number().int().min(1).max(1_000) }),
});

const structuralType = z.enum(['insertRows', 'deleteRows', 'insertCols', 'deleteCols']);
const structuralOp = z.object({
  type: structuralType,
  sheet,
  at: z
    .number()
    .int()
    .min(0)
    .max(MAX_ROWS - 1),
  count: z.number().int().min(1).max(MAX_STRUCTURAL_COUNT).default(1),
});

const addSheetOp = z.object({ type: z.literal('addSheet'), name: sheet });

export const opSchema = z.union([setOp, fillOp, structuralOp, addSheetOp]);
export type Op = z.output<typeof opSchema>;
export type SetOp = Extract<Op, { type: 'set' }>;
export type FillOp = Extract<Op, { type: 'fill' }>;
export type StructuralOp = Extract<Op, { type: z.infer<typeof structuralType> }>;

export const MAX_OPS_PER_BATCH = 1000;

export const opBatchSchema = z.object({
  baseRevision: z.number().int().min(0),
  clientId: z.string().min(1).max(100).optional(),
  ops: z.array(opSchema).min(1).max(MAX_OPS_PER_BATCH),
});
export type OpBatch = z.output<typeof opBatchSchema>;

export function isStructural(op: Op): op is StructuralOp {
  return op.type === 'insertRows' || op.type === 'deleteRows' || op.type === 'insertCols' || op.type === 'deleteCols';
}

export function toStructuralChange(op: StructuralOp): StructuralChange {
  return {
    sheet: op.sheet,
    axis: op.type.endsWith('Rows') ? 'row' : 'col',
    kind: op.type.startsWith('insert') ? 'insert' : 'delete',
    at: op.at,
    count: op.count,
  };
}

function axisOf(op: StructuralOp): Axis {
  return op.type.endsWith('Rows') ? 'row' : 'col';
}

function opSheet(op: Op): string {
  return op.type === 'addSheet' ? op.name : op.sheet;
}

/**
 * Transform `x` so it can be applied after `y`, where both were authored against the same state.
 * `yWinsTies` decides who goes first when two inserts land on the same index.
 * Throws ConflictError when intention cannot be preserved (editing or deleting lines that the
 * other op deleted, or inserting inside a range the other op deletes).
 */
export function transform(x: Op, y: Op, yWinsTies: boolean): Op {
  if (!isStructural(y)) return x;
  if (x.type === 'addSheet') return x;
  if (opSheet(x) !== y.sheet) {
    // Formulas on other sheets may still point at y's sheet.
    return x.type === 'set' ? rewriteRaw(x, y) : x;
  }
  const ch = toStructuralChange(y);

  if (x.type === 'set') {
    const idx = shiftIndex(ch.axis === 'row' ? x.row : x.col, ch);
    if (idx === null)
      throw new ConflictError(`cell (${x.row}, ${x.col}) on '${x.sheet}' was deleted by a concurrent edit`);
    const moved: SetOp = ch.axis === 'row' ? { ...x, row: idx } : { ...x, col: idx };
    return rewriteRaw(moved, y);
  }

  if (x.type === 'fill') {
    const key = ch.axis;
    const src = shiftIndex(x.from[key], ch);
    const span = shiftSpan(x.to[key], x.to[key] + (key === 'row' ? x.to.rows : x.to.cols) - 1, ch);
    if (src === null || span === null)
      throw new ConflictError('fill source or target was deleted by a concurrent edit');
    const size = span[1] - span[0] + 1;
    return {
      ...x,
      from: { ...x.from, [key]: src },
      to: key === 'row' ? { ...x.to, row: span[0], rows: size } : { ...x.to, col: span[0], cols: size },
    };
  }

  // structural vs structural
  if (axisOf(x) !== ch.axis) return x;
  const xInsert = x.type.startsWith('insert');
  const a = x.at;
  const n = x.count;
  const b = ch.at;
  const m = ch.count;
  if (xInsert && ch.kind === 'insert') {
    return b < a || (b === a && yWinsTies) ? { ...x, at: a + m } : x;
  }
  if (xInsert && ch.kind === 'delete') {
    if (a <= b) return x;
    if (a >= b + m) return { ...x, at: a - m };
    return { ...x, at: b };
  }
  if (!xInsert && ch.kind === 'insert') {
    if (b <= a) return { ...x, at: a + m };
    if (b >= a + n) return x;
    throw new ConflictError(`concurrent insert at ${b} falls inside the ${ch.axis}s being deleted`);
  }
  // delete vs delete
  if (a + n <= b) return x;
  if (a >= b + m) return { ...x, at: a - m };
  throw new ConflictError(`concurrent deletes of overlapping ${ch.axis}s`);
}

/** Rewrite references inside a formula typed against the old layout. */
function rewriteRaw(x: SetOp, y: StructuralOp): SetOp {
  if (!x.raw.startsWith('=') || x.raw.length === 1) return x;
  try {
    const ast = rewriteForStructuralChange(parseFormula(x.raw.slice(1)), x.sheet, toStructuralChange(y));
    return { ...x, raw: `=${printFormula(ast)}` };
  } catch {
    return x; // syntax errors are reported by the engine when the op is applied
  }
}

/**
 * Rebase an incoming batch (authored at baseRevision) over the ops committed since then.
 * Classic sequence transform: each committed op is pushed through the incoming ops in order,
 * so later incoming ops (which assume earlier incoming ops already happened) stay consistent.
 * Committed ops win insert ties.
 */
export function rebase(incoming: Op[], committed: Op[]): Op[] {
  let ops = incoming;
  for (const original of committed) {
    let c: Op = original;
    const next: Op[] = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      next.push(transform(op, c, true));
      // Only needed (and only able to conflict) if more incoming ops follow.
      if (i < ops.length - 1) c = transform(c, op, false);
    }
    ops = next;
  }
  return ops;
}
