import { parseA1 } from './address.js';
import type { BinaryOp, Node, RefPart } from './ast.js';
import { ERROR_CODES, type ErrorCode } from './values.js';

export class FormulaSyntaxError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(`${message} at position ${position}`);
    this.name = 'FormulaSyntaxError';
  }
}

type TokenType =
  'number' | 'string' | 'ident' | 'sheet' | 'error' | 'op' | 'lparen' | 'rparen' | 'comma' | 'colon' | 'bang' | 'eof';

interface Token {
  type: TokenType;
  text: string;
  pos: number;
}

const OPERATORS = ['<>', '<=', '>=', '+', '-', '*', '/', '^', '&', '=', '<', '>', '%'];

export function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    const start = i;
    if (/[0-9.]/.test(ch)) {
      const m = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m) throw new FormulaSyntaxError(`unexpected '${ch}'`, i);
      i += m[0].length;
      tokens.push({ type: 'number', text: m[0], pos: start });
      continue;
    }
    if (ch === '"') {
      let out = '';
      i++;
      for (;;) {
        if (i >= src.length) throw new FormulaSyntaxError('unterminated string', start);
        if (src[i] === '"') {
          if (src[i + 1] === '"') {
            out += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        out += src[i];
        i++;
      }
      tokens.push({ type: 'string', text: out, pos: start });
      continue;
    }
    if (ch === "'") {
      let out = '';
      i++;
      for (;;) {
        if (i >= src.length) throw new FormulaSyntaxError('unterminated sheet name', start);
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            out += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        out += src[i];
        i++;
      }
      if (src[i] !== '!') throw new FormulaSyntaxError("quoted sheet name must be followed by '!'", i);
      tokens.push({ type: 'sheet', text: out, pos: start });
      continue;
    }
    if (ch === '#') {
      const code = ERROR_CODES.find((c) => src.slice(i, i + c.length).toUpperCase() === c);
      if (!code) throw new FormulaSyntaxError('unknown error literal', i);
      i += code.length;
      tokens.push({ type: 'error', text: code, pos: start });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$.]*/.exec(src.slice(i))!;
      i += m[0].length;
      tokens.push({ type: 'ident', text: m[0], pos: start });
      continue;
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (op) {
      i += op.length;
      tokens.push({ type: 'op', text: op, pos: start });
      continue;
    }
    const single: Record<string, TokenType> = { '(': 'lparen', ')': 'rparen', ',': 'comma', ':': 'colon', '!': 'bang' };
    const t = single[ch];
    if (t) {
      i++;
      tokens.push({ type: t, text: ch, pos: start });
      continue;
    }
    throw new FormulaSyntaxError(`unexpected '${ch}'`, i);
  }
  tokens.push({ type: 'eof', text: '', pos: src.length });
  return tokens;
}

/** Binding powers. Excel: comparison < concat < additive < multiplicative < power < unary minus < percent. */
const BINARY_PRECEDENCE: Record<string, number> = {
  '=': 1,
  '<>': 1,
  '<': 1,
  '>': 1,
  '<=': 1,
  '>=': 1,
  '&': 2,
  '+': 3,
  '-': 3,
  '*': 4,
  '/': 4,
  '^': 5,
};
const MAX_DEPTH = 200;

