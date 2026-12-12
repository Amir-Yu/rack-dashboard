"""Webhook (receive data) - see manifest.json. Token and rate limit are enforced by sources.py."""
MAX_VALUES = 200


def _flatten(prefix: str, value, out: dict) -> None:
    if isinstance(value, dict):
        for k, v in value.items():
            _flatten(f"{prefix}.{k}" if prefix else str(k), v, out)
    elif isinstance(value, (int, float, str, bool)) or value is None:
        out[prefix] = value
    # lists are ignored: no stable name for their items


def on_push(ctx, payload: dict) -> None:
    body = payload.get("values") if isinstance(payload.get("values"), dict) else {
        k: v for k, v in payload.items() if k not in ("client", "units", "labels")}
    values: dict = {}
    _flatten("", body, values)
    if len(values) > MAX_VALUES:
        raise ValueError(f"too many values ({len(values)}); the limit is {MAX_VALUES} per post")
    units = payload.get("units") if isinstance(payload.get("units"), dict) else {}
    labels = payload.get("labels") if isinstance(payload.get("labels"), dict) else {}
    accept_new = ctx.config.get("accept_new", True)
    rejected = []
    for name, value in values.items():
        if not accept_new and not ctx.has_point(name):
            rejected.append(name)
            continue
        ctx.emit(name, value, unit=units.get(name), label=labels.get(name))
    if rejected:
        ctx.log.info("ignored new value names (accept_new is off): %s", ", ".join(rejected[:10]))
