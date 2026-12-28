import { formatSheetName, toA1 } from './address.js';
import type { Node, RefPart } from './ast.js';

function refText(r: RefPart): string {
  return toA1(r.row, r.col, r.rowAbs, r.colAbs);
}

function sheetPrefix(sheet: string | null): string {
  return sheet === null ? '' : `${formatSheetName(sheet)}!`;
}

/**
 * Print an AST back to canonical formula text (without the leading '=').
 * User parentheses are preserved as `group` nodes, so the output re-parses to the same tree.
 */
export function printFormula(node: Node): string {
  switch (node.type) {
    case 'num':
      return node.text;
    case 'str':
      return `"${node.value.replace(/"/g, '""')}"`;
    case 'bool':
      return node.value ? 'TRUE' : 'FALSE';
    case 'err':
      return node.code;
    case 'name':
      return node.name;
    case 'ref':
      return sheetPrefix(node.sheet) + refText(node.ref);
    case 'range':
      return `${sheetPrefix(node.sheet)}${refText(node.start)}:${refText(node.end)}`;
    case 'unary':
      return node.op + printFormula(node.arg);
    case 'percent':
      return `${printFormula(node.arg)}%`;
    case 'binary':
      return `${printFormula(node.left)}${node.op}${printFormula(node.right)}`;
    case 'call':
      return `${node.name}(${node.args.map(printFormula).join(',')})`;
    case 'group':
      return `(${printFormula(node.expr)})`;
  }
}
