// Animation expressions: the same small language as crates/model/src/expr.rs.
//
//   const e = compile('FM_01_MassFlow > 1 and not FM_01_Alarm');
//   e.tags            // Set of tag names it reads
//   e.eval(name => value)   // tag values (numbers, booleans, strings, null)
//
// Never uses eval/Function: the expression is parsed into a tree and walked.
// A missing value (null / undefined) makes arithmetic and comparisons give
// null, which animations treat as "no value" (false).

const FUNCS = {
  abs: [1, 1, (a) => Math.abs(a)],
  min: [1, 16, (...a) => Math.min(...a)],
  max: [1, 16, (...a) => Math.max(...a)],
  round: [1, 1, (a) => Math.round(a)],
  floor: [1, 1, (a) => Math.floor(a)],
  ceil: [1, 1, (a) => Math.ceil(a)],
  clamp: [3, 3, (x, lo, hi) => Math.min(hi, Math.max(lo, x))],
};

export class ExprError extends Error {
  constructor(message, at) {
    super(`${message} (at character ${at + 1})`);
    this.at = at;
  }
}

function lex(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const start = i;
    if (/\s/.test(c)) { i += 1; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(\d*\.?\d*(?:[eE][+-]?\d+)?)/.exec(src.slice(i));
      i += m[1].length;
      const n = Number(m[1]);
      if (!Number.isFinite(n)) throw new ExprError(`"${m[1]}" is not a number`, start);
      out.push({ at: start, t: 'num', v: n });
    } else if (/[\p{L}_]/u.test(c)) {
      const m = /^[\p{L}\p{N}_.]+/u.exec(src.slice(i));
      i += m[0].length;
      out.push({ at: start, t: 'id', v: m[0] });
    } else if (c === '\'' || c === '"') {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new ExprError('the text is not closed with a quote', start);
      out.push({ at: start, t: 'str', v: src.slice(i + 1, end) });
      i = end + 1;
    } else if (c === '(' || c === ')' || c === ',') {
      out.push({ at: start, t: c });
      i += 1;
    } else {
      const two = src.slice(i, i + 2);
      let op;
      if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) op = two;
      else if ('+-*/%<>!='.includes(c)) op = c;
      else throw new ExprError(`unexpected "${c}"`, start);
      if (op === '=') throw new ExprError('use == to compare', start);
      out.push({ at: start, t: 'op', v: op });
      i += op.length;
    }
  }
  return out;
}

export function parse(src) {
  const toks = lex(String(src ?? ''));
  if (!toks.length) throw new ExprError('the expression is empty', 0);
  let pos = 0;
  const end = String(src).length;
  const peek = () => toks[pos];
  const at = () => toks[pos]?.at ?? end;
  const fail = (m) => { throw new ExprError(m, at()); };
  const op = (ops) => {
    const t = peek();
    if (!t) return null;
    const v = t.t === 'op' ? t.v : t.t === 'id' ? t.v.toLowerCase() : null;
    if (v !== null && ops.includes(v)) { pos += 1; return v; }
    return null;
  };
  const or = () => { let l = and(); while (op(['or', '||'])) l = { k: 'bin', op: 'or', l, r: and() }; return l; };
  const and = () => { let l = not(); while (op(['and', '&&'])) l = { k: 'bin', op: 'and', l, r: not() }; return l; };
  const not = () => (op(['not', '!']) ? { k: 'not', x: not() } : cmp());
  const cmp = () => {
    const l = add();
    const o = op(['==', '!=', '<', '<=', '>', '>=']);
    return o ? { k: 'bin', op: o, l, r: add() } : l;
  };
  const add = () => { let l = mul(); let o; while ((o = op(['+', '-']))) l = { k: 'bin', op: o, l, r: mul() }; return l; };
  const mul = () => { let l = unary(); let o; while ((o = op(['*', '/', '%']))) l = { k: 'bin', op: o, l, r: unary() }; return l; };
  const unary = () => {
    if (op(['-'])) return { k: 'neg', x: unary() };
    if (op(['+'])) return unary();
    return atom();
  };
  const atom = () => {
    const t = peek();
    if (!t) fail('the expression ends too early');
    pos += 1;
    if (t.t === 'num') return { k: 'num', v: t.v };
    if (t.t === 'str') return { k: 'str', v: t.v };
    if (t.t === '(') {
      const e = or();
      if (peek()?.t !== ')') fail('missing )');
      pos += 1;
      return e;
    }
    if (t.t === 'id') {
      const lower = t.v.toLowerCase();
      if (lower === 'true' || lower === 'false') return { k: 'bool', v: lower === 'true' };
      if (['and', 'or', 'not'].includes(lower)) { pos -= 1; fail(`"${t.v}" needs something before it`); }
      if (peek()?.t === '(') {
        pos += 1;
        const f = FUNCS[lower];
        if (!f) { pos -= 2; fail(`unknown function "${t.v}"`); }
        const args = [];
        if (peek()?.t !== ')') {
          for (;;) {
            args.push(or());
            if (peek()?.t === ',') pos += 1;
            else break;
          }
        }
        if (peek()?.t !== ')') fail('missing ) after the function’s arguments');
        pos += 1;
        if (args.length < f[0] || args.length > f[1]) fail(`${lower} takes ${f[0] === f[1] ? f[0] : `${f[0]} to ${f[1]}`} argument(s)`);
        return { k: 'call', f: lower, args };
      }
      return { k: 'tag', v: t.v };
    }
    pos -= 1;
    return fail(`unexpected ${t.t === 'op' ? `"${t.v}"` : t.t}`);
  };
  const tree = or();
  if (pos < toks.length) fail('unexpected text after the expression');
  return tree;
}

