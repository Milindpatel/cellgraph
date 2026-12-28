import { cellKey, isValidSheetName, MAX_COLS, MAX_ROWS, toA1, formatSheetName, type CellAddress } from './address.js';
import { mapNode, walk, type Node } from './ast.js';
import { evaluate, finalizeFormulaValue, type EvalContext } from './evaluator.js';
import { parseFormula } from './parser.js';
import { printFormula } from './printer.js';
import { rewriteForStructuralChange, shiftIndex, translateFormula, type StructuralChange } from './structural.js';
import { Errors, parseLiteralInput, scalarEquals, type Scalar } from './values.js';

export const MAX_FORMULA_LENGTH = 8192;
export const MAX_STRUCTURAL_COUNT = 10_000;

export class EngineError extends Error {
  constructor(
    readonly code:
      | 'unknown_sheet'
      | 'duplicate_sheet'
      | 'invalid_sheet_name'
      | 'out_of_bounds'
      | 'formula_syntax'
      | 'invalid_argument',
    message: string,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}

export interface CellEdit {
  sheet: string;
  row: number;
  col: number;
  /** What the user typed. "" clears the cell; a leading "=" makes it a formula. */
  raw: string;
}

export interface CellSnapshot extends CellAddress {
  raw: string;
  value: Scalar;
}

export interface RecalcResult {
  /** Formula cells evaluated during this recalculation (a measure of incremental work). */
  evaluated: number;
  /** Cells whose raw input or value changed. Cleared cells are reported with raw "" and value null. */
  changed: CellSnapshot[];
  /** Formula cells detected to be part of a reference cycle. */
  cycles: number;
}

interface Box {
  sheet: string;
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

interface CellRecord extends CellAddress {
  raw: string;
  value: Scalar;
  ast: Node | null;
}

interface Deps {
  cells: string[];
  boxes: Box[];
}

export interface TraceResult {
  precedents: string[];
  dependents: string[];
}

/**
 * In-memory calculation engine for a multi-sheet workbook.
 *
 * Formulas are compiled once into ASTs. Static dependencies are indexed in both directions
 * (point references in a hash index, range references per sheet), so an edit recalculates
 * only the transitive dependents of the changed cells, in topological order. Cycles are
 * found with Tarjan's SCC algorithm and marked #CYCLE! without blocking unrelated cells.
 */
export class Workbook {
  private readonly sheetNames: string[] = [];
  private readonly cells = new Map<string, CellRecord>();
  private readonly deps = new Map<string, Deps>();
  private readonly pointDependents = new Map<string, Set<string>>();
  /** sheet -> dependent cell key -> boxes it reads on that sheet */
  private readonly rangeDependents = new Map<string, Map<string, Box[]>>();

  constructor(sheets: string[] = ['Sheet1']) {
    for (const s of sheets) this.addSheet(s);
  }

  // ---------- sheets ----------

  sheets(): string[] {
    return [...this.sheetNames];
  }

  hasSheet(name: string): boolean {
    return this.sheetNames.includes(name);
  }

  /** Adding a sheet repairs formulas that referenced it before it existed. */
  addSheet(name: string): RecalcResult {
    if (!isValidSheetName(name)) throw new EngineError('invalid_sheet_name', `invalid sheet name '${name}'`);
    if (this.sheetNames.some((s) => s.toLowerCase() === name.toLowerCase())) {
      throw new EngineError('duplicate_sheet', `sheet '${name}' already exists`);
    }
    this.sheetNames.push(name);
    const lower = name.toLowerCase();
    const affected = [...this.deps.entries()]
      .filter(
        ([, d]) =>
          d.boxes.some((b) => b.sheet.toLowerCase() === lower) ||
          d.cells.some((k) => parseKey(k).sheet.toLowerCase() === lower),
      )
      .map(([k]) => this.cells.get(k)!);
    // Recompiling canonicalises the sheet spelling and re-indexes the dependencies.
    return this.setCells(affected.map((c) => ({ sheet: c.sheet, row: c.row, col: c.col, raw: c.raw })));
  }

  // ---------- reads ----------

