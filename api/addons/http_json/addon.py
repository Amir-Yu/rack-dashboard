"""URL fetch (JSON) - see manifest.json."""
import re

_TOKEN_RE = re.compile(r"([^.\[\]]+)|\[(\d+)\]")
MAX_AUTO_FIELDS = 50


def validate(config: dict) -> list[str]:
    errors = []
    for i, f in enumerate(config.get("fields") or []):
        if not _TOKEN_RE.findall(f.get("path", "")):
            errors.append(f"value {i + 1}: path is empty or invalid")
    return errors


def extract(doc, path: str):
    """`rates.USD`, `data[0].price` -> value, or KeyError/IndexError/TypeError."""
    cur = doc
    for key, index in _TOKEN_RE.findall(path):
        if index:
            cur = cur[int(index)]
        else:
            cur = cur[key]
    return cur


def poll(ctx) -> None:
    doc = ctx.http_get_json(ctx.config["url"], headers=ctx.config.get("headers") or {})
    fields = ctx.config.get("fields") or []
    if fields:
        missing = []
        for f in fields:
            try:
                value = extract(doc, f["path"])
            except (KeyError, IndexError, TypeError):
                missing.append(f["path"])
                continue
            if isinstance(value, (dict, list)):
                missing.append(f"{f['path']} (is a {'list' if isinstance(value, list) else 'object'}, not a value)")
                continue
            ctx.emit(f["name"], value, unit=f.get("unit") or None, label=f.get("label") or None)
        if missing:
            # Values that were found are kept; the source shows the error.
            raise ValueError("not found in the response: " + ", ".join(missing))
        return
    # No fields configured: take the top-level scalars so the user can see
    # what the URL returns and pick from it.
    if not isinstance(doc, dict):
        raise ValueError("the response isn't a JSON object - add a value with a path like [0].price")
    taken = 0
    for key, value in doc.items():
        if isinstance(value, (int, float, str, bool)) and taken < MAX_AUTO_FIELDS:
            ctx.emit(key, value)
            taken += 1
