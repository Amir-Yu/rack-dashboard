"""Glances REST API (v4, falls back to v3) - see manifest.json.
https://glances.readthedocs.io/en/latest/api/restful.html"""
import re

_versions: dict[str, int] = {}   # base url -> API version that answered
MAX_EACH = 24                    # per group (disks, interfaces, sensors, containers)


def _slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9_.-]+", "_", str(text).lower()).strip("_.-")
    return s[:40] or "x"


def _mount(path: str) -> str:
    return "root" if path == "/" else _slug(path.replace("/", "_"))


def poll(ctx) -> None:
    c = ctx.config
    base = c["url"].rstrip("/")
    auth = (c["username"], c.get("password") or "") if c.get("username") else None
    verify = c.get("verify_tls", True)

    def get(plugin):
        return ctx.http_get_json(f"{base}/api/{_versions[base]}/{plugin}", verify_tls=verify, auth=auth)

    if base not in _versions:
        for v in (4, 3):
            _versions[base] = v
            try:
                cpu = get("cpu")
                break
            except ValueError as exc:
                if "HTTP 404" not in str(exc) or v == 3:
                    del _versions[base]
                    raise
    else:
        cpu = get("cpu")

    mem, swap, load = get("mem"), get("memswap"), get("load")
    ctx.emit("cpu", round(cpu.get("total", 0), 1), "%", "CPU")
    ctx.emit("mem", round(mem.get("percent", 0), 1), "%", "Memory")
    ctx.emit("mem_used", mem.get("used"), "B", "Memory used")
    ctx.emit("mem_total", mem.get("total"), "B", "Memory total")
    ctx.emit("swap", round(swap.get("percent", 0), 1), "%", "Swap")
    for k in ("min1", "min5", "min15"):
        if k in load:
            ctx.emit("load" + k[3:], round(load[k], 2), label=f"Load {k[3:]} min")
    try:
        up = get("uptime")
        ctx.emit("uptime", up if isinstance(up, str) else str(up), label="Uptime")
        system = get("system")
        ctx.emit("hostname", system.get("hostname", ""), label="Host name")
    except ValueError:
        pass  # optional plugins can be disabled in glances.conf

    if c.get("disks", True):
        for fs in (get("fs") or [])[:MAX_EACH]:
            ctx.emit(f"disk.{_mount(fs.get('mnt_point', '?'))}", round(fs.get("percent", 0), 1), "%",
                     f"Disk {fs.get('mnt_point')}")

    if c.get("network", True):
        for n in [n for n in (get("network") or []) if not str(n.get("interface_name", "")).startswith(("lo", "veth"))][:MAX_EACH]:
            name = _slug(n.get("interface_name", "?"))
            if "bytes_recv_rate_per_sec" in n:                      # v4
                rx, tx = n.get("bytes_recv_rate_per_sec"), n.get("bytes_sent_rate_per_sec")
            else:                                                     # v3: bytes since its last update
                dt = n.get("time_since_update") or 1
                rx, tx = (n.get("rx") or 0) / dt, (n.get("tx") or 0) / dt
            if rx is not None:
                ctx.emit(f"net.{name}.rx", round(rx * 8), "bps", f"{n.get('interface_name')} download")
                ctx.emit(f"net.{name}.tx", round((tx or 0) * 8), "bps", f"{n.get('interface_name')} upload")

    if c.get("sensors", True):
        try:
            sensors = get("sensors") or []
        except ValueError:
            sensors = []
        for s in [s for s in sensors if isinstance(s.get("value"), (int, float))][:MAX_EACH]:
            unit = s.get("unit") or ""
            unit = "°C" if unit == "C" else "°F" if unit == "F" else unit
            ctx.emit(f"sensor.{_slug(s.get('label', '?'))}", s["value"], unit or None, s.get("label"))

    if c.get("containers"):
        try:
            boxes = get("containers") or []
        except ValueError:
            boxes = get("docker") or []                               # Glances < 3.4
            boxes = boxes.get("containers", []) if isinstance(boxes, dict) else boxes
        running = [b for b in boxes if str(b.get("status") or b.get("Status") or "").lower().startswith(("running", "up", "healthy"))]
        ctx.emit("containers_running", len(running), label="Containers running")
        ctx.emit("containers_total", len(boxes), label="Containers")
        for b in boxes[:MAX_EACH]:
            name = _slug(b.get("name") or b.get("Names", ["?"])[0])
            cpu_b = b.get("cpu_percent")
            if cpu_b is None:
                cpu_b = (b.get("cpu") or {}).get("total")
            mem_b = b.get("memory_usage")
            if mem_b is None:
                mem_b = (b.get("memory") or {}).get("usage")
            if cpu_b is not None:
                ctx.emit(f"container.{name}.cpu", round(cpu_b, 1), "%", f"{b.get('name')} CPU")
            if mem_b is not None:
                ctx.emit(f"container.{name}.mem", mem_b, "B", f"{b.get('name')} memory")