  getCell(sheet: string, row: number, col: number): CellSnapshot {
    const rec = this.cells.get(cellKey(sheet, row, col));
    return { sheet, row, col, raw: rec?.raw ?? '', value: rec ? rec.value : null };
  }

  getValue(sheet: string, row: number, col: number): Scalar {
    return this.cells.get(cellKey(sheet, row, col))?.value ?? null;
  }

  /** All non-empty cells, sheet by sheet, row-major. */
  snapshot(sheet?: string): CellSnapshot[] {
    const out: CellSnapshot[] = [];
    for (const rec of this.cells.values()) {
      if (sheet !== undefined && rec.sheet !== sheet) continue;
      out.push({ sheet: rec.sheet, row: rec.row, col: rec.col, raw: rec.raw, value: rec.value });
    }
    const order = new Map(this.sheetNames.map((s, i) => [s, i]));
    return out.sort((a, b) => order.get(a.sheet)! - order.get(b.sheet)! || a.row - b.row || a.col - b.col);
  }

  get size(): number {
    return this.cells.size;
  }

  get formulaCount(): number {
    return this.deps.size;
  }

  /** Direct precedents (as A1 text) and direct dependents of a cell. */
  trace(sheet: string, row: number, col: number): TraceResult {
    const key = cellKey(sheet, row, col);
    const d = this.deps.get(key);
    const precedents: string[] = [];
    if (d) {
      for (const k of d.cells) {
        const rec = parseKey(k);
        precedents.push(this.label(rec.sheet, sheet) + toA1(rec.row, rec.col));
      }
      for (const b of d.boxes) {
        precedents.push(`${this.label(b.sheet, sheet)}${toA1(b.r1, b.c1)}:${toA1(b.r2, b.c2)}`);
      }
    }
    const dependents = [...this.dependentsOf(key)].map((k) => {
      const rec = parseKey(k);
      return this.label(rec.sheet, sheet) + toA1(rec.row, rec.col);
    });
    return { precedents, dependents: dependents.sort() };
  }

  private label(target: string, from: string): string {
    return target === from ? '' : `${formatSheetName(target)}!`;
  }

  // ---------- writes ----------

  /** Apply a batch of edits atomically: everything is validated before anything is mutated. */
  setCells(edits: CellEdit[]): RecalcResult {
    const compiled = edits.map((e) => ({ edit: e, ast: this.compile(e) }));
    const seeds: string[] = [];
    const touched = new Set<string>();
    for (const { edit, ast } of compiled) {
      const key = cellKey(edit.sheet, edit.row, edit.col);
      this.unregister(key);
      if (edit.raw === '') {
        this.cells.delete(key);
      } else {
        const rec: CellRecord = {
          sheet: edit.sheet,
          row: edit.row,
          col: edit.col,
          raw: ast ? `=${printFormula(ast)}` : edit.raw,
          ast,
          value: ast ? null : parseLiteralInput(edit.raw),
        };
        this.cells.set(key, rec);
        if (ast) this.register(key, edit.sheet, ast);
      }
      seeds.push(key);
      touched.add(key);
    }
    return this.recalc(seeds, touched);
  }

  setCell(sheet: string, row: number, col: number, raw: string): RecalcResult {
    return this.setCells([{ sheet, row, col, raw }]);
  }

  /**
   * Copy one cell into a rectangle, translating relative references like a spreadsheet fill handle.
   */
  fill(
    sheet: string,
    from: { row: number; col: number },
    to: { row: number; col: number; rows: number; cols: number },
  ): RecalcResult {
    this.assertSheet(sheet);
    if (to.rows < 1 || to.cols < 1 || to.rows * to.cols > 100_000) {
      throw new EngineError('invalid_argument', 'fill target must contain between 1 and 100000 cells');
    }
    const src = this.cells.get(cellKey(sheet, from.row, from.col));
    const edits: CellEdit[] = [];
    for (let r = to.row; r < to.row + to.rows; r++) {
      for (let c = to.col; c < to.col + to.cols; c++) {
        let raw = src?.raw ?? '';
        if (src?.ast) raw = `=${printFormula(translateFormula(src.ast, r - from.row, c - from.col))}`;
        edits.push({ sheet, row: r, col: c, raw });
      }
    }
    return this.setCells(edits);
  }

