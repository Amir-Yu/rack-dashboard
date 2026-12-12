/*
 * Safe formulas for widget rules, placeholders and global values
 * (docs/DESIGN-platform.md §12b). Same language as api/formula.py:
 *
 *   numbers 1.5, strings 'red' / "red", names local.cpu / cpu_hot / value,
 *   + - * / % ^, = != <> < > <= >=, && || !, cond ? a : b, ( ),
 *   abs min max round(x, n) floor ceil clamp(x, lo, hi) sqrt if(c, a, b)
 *
 * A small parser - never eval/Function: a formula reads the values it is
 * given and computes; it can't reach the page, the network or the API.
 */
(function () {
  "use strict";

  const FUNCS = {
    abs: Math.abs, min: Math.min, max: Math.max, floor: Math.floor, ceil: Math.ceil, sqrt: Math.sqrt,
    round: (x, n) => { const p = Math.pow(10, n || 0); return Math.round(x * p) / p; },
    clamp: (x, lo, hi) => Math.min(Math.max(x, lo), hi),
    if: (c, a, b) => (c ? a : b),
  };
  const truthy = (v) => (typeof v === "string" ? v !== "" : !!v);
  const BIN = {
    "||": [1, (a, b) => (truthy(a) || truthy(b) ? 1 : 0)], "&&": [2, (a, b) => (truthy(a) && truthy(b) ? 1 : 0)],
    "=": [3, (a, b) => (a == b ? 1 : 0)], "!=": [3, (a, b) => (a != b ? 1 : 0)], "<>": [3, (a, b) => (a != b ? 1 : 0)], // eslint-disable-line eqeqeq
    "<": [4, (a, b) => (a < b ? 1 : 0)], ">": [4, (a, b) => (a > b ? 1 : 0)],
    "<=": [4, (a, b) => (a <= b ? 1 : 0)], ">=": [4, (a, b) => (a >= b ? 1 : 0)],
    "+": [5, (a, b) => (typeof a === "string" || typeof b === "string" ? String(a) + String(b) : a + b)],
    "-": [5, (a, b) => a - b],
    "*": [6, (a, b) => a * b], "/": [6, (a, b) => (b ? a / b : 0)], "%": [6, (a, b) => (b ? a % b : 0)],
    "^": [8, (a, b) => Math.pow(a, b)],
  };
  const TOKEN = /\s*(?:(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)|('[^']*'|"[^"]*")|([A-Za-z_][\w.]*)|(&&|\|\||<=|>=|!=|<>|[-+*/%^()?:,<>=!]))/y;
  const cache = new Map();

  function tokens(src) {
    if (cache.has(src)) return cache.get(src);
    if (src.length > 500) throw new Error("formula longer than 500 characters");
    const out = [];
    let pos = 0;
    const s = src.replace(/\s+$/, "");
    while (pos < s.length) {
      TOKEN.lastIndex = pos;
      const m = TOKEN.exec(s);
      if (!m || TOKEN.lastIndex === pos) throw new Error("can't read the formula near: " + s.slice(pos, pos + 12));
      if (m[1] != null) out.push(["num", m[1]]);
      else if (m[2] != null) out.push(["str", m[2]]);
      else if (m[3] != null) out.push(["name", m[3]]);
      else out.push(["op", m[4]]);
      pos = TOKEN.lastIndex;
    }
    if (cache.size > 500) cache.clear();
    cache.set(src, out);
    return out;
  }

  // lookup(name) -> number | string | null (unknown names are 0)
  function evaluate(src, lookup) {
    const toks = tokens(String(src));
    let i = 0;
    const peek = () => (i < toks.length ? toks[i] : null);
    const take = () => {
      if (i >= toks.length) throw new Error("the formula ends too early");
      return toks[i++];
    };
    const isOp = (t, v) => t && t[0] === "op" && t[1] === v;
    function primary() {
      const t = take();
      if (isOp(t, "(")) {
        const v = ternary();
        if (!isOp(take(), ")")) throw new Error("missing )");
        return v;
      }
      if (isOp(t, "-")) return -Number(primary());
      if (isOp(t, "+")) return Number(primary());
      if (isOp(t, "!")) return truthy(primary()) ? 0 : 1;
      if (t[0] === "num") return parseFloat(t[1]);
      if (t[0] === "str") return t[1].slice(1, -1);
      if (t[0] === "name") {
        const low = t[1].toLowerCase();
        if (isOp(peek(), "(") && FUNCS[low]) {
          take();
          const args = [];
          if (!isOp(peek(), ")")) {
            args.push(ternary());
            while (isOp(peek(), ",")) {
              take();
              args.push(ternary());
            }
          }
          if (!isOp(take(), ")")) throw new Error("missing ) after " + t[1] + "(");
          return FUNCS[low].apply(null, args);
        }
        if (low === "pi") return Math.PI;
        const v = lookup(t[1]);
        return v == null ? 0 : typeof v === "boolean" ? (v ? 1 : 0) : v;
      }
      throw new Error("unexpected " + t[1]);
    }
    function binary(minPrec) {
      let left = primary();
      for (;;) {
        const t = peek();
        if (!t || t[0] !== "op" || !BIN[t[1]]) return left;
        const [prec, fn] = BIN[t[1]];
        if (prec < minPrec) return left;
        take();
        const right = binary(t[1] === "^" ? prec : prec + 1);
        left = fn(left, right);
      }
    }
    function ternary() {
      const cond = binary(1);
      if (!isOp(peek(), "?")) return cond;
      take();
      const a = ternary();
      if (!isOp(take(), ":")) throw new Error("missing : in ?:");
      const b = ternary();
      return truthy(cond) ? a : b;
    }
    const v = ternary();
    if (i < toks.length) throw new Error("unexpected " + toks[i][1]);
    return v;
  }

  // Names a formula reads (data points like local.cpu, globals, "value").
  function names(src) {
    const out = new Set();
    let toks;
    try {
      toks = tokens(String(src));
    } catch (e) {
      return out;
    }
    toks.forEach((t, k) => {
      if (t[0] === "name" && !(toks[k + 1] && toks[k + 1][0] === "op" && toks[k + 1][1] === "(") && t[1].toLowerCase() !== "pi") out.add(t[1]);
    });
    return out;
  }

  window.RD_FORMULA = { evaluate, names };
})();
