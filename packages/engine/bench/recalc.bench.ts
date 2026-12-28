/* Rough throughput benchmark: `npm run bench`. */
import { Workbook } from '../src/index.js';

const S = 'Sheet1';
const N = 50_000;
const wb = new Workbook([S]);
const edits = [];
for (let r = 0; r < N; r++) {
  edits.push({ sheet: S, row: r, col: 0, raw: String(r) });
  edits.push({ sheet: S, row: r, col: 1, raw: `=A${r + 1}*2` });
  edits.push({ sheet: S, row: r, col: 2, raw: r === 0 ? '=B1' : `=C${r}+B${r + 1}` });
}
let t = performance.now();
wb.setCells(edits);
console.log(`load ${edits.length} cells: ${(performance.now() - t).toFixed(0)} ms`);

t = performance.now();
const leaf = wb.setCell(S, N - 1, 0, '1');
console.log(`edit leaf: evaluated ${leaf.evaluated} cells in ${(performance.now() - t).toFixed(2)} ms`);

t = performance.now();
const root = wb.setCell(S, 0, 0, '1');
console.log(`edit root: evaluated ${root.evaluated} cells in ${(performance.now() - t).toFixed(0)} ms`);

t = performance.now();
wb.insertRows(S, N / 2, 10);
console.log(`insert 10 rows mid-sheet (rewrite + full recalc): ${(performance.now() - t).toFixed(0)} ms`);