  insertRows(sheet: string, at: number, count = 1): RecalcResult {
    return this.structural({ sheet, axis: 'row', kind: 'insert', at, count });
  }

  deleteRows(sheet: string, at: number, count = 1): RecalcResult {
    return this.structural({ sheet, axis: 'row', kind: 'delete', at, count });
  }

  insertCols(sheet: string, at: number, count = 1): RecalcResult {
    return this.structural({ sheet, axis: 'col', kind: 'insert', at, count });
  }

  deleteCols(sheet: string, at: number, count = 1): RecalcResult {
    return this.structural({ sheet, axis: 'col', kind: 'delete', at, count });
  }

  /**
   * Insert/delete rows or columns: move cells, rewrite every affected reference in every sheet
   * (deleted targets become #REF!), rebuild the dependency index and recalculate.
   */
  structural(ch: StructuralChange): RecalcResult {
    this.assertSheet(ch.sheet);
    const limit = ch.axis === 'row' ? MAX_ROWS : MAX_COLS;
    if (!Number.isInteger(ch.at) || ch.at < 0 || ch.at >= limit) {
      throw new EngineError('out_of_bounds', `${ch.axis} index ${ch.at} is out of bounds`);
    }
    if (!Number.isInteger(ch.count) || ch.count < 1 || ch.count > MAX_STRUCTURAL_COUNT) {
      throw new EngineError('invalid_argument', `count must be between 1 and ${MAX_STRUCTURAL_COUNT}`);
    }
    if (ch.kind === 'insert') {
      // Refuse inserts that would push content off the grid.
      for (const rec of this.cells.values()) {
        if (rec.sheet === ch.sheet && (ch.axis === 'row' ? rec.row : rec.col) + ch.count >= limit) {
          throw new EngineError('out_of_bounds', 'insert would push cells past the end of the sheet');
        }
      }
    }

    const before = new Map<string, string>();
    for (const [k, rec] of this.cells) before.set(k, rec.raw);

    const moved: CellRecord[] = [];
    for (const rec of this.cells.values()) {
      let { row, col } = rec;
      if (rec.sheet === ch.sheet) {
        const idx = shiftIndex(ch.axis === 'row' ? row : col, ch);
        if (idx === null) continue; // deleted
        if (ch.axis === 'row') row = idx;
        else col = idx;
      }
      let { ast, raw } = rec;
      if (ast) {
        ast = rewriteForStructuralChange(ast, rec.sheet, ch);
        raw = `=${printFormula(ast)}`;
      }
      moved.push({ ...rec, row, col, ast, raw });
    }

    this.cells.clear();
    this.deps.clear();
    this.pointDependents.clear();
    this.rangeDependents.clear();
    for (const rec of moved) {
      const key = cellKey(rec.sheet, rec.row, rec.col);
      this.cells.set(key, rec);
      if (rec.ast) this.register(key, rec.sheet, rec.ast);
    }

    const touched = new Set<string>();
    for (const [k, raw] of before) if (this.cells.get(k)?.raw !== raw) touched.add(k);
    for (const k of this.cells.keys()) if (!before.has(k)) touched.add(k);
    return this.recalc([...this.deps.keys()], touched, before);
  }

  /** Recalculate every formula from scratch (used after bulk load). */
  recalcAll(): RecalcResult {
    return this.recalc([...this.deps.keys()], new Set());
  }

  // ---------- internals ----------

  private assertSheet(sheet: string): void {
    if (!this.hasSheet(sheet)) throw new EngineError('unknown_sheet', `unknown sheet '${sheet}'`);
  }

