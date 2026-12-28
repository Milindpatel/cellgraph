import { colToLetters, parseA1, toA1 } from '@cellgraph/engine';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api, ApiFailure, liveUrl, type Op } from './api';
import { applyBatch, displayValue, fromSnapshot, isErrorValue, keyOf, type Batch, type DocState } from './state';

const CLIENT_ID = `web-${Math.random().toString(36).slice(2, 10)}`;
const MIN_ROWS = 40;
const MIN_COLS = 14;

interface Activity {
  at: string;
  text: string;
  tone: 'info' | 'warn' | 'remote';
}

export function WorkbookView({ id }: { id: string }) {
  const [doc, setDoc] = useState<DocState | null>(null);
  const docRef = useRef<DocState | null>(null);
  const [sheet, setSheet] = useState('Sheet1');
  const [sel, setSel] = useState({ row: 0, col: 0 });
  const [editing, setEditingState] = useState<string | null>(null);
  // Mirrors `editing` synchronously so Enter followed by the input's blur can't commit twice.
  const editRef = useRef<string | null>(null);
  const setEditing = (v: string | null) => {
    editRef.current = v;
    setEditingState(v);
  };
  const [live, setLive] = useState<'connecting' | 'live' | 'offline'>('connecting');
  const [activity, setActivity] = useState<Activity[]>([]);
  const [trace, setTrace] = useState<{ precedents: string[]; dependents: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const log = useCallback((text: string, tone: Activity['tone'] = 'info') => {
    setActivity((a) => [{ at: new Date().toLocaleTimeString(), text, tone }, ...a].slice(0, 40));
  }, []);

  const commitDoc = (next: DocState) => {
    docRef.current = next;
    setDoc(next);
  };

  const reload = useCallback(async () => {
    const snap = await api.snapshot(id);
    commitDoc(fromSnapshot(snap));
    setSheet((s) => (snap.sheets.includes(s) ? s : snap.sheets[0]!));
  }, [id]);

  const fold = useCallback(
    (batch: Batch) => {
      const cur = docRef.current;
      if (!cur) return;
      const { state, reload: needsReload } = applyBatch(cur, batch);
      if (needsReload) void reload();
      else commitDoc(state);
    },
    [reload],
  );

  useEffect(() => {
    void reload().catch((e: Error) => setError(e.message));
  }, [reload]);

  // Live updates. Reconnect with backoff; any gap is healed by a snapshot reload.
  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout>;
    const connect = () => {
      setLive('connecting');
      ws = new WebSocket(liveUrl(id));
      ws.onopen = () => {
        attempt = 0;
        setLive('live');
      };
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type: string } & Partial<Batch>;
        if (msg.type === 'hello' && docRef.current && msg.revision !== docRef.current.revision) void reload();
        if (msg.type === 'reload') void reload();
        if (msg.type === 'batch') {
          const b = msg as Batch;
          if (b.clientId !== CLIENT_ID) {
            log(
              `r${b.revision}: ${b.ops.length} op(s) from ${b.clientId ?? 'api'} · ${b.evaluated} recalculated`,
              'remote',
            );
          }
          fold(b);
        }
      };
      ws.onclose = () => {
        setLive('offline');
        if (!closed) timer = setTimeout(connect, Math.min(10_000, 500 * 2 ** attempt++));
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    };
  }, [id, fold, reload, log]);

  const send = useCallback(
    async (ops: Op[]) => {
      const cur = docRef.current;
      if (!cur) return;
      try {
        const b = await api.ops(id, cur.revision, CLIENT_ID, ops);
        fold(b);
        const extra = b.rebasedOver ? ` · rebased over ${b.rebasedOver}` : '';
        log(`r${b.revision}: ${ops.map((o) => o.type).join(', ')} · ${b.evaluated} recalculated${extra}`);
        if (b.cycles) log(`${b.cycles} cell(s) in a reference cycle`, 'warn');
        setError(null);
      } catch (e) {
        const msg = e instanceof ApiFailure ? `${e.code}: ${e.message}` : String(e);
        setError(msg);
        log(msg, 'warn');
        if (e instanceof ApiFailure && e.status === 409) void reload();
      }
    },
    [id, fold, log, reload],
  );

  const cellAt = (row: number, col: number) => doc?.cells.get(keyOf(sheet, row, col));
  const selected = cellAt(sel.row, sel.col);
  const selA1 = toA1(sel.row, sel.col);

  useEffect(() => {
    if (!doc) return;
    api
      .trace(id, sheet, selA1)
      .then(setTrace)
      .catch(() => setTrace(null));
  }, [id, sheet, selA1, doc?.revision]); // eslint-disable-line react-hooks/exhaustive-deps

  const { rows, cols } = useMemo(() => {
    let r = MIN_ROWS;
    let c = MIN_COLS;
    if (doc)
      for (const cell of doc.cells.values()) {
        if (cell.sheet !== sheet) continue;
        r = Math.max(r, cell.row + 5);
        c = Math.max(c, cell.col + 3);
      }
    return { rows: Math.min(r, 500), cols: Math.min(c, 60) };
  }, [doc, sheet]);

  // Highlight same-sheet precedents (cells and ranges) and dependents of the selection.
  const precedentBoxes = useMemo(() => toBoxes(trace?.precedents ?? []), [trace]);
  const dependentBoxes = useMemo(() => toBoxes(trace?.dependents ?? []), [trace]);

  const commitEdit = (move: { dr: number; dc: number } | null) => {
    const value = editRef.current;
    if (value === null) return;
    if (value !== (selected?.raw ?? '')) {
      void send([{ type: 'set', sheet, row: sel.row, col: sel.col, raw: value }]);
    }
    setEditing(null);
    if (move) setSel((s) => ({ row: Math.max(0, s.row + move.dr), col: Math.max(0, s.col + move.dc) }));
    gridRef.current?.focus();
  };

  const onGridKey = (e: KeyboardEvent) => {
    if (editing !== null) return;
    const moves: Record<string, [number, number]> = {
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
      Tab: [0, 1],
    };
    const m = moves[e.key];
    if (m) {
      e.preventDefault();
      setSel((s) => ({ row: Math.max(0, s.row + m[0]), col: Math.max(0, s.col + m[1]) }));
    } else if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault();
      setEditing(selected?.raw ?? '');
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selected) void send([{ type: 'set', sheet, row: sel.row, col: sel.col, raw: '' }]);
    } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      setEditing(e.key);
    }
  };

  const onEditKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitEdit({ dr: 1, dc: 0 });
    } else if (e.key === 'Tab') {
      e.preventDefault();
      commitEdit({ dr: 0, dc: 1 });
    } else if (e.key === 'Escape') {
      setEditing(null);
      gridRef.current?.focus();
    }
  };

  const structural = (type: 'insertRows' | 'deleteRows' | 'insertCols' | 'deleteCols') =>
    void send([{ type, sheet, at: type.endsWith('Rows') ? sel.row : sel.col, count: 1 }]);

  const addSheet = () => {
    const name = prompt('New sheet name');
    if (name) void send([{ type: 'addSheet', name }]).then(() => setSheet(name));
  };

  if (!doc) return <div className="empty">{error ?? 'Loading workbook…'}</div>;

  return (
    <div className="workbook">
      <header className="wb-header">
        <a href="#/" className="brand">
          cellgraph
        </a>
        <h1>{doc.name}</h1>
        <span className={`live live-${live}`}>{live}</span>
        <span className="rev">rev {doc.revision}</span>
        <a className="btn ghost" href={`/api/workbooks/${id}/sheets/${encodeURIComponent(sheet)}/export.csv`}>
          Export CSV
        </a>
      </header>

      <div className="toolbar">
        <button onClick={() => structural('insertRows')}>+ Row above</button>
        <button onClick={() => structural('deleteRows')}>− Row</button>
        <button onClick={() => structural('insertCols')}>+ Col left</button>
        <button onClick={() => structural('deleteCols')}>− Col</button>
        {error && <span className="error-banner">{error}</span>}
      </div>

      <div className="formula-bar">
        <span className="addr">{selA1}</span>
        <span className="fx">fx</span>
        <input
          value={editing ?? selected?.raw ?? ''}
          onChange={(e) => setEditing(e.target.value)}
          onFocus={() => editing === null && setEditing(selected?.raw ?? '')}
          onKeyDown={onEditKey}
          onBlur={() => commitEdit(null)}
          placeholder="Type a value or =FORMULA"
          spellCheck={false}
        />
      </div>

      <div className="main">
        <div className="grid-wrap" ref={gridRef} tabIndex={0} onKeyDown={onGridKey}>
          <table className="grid">
            <thead>
              <tr>
                <th className="corner" />
                {Array.from({ length: cols }, (_, c) => (
                  <th key={c} className={c === sel.col ? 'hl' : ''}>
                    {colToLetters(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: rows }, (_, r) => (
                <tr key={r}>
                  <th className={r === sel.row ? 'hl' : ''}>{r + 1}</th>
                  {Array.from({ length: cols }, (_, c) => {
                    const cell = cellAt(r, c);
                    const isSel = r === sel.row && c === sel.col;
                    const v = cell?.value ?? null;
                    const cls = [
                      isSel ? 'sel' : '',
                      typeof v === 'number' ? 'num' : '',
                      isErrorValue(v) ? 'err' : '',
                      cell?.raw.startsWith('=') ? 'formula' : '',
                      inRefs(precedentBoxes, r, c) ? 'prec' : '',
                      inRefs(dependentBoxes, r, c) ? 'dep' : '',
                    ].join(' ');
                    return (
                      <td
                        key={c}
                        className={cls}
                        onMouseDown={() => {
                          commitEdit(null);
                          setSel({ row: r, col: c });
                        }}
                        onDoubleClick={() => setEditing(cell?.raw ?? '')}
                        title={cell?.raw}
                      >
                        {isSel && editing !== null ? (
                          <input
                            autoFocus
                            className="cell-input"
                            value={editing}
                            onChange={(e) => setEditing(e.target.value)}
                            onKeyDown={onEditKey}
                            onBlur={() => commitEdit(null)}
                            spellCheck={false}
                          />
                        ) : (
                          displayValue(v)
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <aside className="side">
          <section>
            <h2>{selA1}</h2>
            <dl>
              <dt>Input</dt>
              <dd className="mono">{selected?.raw || '—'}</dd>
              <dt>Value</dt>
              <dd className="mono">{selected ? displayValue(selected.value) || '""' : '—'}</dd>
              <dt>Precedents</dt>
              <dd className="mono">{trace?.precedents.join(', ') || '—'}</dd>
              <dt>Dependents</dt>
              <dd className="mono">{trace?.dependents.join(', ') || '—'}</dd>
            </dl>
          </section>
          <section>
            <h2>Activity</h2>
            <ul className="activity">
              {activity.length === 0 && <li className="muted">Edits from every client appear here.</li>}
              {activity.map((a, i) => (
                <li key={i} className={`tone-${a.tone}`}>
                  <time>{a.at}</time> {a.text}
                </li>
              ))}
            </ul>
          </section>
        </aside>
      </div>

      <nav className="tabs">
        {doc.sheets.map((s) => (
          <button key={s} className={s === sheet ? 'active' : ''} onClick={() => setSheet(s)}>
            {s}
          </button>
        ))}
        <button className="ghost" onClick={addSheet} title="Add sheet">
          +
        </button>
      </nav>
    </div>
  );
}

interface Box {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

function toBoxes(refs: string[]): Box[] {
  const out: Box[] = [];
  for (const ref of refs) {
    if (ref.includes('!')) continue; // other sheet
    const [a, b] = ref.split(':');
    const p = parseA1(a!);
    const q = b ? parseA1(b) : p;
    if (p && q) out.push({ r1: p.row, c1: p.col, r2: q.row, c2: q.col });
  }
  return out;
}

function inRefs(boxes: Box[], r: number, c: number): boolean {
  return boxes.some((b) => r >= b.r1 && r <= b.r2 && c >= b.c1 && c <= b.c2);
}
