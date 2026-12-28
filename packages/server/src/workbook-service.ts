import {
  EngineError,
  isValidSheetName,
  toA1,
  Workbook,
  type CellSnapshot,
  type RecalcResult,
  type Scalar,
} from '@cellgraph/engine';
import { withTx, type Client, type Pool } from './db.js';
import { ApiError, fromEngineError, notFound } from './errors.js';
import { isStructural, rebase, toStructuralChange, type Op, type OpBatch } from './ops.js';

/** How far behind a client may be before we ask it to reload instead of rebasing. */
export const MAX_REBASE_DISTANCE = 1000;
/** How far behind a cached engine may be before we reload it from the cells table. */
const MAX_REPLAY_DISTANCE = 500;

export interface CellView extends CellSnapshot {
  a1: string;
}

export interface WorkbookSnapshot {
  id: string;
  name: string;
  revision: number;
  sheets: string[];
  cells: CellView[];
}

export interface CommittedBatch {
  workbookId: string;
  revision: number;
  clientId: string | null;
  /** The ops as actually applied (after rebasing). */
  ops: Op[];
  /** Final raw + value of every cell whose input or value changed. */
  changes: CellView[];
  structural: boolean;
  evaluated: number;
  cycles: number;
  /** Number of concurrent batches the incoming ops were rebased over. */
  rebasedOver: number;
}

interface CacheEntry {
  wb: Workbook;
  revision: number;
}

export type BatchListener = (batch: CommittedBatch | { workbookId: string; reload: true; revision: number }) => void;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function view(c: CellSnapshot): CellView {
  return { ...c, a1: toA1(c.row, c.col) };
}

/**
 * Owns the in-memory calculation engines and the write path.
 *
 * Correctness across multiple server instances rests on PostgreSQL, not on the cache:
 * writes take a row lock on the workbook, catch the local engine up from the op log,
 * apply the (rebased) batch, persist raw cell changes and the op, and bump the revision
 * in one transaction. Any instance can serve any workbook.
 */
