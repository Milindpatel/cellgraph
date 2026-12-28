import type { ErrorCode } from './values.js';

export interface RefPart {
  row: number;
  col: number;
  rowAbs: boolean;
  colAbs: boolean;
}

export type BinaryOp = '+' | '-' | '*' | '/' | '^' | '&' | '=' | '<>' | '<' | '>' | '<=' | '>=';

export type Node =
  | { type: 'num'; value: number; text: string }
  | { type: 'str'; value: string }
  | { type: 'bool'; value: boolean }
  | { type: 'err'; code: ErrorCode }
  | { type: 'ref'; sheet: string | null; ref: RefPart }
  | { type: 'range'; sheet: string | null; start: RefPart; end: RefPart }
  | { type: 'name'; name: string }
  | { type: 'unary'; op: '-' | '+'; arg: Node }
  | { type: 'percent'; arg: Node }
  | { type: 'binary'; op: BinaryOp; left: Node; right: Node }
  | { type: 'call'; name: string; args: Node[] }
  | { type: 'group'; expr: Node };

/** Depth-first walk over every node. */
export function walk(node: Node, visit: (n: Node) => void): void {
  visit(node);
  switch (node.type) {
    case 'unary':
    case 'percent':
      walk(node.arg, visit);
      break;
    case 'binary':
      walk(node.left, visit);
      walk(node.right, visit);
      break;
    case 'call':
      for (const a of node.args) walk(a, visit);
      break;
    case 'group':
      walk(node.expr, visit);
      break;
    default:
      break;
  }
}

/** Bottom-up structural map. `fn` receives a node whose children are already mapped. */
export function mapNode(node: Node, fn: (n: Node) => Node): Node {
  switch (node.type) {
    case 'unary':
      return fn({ ...node, arg: mapNode(node.arg, fn) });
    case 'percent':
      return fn({ ...node, arg: mapNode(node.arg, fn) });
    case 'binary':
      return fn({ ...node, left: mapNode(node.left, fn), right: mapNode(node.right, fn) });
    case 'call':
      return fn({ ...node, args: node.args.map((a) => mapNode(a, fn)) });
    case 'group':
      return fn({ ...node, expr: mapNode(node.expr, fn) });
    default:
      return fn(node);
  }
}
