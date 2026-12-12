"""UniFi Network official integration API (Network 9+, X-API-KEY) - see manifest.json.
Docs: on the console, UniFi Network > Settings > Control Plane > Integrations."""
import re
import urllib.parse

_prefix: dict[str, str] = {}   # base url -> API prefix that answered
MAX_DEVICE_STATS = 10
MAX_PAGES = 5
PAGE = 200


def _slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9_.-]+", "_", str(text).lower()).strip("_.-")
    return s[:40] or "x"


def poll(ctx) -> None:
    c = ctx.config
    base = c["url"].rstrip("/")
    headers = {"X-API-KEY": c["api_key"]}
    verify = bool(c.get("verify_tls", False))

    def get(path, **query):
        q = ("?" + urllib.parse.urlencode(query)) if query else ""
        return ctx.http_get_json(f"{base}{_prefix[base]}{path}{q}", headers=headers, verify_tls=verify)

    def all_pages(path):
        items, offset = [], 0
        for _ in range(MAX_PAGES):
            doc = get(path, offset=offset, limit=PAGE)
            batch = doc.get("data") or []
            items += batch
            offset += len(batch)
            if not batch or offset >= doc.get("totalCount", 0):
                break
        return items

    # Consoles serve it under /proxy/network, a self-hosted Network server at the root.
    if base not in _prefix:
        for p in ("/proxy/network/integration/v1", "/integration/v1"):
            _prefix[base] = p
            try:
                sites = get("/sites").get("data") or []
                break
            except ValueError as exc:
                if "HTTP 404" not in str(exc) or p == "/integration/v1":
                    del _prefix[base]
                    raise
    else:
        sites = get("/sites").get("data") or []
    if not sites:
        raise ValueError("the console reports no sites")
    want = (c.get("site") or "").strip().lower()
    site = next((s for s in sites if want and want in (str(s.get("name", "")).lower(), str(s.get("internalReference", "")).lower())), None)
    if want and not site:
        raise ValueError(f"site {c['site']!r} not found - sites: {', '.join(s.get('name', '?') for s in sites)}")
    site = site or sites[0]
    sid = site["id"]
    ctx.emit("site", site.get("name", ""), label="UniFi site")

    clients = all_pages(f"/sites/{sid}/clients")
    kinds = [str(cl.get("type", "")).upper() for cl in clients]
    ctx.emit("clients", len(clients), label="Clients")
    ctx.emit("clients_wired", kinds.count("WIRED"), label="Wired clients")
    ctx.emit("clients_wireless", kinds.count("WIRELESS"), label="Wireless clients")
    ctx.emit("clients_guest", sum(1 for cl in clients if (cl.get("access") or {}).get("type") == "GUEST"), label="Guest clients")

    devices = all_pages(f"/sites/{sid}/devices")
    online = [d for d in devices if str(d.get("state", "")).upper() == "ONLINE"]
    ctx.emit("devices", len(devices), label="UniFi devices")
    ctx.emit("devices_online", len(online), label="Devices online")
    ctx.emit("devices_offline", len(devices) - len(online), label="Devices offline")
    for d in devices:
        name = _slug(d.get("name") or d.get("macAddress") or d.get("id"))
        ctx.emit(f"device.{name}.state", str(d.get("state", "")).lower(), label=f"{d.get('name')} state")
    if c.get("device_stats", True):
        for d in online[:MAX_DEVICE_STATS]:
            name = _slug(d.get("name") or d.get("macAddress") or d.get("id"))
            try:
                st = get(f"/sites/{sid}/devices/{d['id']}/statistics/latest")
            except ValueError as exc:
                ctx.log.info("no statistics for %s: %s", name, exc)
                continue
            label = d.get("name") or name
            if st.get("cpuUtilizationPct") is not None:
                ctx.emit(f"device.{name}.cpu", st["cpuUtilizationPct"], "%", f"{label} CPU")
            if st.get("memoryUtilizationPct") is not None:
                ctx.emit(f"device.{name}.mem", st["memoryUtilizationPct"], "%", f"{label} memory")
            if st.get("uptimeSec") is not None:
                ctx.emit(f"device.{name}.uptime", st["uptimeSec"], "s", f"{label} uptime")
            up = st.get("uplink") or {}
            if up.get("rxRateBps") is not None:
                ctx.emit(f"device.{name}.rx", round(up["rxRateBps"]), "bps", f"{label} uplink download")
            if up.get("txRateBps") is not None:
                ctx.emit(f"device.{name}.tx", round(up["txRateBps"]), "bps", f"{label} uplink upload")