  private compile(e: CellEdit): Node | null {
    this.assertSheet(e.sheet);
    if (
      !Number.isInteger(e.row) ||
      !Number.isInteger(e.col) ||
      e.row < 0 ||
      e.col < 0 ||
      e.row >= MAX_ROWS ||
      e.col >= MAX_COLS
    ) {
      throw new EngineError('out_of_bounds', `cell (${e.row}, ${e.col}) is outside the grid`);
    }
    if (!e.raw.startsWith('=') || e.raw.length === 1) return null;
    if (e.raw.length > MAX_FORMULA_LENGTH) {
      throw new EngineError('invalid_argument', `formula exceeds ${MAX_FORMULA_LENGTH} characters`);
    }
    let ast: Node;
    try {
      ast = parseFormula(e.raw.slice(1));
    } catch (err) {
      throw new EngineError('formula_syntax', `${toA1(e.row, e.col)}: ${(err as Error).message}`);
    }
    // Sheet names resolve case-insensitively; store the canonical spelling.
    return mapNode(ast, (n) => {
      if ((n.type === 'ref' || n.type === 'range') && n.sheet !== null) {
        const canonical = this.sheetNames.find((s) => s.toLowerCase() === n.sheet!.toLowerCase());
        return canonical && canonical !== n.sheet ? { ...n, sheet: canonical } : n;
      }
      return n;
    });
  }

  private register(key: string, sheet: string, ast: Node): void {
    const d: Deps = { cells: [], boxes: [] };
    const seen = new Set<string>();
    walk(ast, (n) => {
      if (n.type === 'ref') {
        const k = cellKey(n.sheet ?? sheet, n.ref.row, n.ref.col);
        if (!seen.has(k)) {
          seen.add(k);
          d.cells.push(k);
        }
      } else if (n.type === 'range') {
        d.boxes.push({ sheet: n.sheet ?? sheet, r1: n.start.row, c1: n.start.col, r2: n.end.row, c2: n.end.col });
      }
    });
    this.deps.set(key, d);
    for (const k of d.cells) {
      let s = this.pointDependents.get(k);
      if (!s) this.pointDependents.set(k, (s = new Set()));
      s.add(key);
    }
    for (const b of d.boxes) {
      let m = this.rangeDependents.get(b.sheet);
      if (!m) this.rangeDependents.set(b.sheet, (m = new Map()));
      const list = m.get(key);
      if (list) list.push(b);
      else m.set(key, [b]);
    }
  }

  private unregister(key: string): void {
    const d = this.deps.get(key);
    if (!d) return;
    for (const k of d.cells) {
      const s = this.pointDependents.get(k);
      s?.delete(key);
      if (s && s.size === 0) this.pointDependents.delete(k);
    }
    for (const b of d.boxes) this.rangeDependents.get(b.sheet)?.delete(key);
    this.deps.delete(key);
  }

  private dependentsOf(key: string): Set<string> {
    const out = new Set(this.pointDependents.get(key));
    const { sheet, row, col } = parseKey(key);
    const m = this.rangeDependents.get(sheet);
    if (m) {
      for (const [dep, boxes] of m) {
        if (boxes.some((b) => row >= b.r1 && row <= b.r2 && col >= b.c1 && col <= b.c2)) out.add(dep);
      }
    }
    return out;
  }

  private readonly ctxFor = (sheet: string): EvalContext => ({
    sheet,
    hasSheet: (s) => this.hasSheet(s),
    value: (s, r, c) => this.cells.get(cellKey(s, r, c))?.value ?? null,
  });

