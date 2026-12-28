import { useEffect, useState } from 'react';
import { api } from './api';

export function WorkbookList() {
  const [items, setItems] = useState<{ id: string; name: string; revision: number; updatedAt: string }[] | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .list()
      .then((r) => setItems(r.workbooks))
      .catch((e: Error) => setError(e.message));
  }, []);

  const create = async () => {
    try {
      const wb = await api.create(name.trim() || 'Untitled workbook');
      location.hash = `#/wb/${wb.id}`;
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="home">
      <header>
        <span className="brand">cellgraph</span>
        <p>
          A multi-user spreadsheet engine: compiled formulas, incremental dependency-graph recalculation, and concurrent
          structural edits reconciled by operational transform.
        </p>
      </header>
      <form
        className="create"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Workbook name" maxLength={200} />
        <button type="submit">New workbook</button>
      </form>
      {error && <p className="error-banner">{error}</p>}
      <ul className="wb-list">
        {items?.length === 0 && <li className="muted">No workbooks yet.</li>}
        {items?.map((w) => (
          <li key={w.id}>
            <a href={`#/wb/${w.id}`}>{w.name}</a>
            <span className="muted">
              rev {w.revision} · {new Date(w.updatedAt).toLocaleString()}
            </span>
          </li>
        ))}
      </ul>
      <p className="muted hint">Tip: open the same workbook in two windows to watch edits propagate live.</p>
    </div>
  );
}