class Parser {
  private pos = 0;
  private depth = 0;
  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }

  private next(): Token {
    const t = this.peek();
    this.pos++;
    return t;
  }

  private expect(type: TokenType, what: string): Token {
    const t = this.peek();
    if (t.type !== type) throw new FormulaSyntaxError(`expected ${what}`, t.pos);
    return this.next();
  }

  parse(): Node {
    const node = this.expression(0);
    const t = this.peek();
    if (t.type !== 'eof') throw new FormulaSyntaxError(`unexpected '${t.text}'`, t.pos);
    return node;
  }

  private expression(minPrec: number): Node {
    if (++this.depth > MAX_DEPTH) throw new FormulaSyntaxError('formula nested too deeply', this.peek().pos);
    let left = this.unary();
    for (;;) {
      const t = this.peek();
      if (t.type !== 'op' || t.text === '%') break;
      const prec = BINARY_PRECEDENCE[t.text];
      if (prec === undefined || prec <= minPrec) break;
      this.next();
      // '^' is left-associative in Excel (2^3^2 = 64), like every other binary operator.
      const right = this.expression(prec);
      left = { type: 'binary', op: t.text as BinaryOp, left, right };
    }
    this.depth--;
    return left;
  }

  private unary(): Node {
    const t = this.peek();
    if (t.type === 'op' && (t.text === '-' || t.text === '+')) {
      this.next();
      const arg = this.unary();
      return { type: 'unary', op: t.text, arg };
    }
    return this.postfix();
  }

  private postfix(): Node {
    let node = this.primary();
    while (this.peek().type === 'op' && this.peek().text === '%') {
      this.next();
      node = { type: 'percent', arg: node };
    }
    return node;
  }

  private primary(): Node {
    const t = this.next();
    switch (t.type) {
      case 'number':
        return { type: 'num', value: Number(t.text), text: t.text };
      case 'string':
        return { type: 'str', value: t.text };
      case 'error':
        return { type: 'err', code: t.text as ErrorCode };
      case 'lparen': {
        const expr = this.expression(0);
        this.expect('rparen', "')'");
        return { type: 'group', expr };
      }
      case 'sheet': {
        this.expect('bang', "'!'");
        return this.reference(t.text);
      }
      case 'ident': {
        const nextTok = this.peek();
        if (nextTok.type === 'lparen') return this.call(t);
        if (nextTok.type === 'bang') {
          this.next();
          return this.reference(t.text);
        }
        this.pos--;
        return this.reference(null);
      }
      default:
        throw new FormulaSyntaxError(t.type === 'eof' ? 'unexpected end of formula' : `unexpected '${t.text}'`, t.pos);
    }
  }

  private call(nameTok: Token): Node {
    this.expect('lparen', "'('");
    const args: Node[] = [];
    if (this.peek().type !== 'rparen') {
      for (;;) {
        args.push(this.expression(0));
        if (this.peek().type === 'comma') {
          this.next();
          continue;
        }
        break;
      }
    }
    this.expect('rparen', "')'");
    return { type: 'call', name: nameTok.text.toUpperCase(), args };
  }

  /** Parses `A1`, `A1:B2` (optionally sheet-qualified), booleans, or a bare name. */
  private reference(sheet: string | null): Node {
    const t = this.expect('ident', 'a cell reference');
    const a = parseA1(t.text);
    if (!a) {
      if (sheet !== null) throw new FormulaSyntaxError(`invalid cell reference '${t.text}'`, t.pos);
      const upper = t.text.toUpperCase();
      if (upper === 'TRUE' || upper === 'FALSE') return { type: 'bool', value: upper === 'TRUE' };
      return { type: 'name', name: t.text };
    }
    if (this.peek().type === 'colon') {
      this.next();
      const t2 = this.expect('ident', 'a cell reference after ":"');
      const b = parseA1(t2.text);
      if (!b) throw new FormulaSyntaxError(`invalid cell reference '${t2.text}'`, t2.pos);
      return { type: 'range', sheet, start: normStart(a, b), end: normEnd(a, b) };
    }
    return { type: 'ref', sheet, ref: a };
  }
}

/** Ranges are stored normalized so start is the top-left corner (B5:A1 == A1:B5). */
function normStart(a: RefPart, b: RefPart): RefPart {
  const top = a.row <= b.row ? a : b;
  const left = a.col <= b.col ? a : b;
  return { row: top.row, rowAbs: top.rowAbs, col: left.col, colAbs: left.colAbs };
}
function normEnd(a: RefPart, b: RefPart): RefPart {
  const bottom = a.row > b.row ? a : b;
  const right = a.col > b.col ? a : b;
  return { row: bottom.row, rowAbs: bottom.rowAbs, col: right.col, colAbs: right.colAbs };
}

/** Parse the body of a formula (without the leading '='). */
export function parseFormula(src: string): Node {
  return new Parser(tokenize(src)).parse();
}