  /**
   * Incremental recalculation.
   * 1. Discover the dirty set: seeds plus every transitive dependent (BFS), recording edges.
   * 2. Kahn's algorithm evaluates dirty formulas whose dirty precedents are done.
   * 3. Anything left is in, or downstream of, a cycle: Tarjan SCC marks true cycle members
   *    #CYCLE!, then Kahn resumes for the downstream cells.
   */
  private recalc(seeds: string[], touched: Set<string>, rawBefore?: Map<string, string>): RecalcResult {
    const oldValues = new Map<string, Scalar>();
    const dirty = new Set<string>();
    const edges = new Map<string, Set<string>>();
    const indeg = new Map<string, number>();
    const queue: string[] = [];

    const enqueue = (k: string) => {
      if (dirty.has(k)) return;
      dirty.add(k);
      queue.push(k);
    };
    for (const s of seeds) enqueue(s);
    for (let i = 0; i < queue.length; i++) {
      const x = queue[i]!;
      const isFormula = this.deps.has(x);
      for (const d of this.dependentsOf(x)) {
        if (isFormula) {
          let e = edges.get(x);
          if (!e) edges.set(x, (e = new Set()));
          if (!e.has(d)) {
            e.add(d);
            indeg.set(d, (indeg.get(d) ?? 0) + 1);
          }
        }
        enqueue(d);
      }
    }

    const formulas = [...dirty].filter((k) => this.deps.has(k));
    for (const k of formulas) oldValues.set(k, this.cells.get(k)!.value);

    let evaluated = 0;
    const done = new Set<string>();
    const ready = formulas.filter((k) => (indeg.get(k) ?? 0) === 0);
    const drain = () => {
      while (ready.length > 0) {
        const k = ready.pop()!;
        if (done.has(k)) continue;
        done.add(k);
        const rec = this.cells.get(k)!;
        rec.value = finalizeFormulaValue(evaluate(rec.ast!, this.ctxFor(rec.sheet)));
        evaluated++;
        for (const d of edges.get(k) ?? []) {
          const n = indeg.get(d)! - 1;
          indeg.set(d, n);
          if (n === 0) ready.push(d);
        }
      }
    };
    drain();

    let cycles = 0;
    const leftover = formulas.filter((k) => !done.has(k));
    if (leftover.length > 0) {
      const inCycle = findCycleMembers(leftover, edges);
      for (const k of inCycle) {
        this.cells.get(k)!.value = Errors.cycle;
        done.add(k);
        cycles++;
      }
      for (const k of inCycle) {
        for (const d of edges.get(k) ?? []) {
          if (inCycle.has(d)) continue;
          const n = indeg.get(d)! - 1;
          indeg.set(d, n);
          if (n === 0) ready.push(d);
        }
      }
      drain();
    }

    const changed: CellSnapshot[] = [];
    const report = new Set<string>(touched);
    for (const [k, old] of oldValues) {
      if (!scalarEquals(old, this.cells.get(k)!.value)) report.add(k);
    }
    for (const k of report) {
      const rec = this.cells.get(k);
      if (rec) changed.push({ sheet: rec.sheet, row: rec.row, col: rec.col, raw: rec.raw, value: rec.value });
      else if (!rawBefore || rawBefore.has(k)) {
        const a = parseKey(k);
        changed.push({ ...a, raw: '', value: null });
      }
    }
    return { evaluated, changed, cycles };
  }
}

function parseKey(k: string): CellAddress {
  const bang = k.lastIndexOf('!');
  const [r, c] = k.slice(bang + 1).split(':');
  return { sheet: k.slice(0, bang), row: Number(r), col: Number(c) };
}

/** Iterative Tarjan SCC restricted to `nodes`; returns members of non-trivial SCCs or self-loops. */
function findCycleMembers(nodes: string[], edges: Map<string, Set<string>>): Set<string> {
  const inSet = new Set(nodes);
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const result = new Set<string>();
  let counter = 0;

  for (const root of nodes) {
    if (index.has(root)) continue;
    const work: { node: string; it: Iterator<string> }[] = [];
    const open = (n: string) => {
      index.set(n, counter);
      low.set(n, counter);
      counter++;
      stack.push(n);
      onStack.add(n);
      work.push({ node: n, it: (edges.get(n) ?? new Set<string>()).values() });
    };
    open(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const step = frame.it.next();
      if (!step.done) {
        const w = step.value;
        if (!inSet.has(w)) continue;
        if (!index.has(w)) open(w);
        else if (onStack.has(w)) low.set(frame.node, Math.min(low.get(frame.node)!, index.get(w)!));
        continue;
      }
      work.pop();
      const v = frame.node;
      if (work.length > 0) {
        const parent = work[work.length - 1]!.node;
        low.set(parent, Math.min(low.get(parent)!, low.get(v)!));
      }
      if (low.get(v) === index.get(v)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== v);
        if (comp.length > 1 || edges.get(v)?.has(v)) for (const c of comp) result.add(c);
      }
    }
  }
  return result;
}