export class WorkbookService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<BatchListener>();

  constructor(
    private readonly pool: Pool,
    private readonly opts: { cacheMax: number } = { cacheMax: 100 },
  ) {}

  onBatch(fn: BatchListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(b: Parameters<BatchListener>[0]): void {
    for (const l of this.listeners) l(b);
  }

  /** Serialise access to one workbook's cached engine within this process. */
  private async lock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    }
  }

  private assertId(id: string): void {
    if (!UUID_RE.test(id)) throw notFound('workbook');
  }

  // ---------- queries ----------

  async list(): Promise<{ id: string; name: string; revision: number; updatedAt: string }[]> {
    const { rows } = await this.pool.query<{ id: string; name: string; revision: number; updated_at: Date }>(
      'SELECT id, name, revision, updated_at FROM workbooks ORDER BY updated_at DESC LIMIT 100',
    );
    return rows.map((r) => ({ id: r.id, name: r.name, revision: r.revision, updatedAt: r.updated_at.toISOString() }));
  }

  async create(name: string, sheets: string[]): Promise<WorkbookSnapshot> {
    const seen = new Set<string>();
    for (const s of sheets) {
      if (!isValidSheetName(s)) throw new ApiError(422, 'invalid_sheet_name', `invalid sheet name '${s}'`);
      if (seen.has(s.toLowerCase())) throw new ApiError(422, 'duplicate_sheet', `duplicate sheet '${s}'`);
      seen.add(s.toLowerCase());
    }
    const id = await withTx(this.pool, async (c) => {
      const { rows } = await c.query<{ id: string }>('INSERT INTO workbooks (name) VALUES ($1) RETURNING id', [name]);
      const wbId = rows[0]!.id;
      await c.query(
        'INSERT INTO sheets (workbook_id, name, position) SELECT $1, n, p - 1 FROM unnest($2::text[]) WITH ORDINALITY AS t(n, p)',
        [wbId, sheets],
      );
      return wbId;
    });
    return this.snapshot(id);
  }

  async snapshot(id: string): Promise<WorkbookSnapshot> {
    this.assertId(id);
    return this.lock(id, () =>
      withTx(
        this.pool,
        async (c) => {
          const meta = await this.meta(c, id, false);
          const entry = await this.ensure(c, id, meta.revision);
          return {
            id,
            name: meta.name,
            revision: entry.revision,
            sheets: entry.wb.sheets(),
            cells: entry.wb.snapshot().map(view),
          };
        },
        'REPEATABLE READ, READ ONLY',
      ),
    );
  }

  async opsSince(
    id: string,
    after: number,
    limit: number,
  ): Promise<{ revision: number; clientId: string | null; ops: Op[]; createdAt: string }[]> {
    this.assertId(id);
    await this.meta(this.pool, id, false);
    const { rows } = await this.pool.query<{ revision: number; client_id: string | null; ops: Op[]; created_at: Date }>(
      'SELECT revision, client_id, ops, created_at FROM ops WHERE workbook_id = $1 AND revision > $2 ORDER BY revision LIMIT $3',
      [id, after, limit],
    );
    return rows.map((r) => ({
      revision: r.revision,
      clientId: r.client_id,
      ops: r.ops,
      createdAt: r.created_at.toISOString(),
    }));
  }

  async trace(id: string, sheet: string, row: number, col: number) {
    return this.withEngine(id, (wb) => {
      if (!wb.hasSheet(sheet)) throw notFound('sheet');
      return { cell: view(wb.getCell(sheet, row, col)), ...wb.trace(sheet, row, col) };
    });
  }

  async exportCsv(id: string, sheet: string): Promise<string> {
    return this.withEngine(id, (wb) => {
      if (!wb.hasSheet(sheet)) throw notFound('sheet');
      const cells = wb.snapshot(sheet);
      let maxRow = -1;
      let maxCol = -1;
      for (const c of cells) {
        maxRow = Math.max(maxRow, c.row);
        maxCol = Math.max(maxCol, c.col);
      }
      const lines: string[] = [];
      for (let r = 0; r <= maxRow; r++) {
        const fields: string[] = [];
        for (let c = 0; c <= maxCol; c++) fields.push(csvField(wb.getValue(sheet, r, c)));
        lines.push(fields.join(','));
      }
      return lines.length ? `${lines.join('\r\n')}\r\n` : '';
    });
  }

  private async withEngine<T>(id: string, fn: (wb: Workbook) => T): Promise<T> {
    this.assertId(id);
    return this.lock(id, () =>
      withTx(
        this.pool,
        async (c) => {
          const meta = await this.meta(c, id, false);
          const entry = await this.ensure(c, id, meta.revision);
          return fn(entry.wb);
        },
        'REPEATABLE READ, READ ONLY',
      ),
    );
  }

  // ---------- writes ----------

  async applyOps(id: string, batch: OpBatch): Promise<CommittedBatch> {
    this.assertId(id);
    const committed = await this.lock(id, async () => {
      let mutated = false;
      try {
        return await withTx(this.pool, async (c) => {
          const head = (await this.meta(c, id, true)).revision;
          if (batch.baseRevision > head) {
            throw new ApiError(400, 'bad_base_revision', `baseRevision ${batch.baseRevision} is ahead of head ${head}`);
          }
          const distance = head - batch.baseRevision;
          if (distance > MAX_REBASE_DISTANCE) {
            throw new ApiError(409, 'stale_client', `client is ${distance} revisions behind; reload the workbook`);
          }
          let ops = batch.ops;
          if (distance > 0) {
            const { rows } = await c.query<{ ops: Op[] }>(
              'SELECT ops FROM ops WHERE workbook_id = $1 AND revision > $2 ORDER BY revision',
              [id, batch.baseRevision],
            );
            ops = rebase(
              ops,
              rows.flatMap((r) => r.ops),
            );
          }

          const entry = await this.ensure(c, id, head);
          mutated = true;
          const applied = applyBatch(entry.wb, ops);

          await this.persist(c, id, entry.wb, applied.changedKeys, applied.addedSheets);
          const revision = head + 1;
          await c.query('INSERT INTO ops (workbook_id, revision, client_id, ops) VALUES ($1, $2, $3, $4)', [
            id,
            revision,
            batch.clientId ?? null,
            JSON.stringify(ops),
          ]);
          await c.query('UPDATE workbooks SET revision = $2, updated_at = now() WHERE id = $1', [id, revision]);
          await c.query('SELECT pg_notify($1, $2)', [NOTIFY_CHANNEL, JSON.stringify({ workbookId: id, revision })]);
          entry.revision = revision; // only observed after commit: the lock is still held
          return {
            workbookId: id,
            revision,
            clientId: batch.clientId ?? null,
            ops,
            changes: applied.changes.map(view),
            structural: applied.structural,
            evaluated: applied.evaluated,
            cycles: applied.cycles,
            rebasedOver: distance,
          } satisfies CommittedBatch;
        });
      } catch (e) {
        // The engine may hold uncommitted state; drop it and reload from the database next time.
        if (mutated) this.cache.delete(id);
        if (e instanceof EngineError) throw fromEngineError(e);
        throw e;
      }
    });
    this.emit(committed);
    return committed;
  }

  /**
   * Called when another instance committed a batch (LISTEN/NOTIFY). Catches the local engine up
   * by replaying the op log and re-emits each batch so local WebSocket clients get live updates.
   * A no-op when this instance produced the batch itself.
   */
  async catchUp(id: string): Promise<void> {
    if (!this.cache.has(id)) return; // nothing cached: the next read loads fresh
    await this.lock(id, async () => {
      const entry = this.cache.get(id);
      if (!entry) return;
      const { rows } = await this.pool.query<{ revision: number }>('SELECT revision FROM workbooks WHERE id = $1', [
        id,
      ]);
      const head = rows[0]?.revision;
      if (head === undefined) {
        this.cache.delete(id);
        return;
      }
      if (head <= entry.revision) return;
      const replayed = await this.replay(this.pool, id, entry, head);
      if (replayed === null) {
        this.emit({ workbookId: id, reload: true, revision: head });
        return;
      }
      for (const b of replayed) this.emit(b);
    });
  }

  // ---------- internals ----------

  private async meta(c: Client | Pool, id: string, forUpdate: boolean): Promise<{ name: string; revision: number }> {
    const { rows } = await c.query<{ name: string; revision: number }>(
      `SELECT name, revision FROM workbooks WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [id],
    );
    if (!rows[0]) throw notFound('workbook');
    return rows[0];
  }

  /** Return a cached engine at exactly `head`, replaying the op log or loading from scratch. */
  private async ensure(c: Client, id: string, head: number): Promise<CacheEntry> {
    let entry = this.cache.get(id);
    if (entry) {
      this.cache.delete(id); // re-insert below to refresh LRU position
      if (entry.revision !== head) {
        const replayed = entry.revision < head ? await this.replay(c, id, entry, head) : null;
        if (replayed === null) entry = undefined;
      }
    }
    if (!entry) entry = await this.load(c, id, head);
    this.cache.set(id, entry);
    while (this.cache.size > this.opts.cacheMax) this.cache.delete(this.cache.keys().next().value!);
    return entry;
  }

  private async load(c: Client, id: string, head: number): Promise<CacheEntry> {
    const sheets = await c.query<{ name: string }>('SELECT name FROM sheets WHERE workbook_id = $1 ORDER BY position', [
      id,
    ]);
    const cells = await c.query<{ sheet: string; row: number; col: number; raw: string }>(
      'SELECT sheet, row, col, raw FROM cells WHERE workbook_id = $1',
      [id],
    );
    const wb = new Workbook(sheets.rows.map((r) => r.name));
    wb.setCells(cells.rows);
    return { wb, revision: head };
  }

  /** Replay logged batches into a cached engine. Returns null if it is too far behind or replay fails. */
  private async replay(
    c: Client | Pool,
    id: string,
    entry: CacheEntry,
    head: number,
  ): Promise<CommittedBatch[] | null> {
    if (head - entry.revision > MAX_REPLAY_DISTANCE) return null;
    const { rows } = await c.query<{ revision: number; client_id: string | null; ops: Op[] }>(
      'SELECT revision, client_id, ops FROM ops WHERE workbook_id = $1 AND revision > $2 AND revision <= $3 ORDER BY revision',
      [id, entry.revision, head],
    );
    if (rows.length !== head - entry.revision) return null;
    const out: CommittedBatch[] = [];
    try {
      for (const r of rows) {
        const applied = applyBatch(entry.wb, r.ops);
        entry.revision = r.revision;
        out.push({
          workbookId: id,
          revision: r.revision,
          clientId: r.client_id,
          ops: r.ops,
          changes: applied.changes.map(view),
          structural: applied.structural,
          evaluated: applied.evaluated,
          cycles: applied.cycles,
          rebasedOver: 0,
        });
      }
    } catch {
      this.cache.delete(id);
      return null;
    }
    return out;
  }

  private async persist(
    c: Client,
    id: string,
    wb: Workbook,
    keys: Map<string, CellSnapshot>,
    addedSheets: string[],
  ): Promise<void> {
    if (addedSheets.length) {
      await c.query(
        `INSERT INTO sheets (workbook_id, name, position)
         SELECT $1, n, (SELECT coalesce(max(position), -1) FROM sheets WHERE workbook_id = $1) + p
         FROM unnest($2::text[]) WITH ORDINALITY AS t(n, p)`,
        [id, addedSheets],
      );
    }
    const upserts: CellSnapshot[] = [];
    const deletes: CellSnapshot[] = [];
    for (const k of keys.values()) {
      const cur = wb.getCell(k.sheet, k.row, k.col);
      (cur.raw === '' ? deletes : upserts).push(cur);
    }
    if (deletes.length) {
      await c.query(
        `DELETE FROM cells c USING unnest($2::text[], $3::int[], $4::int[]) AS d(sheet, row, col)
         WHERE c.workbook_id = $1 AND c.sheet = d.sheet AND c.row = d.row AND c.col = d.col`,
        [id, deletes.map((d) => d.sheet), deletes.map((d) => d.row), deletes.map((d) => d.col)],
      );
    }
    if (upserts.length) {
      await c.query(
        `INSERT INTO cells (workbook_id, sheet, row, col, raw)
         SELECT $1, * FROM unnest($2::text[], $3::int[], $4::int[], $5::text[])
         ON CONFLICT (workbook_id, sheet, row, col) DO UPDATE SET raw = EXCLUDED.raw`,
        [
          id,
          upserts.map((u) => u.sheet),
          upserts.map((u) => u.row),
          upserts.map((u) => u.col),
          upserts.map((u) => u.raw),
        ],
      );
    }
  }
}

export const NOTIFY_CHANNEL = 'cellgraph_ops';

interface AppliedBatch {
  changes: CellSnapshot[];
  /** Cells whose raw input may have changed, keyed by sheet/row/col (used for persistence). */
  changedKeys: Map<string, CellSnapshot>;
  addedSheets: string[];
  structural: boolean;
  evaluated: number;
  cycles: number;
}

/** Apply a batch to an engine. Consecutive set ops are grouped into one recalculation. */
export function applyBatch(wb: Workbook, ops: Op[]): AppliedBatch {
  const changedKeys = new Map<string, CellSnapshot>();
  const addedSheets: string[] = [];
  let evaluated = 0;
  let cycles = 0;
  let structural = false;
  const record = (r: RecalcResult) => {
    evaluated += r.evaluated;
    cycles = r.cycles;
    for (const ch of r.changed) changedKeys.set(`${ch.sheet}!${ch.row}:${ch.col}`, ch);
  };

  for (let i = 0; i < ops.length;) {
    const op = ops[i]!;
    if (op.type === 'set') {
      const edits = [];
      while (i < ops.length && ops[i]!.type === 'set') {
        const s = ops[i++] as Extract<Op, { type: 'set' }>;
        edits.push({ sheet: s.sheet, row: s.row, col: s.col, raw: s.raw });
      }
      record(wb.setCells(edits));
      continue;
    }
    i++;
    if (op.type === 'fill') record(wb.fill(op.sheet, op.from, op.to));
    else if (op.type === 'addSheet') {
      record(wb.addSheet(op.name));
      addedSheets.push(op.name);
    } else if (isStructural(op)) {
      structural = true;
      record(wb.structural(toStructuralChange(op)));
    }
  }

  // Report final state for every touched cell (later ops in the batch may have overwritten earlier ones).
  const changes = [...changedKeys.values()].map((k) => wb.getCell(k.sheet, k.row, k.col));
  return { changes, changedKeys, addedSheets, structural, evaluated, cycles };
}

function csvField(v: Scalar): string {
  if (v === null) return '';
  const s = typeof v === 'object' ? v.code : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
