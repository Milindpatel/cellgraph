import { mapNode, type Node, type RefPart } from './ast.js';

export type Axis = 'row' | 'col';

export interface StructuralChange {
  sheet: string;
  axis: Axis;
  kind: 'insert' | 'delete';
  /** First index affected (0-based). */
  at: number;
  count: number;
}

/**
 * Where an index lands after the change. Returns null when the index itself was deleted.
 * Insert semantics: new lines occupy [at, at+count); the old line `at` moves to `at+count`.
 */
export function shiftIndex(i: number, ch: Pick<StructuralChange, 'kind' | 'at' | 'count'>): number | null {
  if (ch.kind === 'insert') return i >= ch.at ? i + ch.count : i;
  if (i < ch.at) return i;
  if (i >= ch.at + ch.count) return i - ch.count;
  return null;
}

/** Shift a [start, end] span. Inserts strictly inside expand it; deletes shrink it; null if fully deleted. */
export function shiftSpan(
  start: number,
  end: number,
  ch: Pick<StructuralChange, 'kind' | 'at' | 'count'>,
): [number, number] | null {
  if (ch.kind === 'insert') {
    return [start >= ch.at ? start + ch.count : start, end >= ch.at ? end + ch.count : end];
  }
  const a = ch.at;
  const b = ch.at + ch.count; // exclusive
  const ns = start < a ? start : start >= b ? start - ch.count : a;
  const ne = end < a ? end : end >= b ? end - ch.count : a - 1;
  return ne < ns ? null : [ns, ne];
}

function shiftRef(ref: RefPart, ch: StructuralChange): RefPart | null {
  const idx = ch.axis === 'row' ? ref.row : ref.col;
  const moved = shiftIndex(idx, ch);
  if (moved === null) return null;
  return ch.axis === 'row' ? { ...ref, row: moved } : { ...ref, col: moved };
}

/**
 * Rewrite every reference in `ast` (owned by `formulaSheet`) that points at the changed sheet.
 * Absolute ($) references move too: `$` only affects copy/fill, not structural edits.
 * References into deleted lines become #REF!.
 */
export function rewriteForStructuralChange(ast: Node, formulaSheet: string, ch: StructuralChange): Node {
  return mapNode(ast, (n) => {
    if (n.type === 'ref') {
      if ((n.sheet ?? formulaSheet) !== ch.sheet) return n;
      const ref = shiftRef(n.ref, ch);
      return ref ? { ...n, ref } : { type: 'err', code: '#REF!' };
    }
    if (n.type === 'range') {
      if ((n.sheet ?? formulaSheet) !== ch.sheet) return n;
      const key = ch.axis;
      const span = shiftSpan(n.start[key], n.end[key], ch);
      if (!span) return { type: 'err', code: '#REF!' };
      return { ...n, start: { ...n.start, [key]: span[0] }, end: { ...n.end, [key]: span[1] } };
    }
    return n;
  });
}

/** Translate a formula when copying it by (dRow, dCol): relative parts move, absolute parts stay. */
export function translateFormula(ast: Node, dRow: number, dCol: number): Node {
  const move = (r: RefPart): RefPart | null => {
    const row = r.rowAbs ? r.row : r.row + dRow;
    const col = r.colAbs ? r.col : r.col + dCol;
    return row < 0 || col < 0 ? null : { ...r, row, col };
  };
  return mapNode(ast, (n) => {
    if (n.type === 'ref') {
      const ref = move(n.ref);
      return ref ? { ...n, ref } : { type: 'err', code: '#REF!' };
    }
    if (n.type === 'range') {
      const start = move(n.start);
      const end = move(n.end);
      return start && end ? { ...n, start, end } : { type: 'err', code: '#REF!' };
    }
    return n;
  });
}
