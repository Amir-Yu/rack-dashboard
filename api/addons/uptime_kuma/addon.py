"""Uptime Kuma - see manifest.json.

metrics mode:  GET /metrics (Prometheus text, Basic auth: empty user + API key)
status page:   GET /api/status-page/<slug> and /api/status-page/heartbeat/<slug>
                (public, no key)
"""
import re

MAX_MONITORS = 60
_LINE = re.compile(r'^(monitor_\w+)\{([^}]*)\}\s+(-?[0-9.eE+-]+|NaN)\s*$')
_LABEL = re.compile(r'(\w+)="((?:[^"\\]|\\.)*)"')


def _slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9_-]+", "_", str(text).lower()).strip("_-")
    return s[:40] or "x"


def validate(config: dict) -> list[str]:
    errors = []
    if config.get("mode", "metrics") == "metrics" and not config.get("api_key"):
        errors.append("api_key: needed in metrics mode (Uptime Kuma > Settings > API Keys)")
    if config.get("mode") == "status_page" and not config.get("slug"):
        errors.append("slug: needed in status-page mode")
    return errors


def _emit_summary(ctx, states: list[int]) -> None:
    ctx.emit("monitors", len(states), label="Monitors")
    ctx.emit("up", states.count(1), label="Up")
    ctx.emit("down", states.count(0), label="Down")
    ctx.emit("pending", states.count(2), label="Pending")
    ctx.emit("maintenance", states.count(3), label="In maintenance")
    ctx.emit("all_up", states.count(0) == 0 and bool(states), label="All up")


def _unique(used: set, name: str) -> str:
    base, n, key = _slug(name), 2, _slug(name)
    while key in used:
        key, n = f"{base}_{n}", n + 1
    used.add(key)
    return key


def _poll_metrics(ctx) -> None:
    c = ctx.config
    text = ctx.http(c["url"].rstrip("/") + "/metrics", accept="text/plain",
                    verify_tls=c.get("verify_tls", True), auth=("", c["api_key"])).decode("utf-8", "replace")
    monitors: dict[str, dict] = {}
    for line in text.splitlines():
        m = _LINE.match(line)
        if not m or m.group(3) == "NaN":
            continue
        labels = dict(_LABEL.findall(m.group(2)))
        name = labels.get("monitor_name")
        if not name:
            continue
        entry = monitors.setdefault(name, {})
        entry[m.group(1)] = float(m.group(3))
    if not monitors:
        raise ValueError("no monitor_* metrics found - is the API key right and is the address Uptime Kuma?")
    used: set = set()
    states = []
    for name in sorted(monitors)[:MAX_MONITORS]:
        e, key = monitors[name], _unique(used, name)
        if "monitor_status" in e:
            st = int(e["monitor_status"])
            states.append(st)
            ctx.emit(f"m.{key}.status", st, label=name)
        if "monitor_response_time" in e and e["monitor_response_time"] >= 0:
            ctx.emit(f"m.{key}.ping", round(e["monitor_response_time"]), "ms", f"{name} response")
        if "monitor_cert_days_remaining" in e:
            ctx.emit(f"m.{key}.cert_days", int(e["monitor_cert_days_remaining"]), "d", f"{name} certificate")
    _emit_summary(ctx, states)


def _poll_status_page(ctx) -> None:
    c = ctx.config
    base = c["url"].rstrip("/") + "/api/status-page/"
    slug = re.sub(r"[^A-Za-z0-9_-]", "", c["slug"])
    verify = c.get("verify_tls", True)
    page = ctx.http_get_json(base + slug, verify_tls=verify)
    beats = ctx.http_get_json(base + "heartbeat/" + slug, verify_tls=verify)
    heart, uptime = beats.get("heartbeatList", {}), beats.get("uptimeList", {})
    used: set = set()
    states = []
    for group in page.get("publicGroupList", []):
        for mon in group.get("monitorList", []):
            if len(states) >= MAX_MONITORS:
                break
            name, mid = mon.get("name", "?"), str(mon.get("id"))
            key = _unique(used, name)
            last = (heart.get(mid) or [None])[-1]
            if last:
                states.append(int(last.get("status", 2)))
                ctx.emit(f"m.{key}.status", int(last.get("status", 2)), label=name)
                if last.get("ping") is not None:
                    ctx.emit(f"m.{key}.ping", round(last["ping"]), "ms", f"{name} response")
            if f"{mid}_24" in uptime:
                ctx.emit(f"m.{key}.uptime", round(uptime[f"{mid}_24"] * 100, 2), "%", f"{name} uptime 24 h")
    if not states:
        raise ValueError("status page has no monitors (or the slug is wrong)")
    _emit_summary(ctx, states)


def poll(ctx) -> None:
    if ctx.config.get("mode", "metrics") == "status_page":
        _poll_status_page(ctx)
    else:
        _poll_metrics(ctx)
