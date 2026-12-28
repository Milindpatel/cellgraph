/** Zero-based cell coordinates on a named sheet. */
export interface CellAddress {
  sheet: string;
  row: number;
  col: number;
}

/** Hard limits, matching the classic Excel grid. */
export const MAX_ROWS = 1_048_576;
export const MAX_COLS = 16_384;

const CELL_RE = /^(\$?)([A-Za-z]{1,3})(\$?)([0-9]{1,7})$/;

/** 0 -> "A", 25 -> "Z", 26 -> "AA". */
export function colToLetters(col: number): string {
  if (!Number.isInteger(col) || col < 0) throw new RangeError(`invalid column index ${col}`);
  let n = col + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** "A" -> 0, "AA" -> 26. Case-insensitive. */
export function lettersToCol(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) {
    const code = ch.charCodeAt(0);
    if (code < 65 || code > 90) throw new RangeError(`invalid column letters ${letters}`);
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

export interface ParsedA1 {
  row: number;
  col: number;
  rowAbs: boolean;
  colAbs: boolean;
}

/** Parse "B7", "$B$7", "b$7". Returns null when the text is not a valid in-grid cell reference. */
export function parseA1(text: string): ParsedA1 | null {
  const m = CELL_RE.exec(text);
  if (!m) return null;
  const col = lettersToCol(m[2]!);
  const row = Number(m[4]) - 1;
  if (row < 0 || row >= MAX_ROWS || col >= MAX_COLS) return null;
  return { row, col, colAbs: m[1] === '$', rowAbs: m[3] === '$' };
}

export function toA1(row: number, col: number, rowAbs = false, colAbs = false): string {
  return `${colAbs ? '$' : ''}${colToLetters(col)}${rowAbs ? '$' : ''}${row + 1}`;
}

/** Stable map key for a cell. Sheet names cannot contain "!" so the split is unambiguous. */
export function cellKey(sheet: string, row: number, col: number): string {
  return `${sheet}!${row}:${col}`;
}

export function parseCellKey(key: string): CellAddress {
  const bang = key.lastIndexOf('!');
  const [r, c] = key.slice(bang + 1).split(':');
  return { sheet: key.slice(0, bang), row: Number(r), col: Number(c) };
}

const SHEET_NAME_RE = /^[^![\]*?:/\\']{1,64}$/;

export function isValidSheetName(name: string): boolean {
  return SHEET_NAME_RE.test(name) && name.trim() === name && name.length > 0;
}

/** Quote a sheet name for use in a formula if it is not a plain identifier. */
export function formatSheetName(name: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !parseA1(name) && !/^(TRUE|FALSE)$/i.test(name)) {
    return name;
  }
  return `'${name.replace(/'/g, "''")}'`;
}
