import { describe, expect, it } from 'vitest';
import { applyBatch, displayValue, fromSnapshot, type Batch } from '../src/state';

const snap = {
  id: 'w',
  name: 'W',
  revision: 3,
  sheets: ['Sheet1'],
  cells: [{ sheet: 'Sheet1', row: 0, col: 0, a1: 'A1', raw: '1', value: 1 }],
};
const batch = (over: Partial<Batch>): Batch => ({
  revision: 4,
  clientId: 'x',
  ops: [],
  changes: [],
  structural: false,
  evaluated: 0,
  cycles: 0,
  rebasedOver: 0,
  ...over,
});

describe('client state', () => {
  it('applies the next batch in sequence, including clears and new sheets', () => {
    const s = fromSnapshot(snap);
    const { state, reload } = applyBatch(
      s,
      batch({
        ops: [{ type: 'addSheet', name: 'Two' }],
        changes: [
          { sheet: 'Sheet1', row: 0, col: 0, a1: 'A1', raw: '', value: null },
          { sheet: 'Sheet1', row: 1, col: 0, a1: 'A2', raw: '=1/0', value: { error: '#DIV/0!' } },
        ],
      }),
    );
    expect(reload).toBe(false);
    expect(state.revision).toBe(4);
    expect([...state.cells.keys()]).toEqual(['Sheet1!1:0']);
    expect(state.sheets).toEqual(['Sheet1', 'Two']);
  });

  it('ignores echoes and asks for a reload on gaps or structural edits', () => {
    const s = fromSnapshot(snap);
    expect(applyBatch(s, batch({ revision: 3 }))).toEqual({ state: s, reload: false });
    expect(applyBatch(s, batch({ revision: 6 })).reload).toBe(true);
    expect(applyBatch(s, batch({ structural: true })).reload).toBe(true);
  });

  it('formats values for display', () => {
    expect(displayValue(0.1 + 0.2)).toBe('0.3');
    expect(displayValue(true)).toBe('TRUE');
    expect(displayValue({ error: '#REF!' })).toBe('#REF!');
    expect(displayValue(null)).toBe('');
  });
});
