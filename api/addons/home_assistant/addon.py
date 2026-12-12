"""Home Assistant REST API - see manifest.json.
https://developers.home-assistant.io/docs/api/rest/"""
import fnmatch
import urllib.parse

MAX_ENTITIES = 100
SINGLE_FETCH_MAX = 10


def _patterns(config: dict) -> list[str]:
    return [p.strip().lower() for p in str(config.get("entities") or "").split(",") if p.strip()]


def validate(config: dict) -> list[str]:
    pats = _patterns(config)
    if not pats:
        return ["list at least one entity id (or a pattern like sensor.*)"]
    bad = [p for p in pats if "." not in p]
    return [f"'{p}' is not an entity id (domain.name, e.g. sensor.kitchen)" for p in bad]


def _number(state: str):
    try:
        f = float(state)
    except (TypeError, ValueError):
        return None
    return f if f == f and f not in (float("inf"), float("-inf")) else None


def poll(ctx) -> None:
    c = ctx.config
    base = c["url"].rstrip("/")
    headers = {"Authorization": f"Bearer {c['token']}"}
    verify = c.get("verify_tls", True)
    pats = _patterns(c)
    if all("*" not in p and "?" not in p for p in pats) and len(pats) <= SINGLE_FETCH_MAX:
        states = []
        for p in pats:
            try:
                states.append(ctx.http_get_json(f"{base}/api/states/{urllib.parse.quote(p)}", headers=headers, verify_tls=verify))
            except ValueError as exc:
                if "HTTP 404" not in str(exc):
                    raise
                ctx.log.info("entity %s not found in Home Assistant", p)
    else:
        states = [s for s in ctx.http_get_json(f"{base}/api/states", headers=headers, verify_tls=verify)
                  if any(fnmatch.fnmatchcase(s.get("entity_id", ""), p) for p in pats)]
    if not states:
        raise ValueError("no matching entities in Home Assistant - check the ids (Developer tools > States)")
    for s in states[:MAX_ENTITIES]:
        attrs = s.get("attributes") or {}
        state = s.get("state")
        num = _number(state)
        ctx.emit(s["entity_id"], num if num is not None else str(state),
                 attrs.get("unit_of_measurement") if num is not None else None,
                 attrs.get("friendly_name") or s["entity_id"])
