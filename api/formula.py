"""
Safe formulas for global values and widget rules (docs/DESIGN-platform.md
§12b items 3-5). The same language as runtime/formula.js:

    numbers 1.5, strings 'red' / "red", names local.cpu / cpu_hot / value,
    + - * / % ^, = != <> < > <= >=, && || !, cond ? a : b, ( ),
    abs min max round(x, n) floor ceil clamp(x, lo, hi) sqrt if(c, a, b)

A small hand-written parser - never Python's eval: a formula can read the
values it is given and compute, nothing else.
"""
import math
import re

_TOKEN = re.compile(
    r"\s*(?:(?P<num>\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)"
    r"|(?P<str>'[^']*'|\"[^\"]*\")"
    r"|(?P<name>[A-Za-z_][\w.]*)"
    r"|(?P<op>&&|\|\||<=|>=|!=|<>|[-+*/%^()?:,<>=!]))"
)

_FUNCS = {
    "abs": abs, "min": min, "max": max, "floor": math.floor, "ceil": math.ceil, "sqrt": math.sqrt,
    "round": lambda x, n=0: round(x, int(n)),
    "clamp": lambda x, lo, hi: max(lo, min(hi, x)),
    "if": lambda c, a, b: a if c else b,
}
_BIN = {
    "||": (1, lambda a, b: 1 if (a or b) else 0), "&&": (2, lambda a, b: 1 if (a and b) else 0),
    "=": (3, lambda a, b: 1 if a == b else 0), "!=": (3, lambda a, b: 1 if a != b else 0), "<>": (3, lambda a, b: 1 if a != b else 0),
    "<": (4, lambda a, b: 1 if a < b else 0), ">": (4, lambda a, b: 1 if a > b else 0),
    "<=": (4, lambda a, b: 1 if a <= b else 0), ">=": (4, lambda a, b: 1 if a >= b else 0),
    "+": (5, lambda a, b: (str(a) + str(b)) if isinstance(a, str) or isinstance(b, str) else a + b),
    "-": (5, lambda a, b: a - b),
    "*": (6, lambda a, b: a * b), "/": (6, lambda a, b: a / b if b else 0), "%": (6, lambda a, b: a % b if b else 0),
    "^": (8, lambda a, b: a ** b),
}
MAX_LEN = 500


class FormulaError(ValueError):
    pass


def _tokens(src: str) -> list[tuple[str, str]]:
    if len(src) > MAX_LEN:
        raise FormulaError(f"formula longer than {MAX_LEN} characters")
    out, pos = [], 0
    src = src.rstrip()
    while pos < len(src):
        m = _TOKEN.match(src, pos)
        if not m or m.end() == pos:
            raise FormulaError(f"can't read the formula near: {src[pos:pos + 12]!r}")
        kind = m.lastgroup
        out.append((kind, m.group(kind)))
        pos = m.end()
    return out


def evaluate(src: str, lookup) -> float | str:
    """lookup(name) -> value (number/str/None). Unknown names are 0."""
    toks = _tokens(str(src))
    i = 0

    def peek():
        return toks[i][1] if i < len(toks) else None

    def take():
        nonlocal i
        if i >= len(toks):
            raise FormulaError("the formula ends too early")
        i += 1
        return toks[i - 1]

    def primary():
        kind, t = take()
        if t == "(" and kind == "op":
            v = ternary()
            if take()[1] != ")":
                raise FormulaError("missing )")
            return v
        if kind == "op" and t == "-":
            return -_num(primary())
        if kind == "op" and t == "+":
            return _num(primary())
        if kind == "op" and t == "!":
            return 0 if primary() else 1
        if kind == "num":
            return float(t)
        if kind == "str":
            return t[1:-1]
        if kind == "name":
            low = t.lower()
            if peek() == "(" and low in _FUNCS:
                take()
                args = []
                if peek() != ")":
                    args.append(ternary())
                    while peek() == ",":
                        take()
                        args.append(ternary())
                if take()[1] != ")":
                    raise FormulaError(f"missing ) after {t}(")
                try:
                    return _FUNCS[low](*args)
                except (TypeError, ValueError) as exc:
                    raise FormulaError(f"{t}(): {exc}")
            if low == "pi":
                return math.pi
            v = lookup(t)
            return 0 if v is None else v
        raise FormulaError(f"unexpected {t!r}")

    def binary(min_prec):
        left = primary()
        while True:
            op = peek()
            if op not in _BIN or toks[i][0] != "op":
                return left
            prec, fn = _BIN[op]
            if prec < min_prec:
                return left
            take()
            right = binary(prec if op == "^" else prec + 1)
            try:
                left = fn(left, right)
            except TypeError:
                raise FormulaError(f"can't use {op!r} between {type(left).__name__} and {type(right).__name__}")

    def ternary():
        cond = binary(1)
        if peek() != "?":
            return cond
        take()
        a = ternary()
        if take()[1] != ":":
            raise FormulaError("missing : in ?:")
        b = ternary()
        return a if cond else b

    v = ternary()
    if i < len(toks):
        raise FormulaError(f"unexpected {toks[i][1]!r}")
    return v


def _num(v):
    if isinstance(v, str):
        try:
            return float(v)
        except ValueError:
            return 0
    return v


def names_in(src: str) -> set[str]:
    """Value names a formula reads (not functions)."""
    out = set()
    toks = _tokens(str(src))
    for n, (kind, t) in enumerate(toks):
        if kind == "name" and not (n + 1 < len(toks) and toks[n + 1][1] == "(") and t.lower() != "pi":
            out.add(t)
    return out


def check(src: str) -> None:
    """Raises FormulaError if the formula can't be parsed."""
    evaluate(src, lambda name: 0)
