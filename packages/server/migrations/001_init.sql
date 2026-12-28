-- Workbooks carry a monotonically increasing revision; every committed op batch bumps it by one.
CREATE TABLE workbooks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  revision    bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sheets (
  workbook_id uuid NOT NULL REFERENCES workbooks(id) ON DELETE CASCADE,
  name        text NOT NULL,
  position    integer NOT NULL,
  PRIMARY KEY (workbook_id, name)
);
CREATE UNIQUE INDEX sheets_name_ci ON sheets (workbook_id, lower(name));

-- Only raw input is persisted; values are derived by the engine on load.
CREATE TABLE cells (
  workbook_id uuid NOT NULL,
  sheet       text NOT NULL,
  row         integer NOT NULL CHECK (row >= 0),
  col         integer NOT NULL CHECK (col >= 0),
  raw         text NOT NULL CHECK (raw <> ''),
  PRIMARY KEY (workbook_id, sheet, row, col),
  FOREIGN KEY (workbook_id, sheet) REFERENCES sheets(workbook_id, name) ON DELETE CASCADE
);

-- Append-only op log: the rebased batch that produced each revision.
-- Used to rebase stale clients, to let other instances replay into their caches, and for audit.
CREATE TABLE ops (
  workbook_id uuid NOT NULL REFERENCES workbooks(id) ON DELETE CASCADE,
  revision    bigint NOT NULL,
  client_id   text,
  ops         jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workbook_id, revision)
);