/** Tag names a parsed expression reads. */
export function tagsOf(tree, out = new Set()) {
  if (!tree) return out;
  if (tree.k === 'tag') out.add(tree.v);
  if (tree.l) tagsOf(tree.l, out);
  if (tree.r) tagsOf(tree.r, out);
  if (tree.x) tagsOf(tree.x, out);
  for (const a of tree.args ?? []) tagsOf(a, out);
  return out;
}

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Truthiness of a value: non-zero numbers, true, "true"/"on"/"yes", non-empty other text. */
export function truthy(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  const s = String(v).trim().toLowerCase();
  if (['false', 'off', 'no', '0', ''].includes(s)) return false;
  return true;
}

function evaluate(t, get) {
  switch (t.k) {
    case 'num': case 'str': case 'bool': return t.v;
    case 'tag': { const v = get(t.v); return v === undefined ? null : v; }
    case 'neg': { const n = num(evaluate(t.x, get)); return n === null ? null : -n; }
    case 'not': return !truthy(evaluate(t.x, get));
    case 'call': {
      const args = t.args.map((a) => num(evaluate(a, get)));
      return args.some((a) => a === null) ? null : FUNCS[t.f][2](...args);
    }
    default: break;
  }
  if (t.op === 'and') return truthy(evaluate(t.l, get)) && truthy(evaluate(t.r, get));
  if (t.op === 'or') return truthy(evaluate(t.l, get)) || truthy(evaluate(t.r, get));
  const a = evaluate(t.l, get);
  const b = evaluate(t.r, get);
  if (t.op === '==' || t.op === '!=') {
    let same;
    if (typeof a === 'string' || typeof b === 'string') {
      const na = num(a);
      const nb = num(b);
      same = na !== null && nb !== null ? na === nb : String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
    } else {
      const na = num(a);
      const nb = num(b);
      if (na === null || nb === null) return null;
      same = na === nb;
    }
    return t.op === '==' ? same : !same;
  }
  const x = num(a);
  const y = num(b);
  if (x === null || y === null) return null;
  switch (t.op) {
    case '+': return x + y;
    case '-': return x - y;
    case '*': return x * y;
    case '/': return y === 0 ? null : x / y;
    case '%': return y === 0 ? null : x % y;
    case '<': return x < y;
    case '<=': return x <= y;
    case '>': return x > y;
    case '>=': return x >= y;
    default: return null;
  }
}

/**
 * Parses once; `eval(get)` evaluates with `get(tagName)` returning the value.
 * Throws ExprError for a malformed expression.
 */
export function compile(src) {
  const tree = parse(src);
  return { src, tree, tags: tagsOf(tree), eval: (get) => evaluate(tree, get) };
}

/** `compile` that answers `null` (and keeps the error) instead of throwing. */
export function tryCompile(src) {
  try {
    return compile(src);
  } catch (err) {
    return { src, error: err, tags: new Set(), eval: () => null };
  }
}

export { num as toNum };
