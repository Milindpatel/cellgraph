# cellgraph

[![CI](https://github.com/Milindpatel/cellgraph/actions/workflows/ci.yml/badge.svg)](https://github.com/Milindpatel/cellgraph/actions/workflows/ci.yml)

**cellgraph is a multi-user spreadsheet calculation engine and service, written from scratch in TypeScript on PostgreSQL.** It compiles Excel-style formulas into ASTs, keeps a two-way dependency graph so each edit recalculates only the cells it affects (in topological order, with cycle detection), and rewrites every formula when rows or columns are inserted or deleted. Several people can edit the same workbook at once: stale edits are rebased over concurrent structural changes with operational transform, every committed batch gets a gap-free revision in PostgreSQL, and any number of stateless API instances stay in sync through `LISTEN/NOTIFY`. Changes reach each browser over WebSockets.

## Features

**Formula engine (`packages/engine`, zero dependencies)**

- Hand-written tokenizer and Pratt-style parser with Excel precedence (`-2^2 = 4`, left-associative `^`, postfix `%`), A1, `$A$1`, ranges, and `'Quoted Sheet'!A1` references. Syntax errors report their position, and very deep nesting is rejected instead of overflowing the stack.
- 40+ functions: `SUM AVERAGE MIN MAX MEDIAN STDEV COUNT COUNTA COUNTBLANK PRODUCT`, `IF IFERROR AND OR NOT` (short-circuiting), `SUMIF COUNTIF AVERAGEIF` with `">5"`/`"<>x"`/wildcard criteria, `VLOOKUP MATCH INDEX` (exact and binary-search approximate), plus text, math, and `IS*` functions.
- Spreadsheet semantics: blank-cell coercion, case-insensitive text comparison, number < text < boolean ordering, 15-significant-digit display rounding (`0.1+0.2 = 0.3`), `ROUND(1.005,2) = 1.01`, and typed errors (`#DIV/0! #VALUE! #REF! #NAME? #NUM! #N/A #CYCLE!`).
- **Incremental recalculation.** Point references sit in a hash index and range references in a per-sheet index. An edit finds its transitive dependents (BFS), evaluates them in topological order (Kahn), and evaluates each dirty cell exactly once.
- **Cycle handling.** Tarjan's SCC algorithm, written iteratively so it survives a 20,000-cell loop, marks only true cycle members `#CYCLE!`. Unrelated cells keep calculating, and cells recover once the loop is broken.
- **Structural edits.** Insert or delete rows and columns moves cells and rewrites references on every sheet. Ranges grow and shrink like Excel's, and references to deleted cells become `#REF!`.
- **Fill.** Copying a formula across a rectangle translates relative references and keeps `$`-absolute ones.
- Precedent and dependent tracing, batch-atomic validation (a bad formula anywhere in a batch changes nothing), and sheet names that resolve case-insensitively and repair forward references when the sheet is created.

**Collaboration service (`packages/server`)**

- REST + WebSocket API (Fastify 5, zod validation).
- **OT rebasing.** A client sends `baseRevision` with each batch. If the workbook has moved on, the server transforms the incoming ops over the committed log. Cells shift past concurrent inserts and deletes, formulas typed against the old layout are rewritten (`=A2*2` → `=A4*2`), insert ties go to the committed op, and impossible intentions (editing a deleted row, overlapping deletes) return `409 conflict`. A sequence transform keeps multi-op batches consistent, and a unit test checks that A∘B′ = B∘A′.
- **One transaction per batch.** The workbook row is locked; the server catches its cached engine up, applies the batch, saves raw-cell diffs, appends the op log, bumps the revision and calls `pg_notify`. If any op fails, the transaction rolls back and the cached engine is evicted, so a half-applied batch is never visible.
- **Stateless instances.** Each instance keeps an LRU cache of engines and catches up by replaying the op log, or reloads when it is too far behind. Other instances learn about commits through `LISTEN/NOTIFY` and push them to their own WebSocket clients.
- CSV export, op-log paging, dependency tracing endpoint, and a health check.

**Web UI (`packages/web`, React 19 + Vite)**: a grid with a formula bar, keyboard navigation, live updates, precedent and dependent highlighting, sheet tabs, row and column insert/delete, an activity feed showing recalculation counts and rebases, and CSV download.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[React grid<br/>local state folds batches by revision]
  end
  subgraph Instance A
    APIA[Fastify REST + WS]
    SVC_A[WorkbookService<br/>per-workbook mutex + LRU engine cache]
    ENG_A[(Workbook engine<br/>AST + dependency graph)]
    APIA --> SVC_A --> ENG_A
  end
  subgraph Instance B
    APIB[Fastify REST + WS]
    SVC_B[WorkbookService]
    APIB --> SVC_B
  end
  PG[(PostgreSQL<br/>workbooks · sheets · cells raw · ops log)]
  UI -- "POST /ops {baseRevision, ops}" --> APIA
  UI <-- "WS batch {revision, changes}" --> APIB
  SVC_A -- "BEGIN; SELECT … FOR UPDATE; rebase; apply;<br/>persist diff; INSERT ops; pg_notify; COMMIT" --> PG
  PG -- "LISTEN cellgraph_ops" --> SVC_B
  SVC_B -- "replay ops after cached revision" --> PG
```

The write path for `POST /api/workbooks/:id/ops`:

1. Validate the batch with zod (`set` by `{row,col}` or `{cell:"B7"}`, `fill`, `insertRows|deleteRows|insertCols|deleteCols`, `addSheet`).
2. Take the in-process mutex for the workbook, then `SELECT … FOR UPDATE` on its row. The mutex keeps local work in order; the row lock keeps instances in order.
3. If `baseRevision < head`, load the committed ops since then and `rebase()` the batch, or return 409.
4. Bring the cached engine to `head` by replaying the op log, or load it from `cells` if missing or too far behind.
5. Apply the ops. Consecutive `set` ops share one incremental recalculation.
6. Save only the changed raw inputs (values are always recomputed on load), append to the op log, bump the revision, `pg_notify`, `COMMIT`.
7. Broadcast `{revision, ops, changes, evaluated, cycles, rebasedOver}` to local WebSocket clients. Other instances receive the notification, replay the batch, and broadcast it to theirs.

## Tech stack

TypeScript 6 · Node.js 22 · Fastify 5 + `@fastify/websocket` · PostgreSQL 17 (`pg`) · zod 4 · React 19 + Vite 8 · Vitest 5 · ESLint 10 + typescript-eslint + Prettier · Docker Compose · GitHub Actions.

## Quick start

**With Docker** (Postgres plus two app instances):

```bash
docker compose up --build
# open http://localhost:3000 and http://localhost:3001 on the same workbook
```

**Locally** (Node ≥ 22.12 and a running PostgreSQL):

```bash
npm install
cp .env.example .env        # optional: defaults already point at localhost
createdb cellgraph          # or: psql -c 'CREATE DATABASE cellgraph'
npm run build               # engine -> server -> web
npm run migrate
npm start                   # http://localhost:3000 (API + built UI)
```

For development, run `npm run dev:server` and `npm run dev:web` (Vite on :5173 proxies `/api` and WebSockets to :3000).

**Try the API:**

```bash
ID=$(curl -s -X POST localhost:3000/api/workbooks -H 'content-type: application/json' \
  -d '{"name":"Demo","sheets":["Sheet1","Rates"]}' | jq -r .id)

curl -s -X POST localhost:3000/api/workbooks/$ID/ops -H 'content-type: application/json' -d '{
  "baseRevision": 0,
  "ops": [
    {"type":"set","sheet":"Rates","cell":"A1","raw":"0.13"},
    {"type":"set","sheet":"Sheet1","cell":"A1","raw":"100"},
    {"type":"set","sheet":"Sheet1","cell":"A2","raw":"250"},
    {"type":"set","sheet":"Sheet1","cell":"A3","raw":"=sum(a1:a2)*(1+rates!a1)"}
  ]}' | jq '{revision, evaluated, changes: [.changes[] | {a1, raw, value}]}'

curl -s localhost:3000/api/workbooks/$ID/sheets/Sheet1/export.csv
```

| Method | Path                                               | Purpose                                                    |
| ------ | -------------------------------------------------- | ---------------------------------------------------------- |
| `GET`  | `/api/workbooks`                                   | List recent workbooks                                      |
| `POST` | `/api/workbooks`                                   | Create `{name, sheets?}`                                   |
| `GET`  | `/api/workbooks/:id`                               | Snapshot: revision, sheets, cells with raw input and value |
| `POST` | `/api/workbooks/:id/ops`                           | Apply a batch `{baseRevision, clientId?, ops[]}`           |
| `GET`  | `/api/workbooks/:id/ops?after=&limit=`             | Page through the op log                                    |
| `GET`  | `/api/workbooks/:id/sheets/:sheet/cells/:a1/trace` | Direct precedents and dependents                           |
| `GET`  | `/api/workbooks/:id/sheets/:sheet/export.csv`      | Computed values as CSV                                     |
| `WS`   | `/api/workbooks/:id/live`                          | `hello`, `batch` and `reload` messages                     |

Status codes: `400` invalid request · `404` unknown workbook or sheet · `409` OT conflict, stale client, or duplicate sheet · `422` formula syntax error, unknown sheet, or out of bounds.

## Testing

```bash
npm run lint            # eslint + prettier --check
npm run typecheck
npm test                # all projects (integration needs PostgreSQL)
npm run test:unit       # engine + OT + client state only, no database
npm run bench           # engine throughput
```

Integration tests use `TEST_DATABASE_URL` (defaults to a local `cellgraph_test` database, see `.env.example`) and **drop and recreate its `public` schema**. CI runs them against a PostgreSQL service container.

The 63 tests cover:

- **Engine:** parser precedence and round-tripping, evaluation semantics, incremental recalculation counts, diamonds, cycle detection and recovery (including a 20,000-cell loop), structural rewriting with `#REF!`, fill, and cross-sheet references.
- **OT:** transform cases and a convergence property for both application orders.
- **Integration:**
  - rebased stale edits and 409 conflicts
  - rollback of a half-applied batch (Postgres state and the cached engine)
  - 25 concurrent writers producing a gap-free revision sequence
  - a fresh instance rebuilding identical state after structural edits
  - two instances syncing through `LISTEN/NOTIFY` to a WebSocket client

Sample benchmark on a cloud VM (150,000 cells: 50k inputs, 50k doubled, and a 50k-cell running-total chain):

```
load 150000 cells: ~1.7 s
edit leaf: evaluated 2 cells in 0.17 ms     <- incremental: only the dirty path
edit root: evaluated 50001 cells in ~390 ms <- worst case: the whole chain is downstream
insert 10 rows mid-sheet (rewrite + full recalc): ~1.5 s
```

## Design decisions and trade-offs

- **Raw inputs are stored, values are derived.** The database holds only what users typed, so there's no derived state that could drift, and a fresh instance rebuilds values by recalculating everything. The cost is a cold load that's proportional to sheet size; the LRU engine cache and op-log replay keep warm paths cheap.
- **Static dependencies only.** Dependencies are read from the AST, so `IF` branches that aren't taken still count. That makes the graph exact and cheap to maintain, and it's why volatile and dynamic-reference functions (`INDIRECT`, `OFFSET`, `NOW`) are left out.
- **Server-ordered OT rather than CRDTs.** A spreadsheet has a natural central authority (the revision counter), and structural edits need intention preservation (shifting rows, rewriting formulas) that's easy to express as transforms and awkward as a CRDT. Same-cell edits are last-writer-wins in server order; anything that can't be rebased is rejected with a 409 instead of being merged silently.
- **Structural edits rebuild the index and recalculate everything.** Inserting or deleting lines is rare compared with cell edits, so correctness and simplicity win here. Cell edits stay fully incremental.
- **Range dependencies are scanned per sheet.** Finding which ranges contain an edited cell is linear in the number of range references on that sheet. That's fine for thousands of ranges; an interval tree is on the roadmap.
- **`#CYCLE!` instead of iterative calculation.** Excel's iterative mode hides bugs. Here, members of a strongly connected component are flagged explicitly and everything downstream propagates the error.
- **Two levels of locking.** A per-process promise mutex stops one Node process from interleaving async work on a shared engine; `SELECT … FOR UPDATE` serializes writers across processes. Reads run in `REPEATABLE READ` so the revision and cells are consistent with each other.

## Roadmap

See the issues titled _Feature idea:_. Highlights:

- An interval-tree range index
- Named ranges and sheet rename/delete with reference rewriting
- Presence and remote cursors
- Number formats
- Undo/redo as inverse ops
- Worker-thread recalculation for very large workbooks
- A committed lockfile for reproducible installs (dependencies are currently resolved from semver ranges)

## License

MIT
