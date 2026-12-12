"""
Global values (docs/DESIGN-platform.md §12b item 5): one place for values
many widgets share.

- constant:  {"name": "accent", "value": "#4cc9f0"} - used in any widget
  field as {accent} and in formulas as accent.
- computed:  {"name": "disk_pct", "formula": "local.disk_used / local.disk_total * 100",
  "unit": "%"} - evaluated here every few seconds and recorded as the data
  point g.disk_pct (graphs, numbers, rules, placeholders).

Kept in the settings table as JSON. Formulas use api/formula.py (no eval).
"""
import asyncio
import json
import logging
import re
import time

import formula
from db import get_setting, set_setting
from timeseries import describe_hooks, recorder

log = logging.getLogger("globals")

NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
RESERVED = {"value", "pi", "abs", "min", "max", "round", "floor", "ceil", "clamp", "sqrt", "if", "local", "dev", "g"}
EVAL_SECONDS = 5
MAX_GLOBALS = 100

# name -> latest computed value (number or text); errors per name
computed_values: dict[str, float | str | None] = {}
computed_errors: dict[str, str] = {}


def load() -> list[dict]:
    try:
        items = json.loads(get_setting("globals") or "[]")
        return items if isinstance(items, list) else []
    except ValueError:
        return []


def validate(items: list[dict]) -> list[dict]:
    """Returns the cleaned list or raises ValueError with a user-facing message."""
    if len(items) > MAX_GLOBALS:
        raise ValueError(f"at most {MAX_GLOBALS} global values")
    seen = set()
    out = []
    for it in items:
        name = str(it.get("name", "")).strip()
        if not NAME_RE.match(name):
            raise ValueError(f"name {name!r}: lowercase letters, digits and _ only, starting with a letter (max 32)")
        if name in RESERVED:
            raise ValueError(f"name {name!r} is reserved")
        if name in seen:
            raise ValueError(f"name {name!r} is used twice")
        seen.add(name)
        clean = {"name": name}
        if it.get("formula") not in (None, ""):
            f = str(it["formula"]).strip()
            try:
                formula.check(f)
            except formula.FormulaError as exc:
                raise ValueError(f"{name}: {exc}")
            clean["formula"] = f
            if it.get("unit"):
                clean["unit"] = str(it["unit"])[:12]
        else:
            v = it.get("value", "")
            clean["value"] = v if isinstance(v, (int, float)) else str(v)[:200]
        if it.get("label"):
            clean["label"] = str(it["label"])[:60]
        out.append(clean)
    return out


def save(items: list[dict]) -> list[dict]:
    clean = validate(items)
    set_setting("globals", json.dumps(clean))
    # Forget computed values that are gone, so they stop appearing as data points.
    names = {i["name"] for i in clean if "formula" in i}
    for gone in [n for n in computed_values if n not in names]:
        computed_values.pop(gone, None)
        computed_errors.pop(gone, None)
        recorder.forget(f"g.{gone}")
    evaluate_all()
    return clean


def constants() -> dict[str, float | str]:
    return {i["name"]: i["value"] for i in load() if "value" in i}


def evaluate_all(now: float | None = None) -> None:
    """Computed values in list order - one may use those above it."""
    now = now or time.time()
    items = load()
    consts = {i["name"]: i["value"] for i in items if "value" in i}
    done: dict[str, float | str | None] = {}

    def lookup(name):
        if name in done:
            return done[name]
        if name in consts:
            v = consts[name]
            try:
                return float(v)
            except (TypeError, ValueError):
                return v
        latest = recorder.latest_values([name])[name]
        if latest is not None:
            return latest
        from routers import stats  # text data points (host name, IP...)
        if name in stats.local_text:
            return stats.local_text[name]
        from sources import engine
        p = engine.points.get(name)
        return p["value"] if p else None

    for it in items:
        if "formula" not in it:
            continue
        name = it["name"]
        try:
            v = formula.evaluate(it["formula"], lookup)
            computed_errors.pop(name, None)
        except (formula.FormulaError, ArithmeticError, OverflowError) as exc:
            computed_errors[name] = str(exc)
            v = None
        done[name] = v
        computed_values[name] = v
        if isinstance(v, (int, float)) and v == v and abs(v) != float("inf"):
            recorder.record(f"g.{name}", now, v)


def _describe(series: str):
    if not series.startswith("g."):
        return None
    name = series[2:]
    for it in load():
        if it["name"] == name:
            return {"label": it.get("label") or name, "unit": it.get("unit", "")}
    return None


describe_hooks.append(_describe)


async def run_loop() -> None:
    while True:
        try:
            await asyncio.to_thread(evaluate_all)
        except Exception:
            log.exception("global values evaluation failed")
        await asyncio.sleep(EVAL_SECONDS)
