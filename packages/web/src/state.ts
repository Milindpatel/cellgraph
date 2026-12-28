export type Value = number | string | boolean | null | { error: string };

export interface CellView {
  sheet: string;
  row: number;
  col: number;
  a1: string;
  raw: string;
  value: Value;
}

export interface Snapshot {
  id: string;
  name: string;
  revision: number;
  sheets: string[];
  cells: CellView[];
}

export interface Batch {
  revision: number;
  clientId: string | null;
  ops: { type: string; name?: string }[];
  changes: CellView[];
  structural: boolean;
  evaluated: number;
  cycles: number;
  rebasedOver: number;
}

export interface DocState {
  id: string;
  name: string;
  revision: number;
  sheets: string[];
  cells: Map<string, CellView>;
}

export const keyOf = (sheet: string, row: number, col: number) => `${sheet}!${row}:${col}`;

export function fromSnapshot(s: Snapshot): DocState {
  return {
    id: s.id,
    name: s.name,
    revision: s.revision,
    sheets: s.sheets,
    cells: new Map(s.cells.map((c) => [keyOf(c.sheet, c.row, c.col), c])),
  };
}

/**
 * Fold a committed batch into local state. Batches must arrive in revision order; anything that
 * cannot be applied incrementally (a gap, or a structural edit that moves cells) asks for a reload.
 */
export function applyBatch(state: DocState, batch: Batch): { state: DocState; reload: boolean } {
  if (batch.revision <= state.revision) return { state, reload: false }; // already applied (own echo)
  if (batch.revision !== state.revision + 1 || batch.structural) return { state, reload: true };
  const cells = new Map(state.cells);
  for (const c of batch.changes) {
    const k = keyOf(c.sheet, c.row, c.col);
    if (c.raw === '') cells.delete(k);
    else cells.set(k, c);
  }
  const added = batch.ops.filter((o) => o.type === 'addSheet' && o.name).map((o) => o.name!);
  return {
    state: {
      ...state,
      revision: batch.revision,
      cells,
      sheets: added.length ? [...state.sheets, ...added] : state.sheets,
    },
    reload: false,
  };
}

export function isErrorValue(v: Value): v is { error: string } {
  return typeof v === 'object' && v !== null;
}

export function displayValue(v: Value): string {
  if (v === null) return '';
  if (isErrorValue(v)) return v.error;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return v.toLocaleString('en-US', { useGrouping: false });
    return String(Number(v.toPrecision(10)));
  }
  return v;
}
