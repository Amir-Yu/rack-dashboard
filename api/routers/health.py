"""
Health of the hub: one call answers "is everything on this Pi working,
and if not, what?" - API, host, power, thermals, storage, the kiosk
service, the connected screen (see display.py), and the background
loops this process runs.

    GET /api/health       full report. 200 for ok/degraded, 503 for error.
    GET /api/health/live  cheap liveness ping - {"ok": true}, no probing.

`status` rolls everything up: "error" means the API can't do its job
(database unreachable); "degraded" means it runs but something needs
attention (listed in `problems`). `warnings` are worth knowing but
don't change the status (e.g. an under-voltage that happened earlier).

Sync endpoint on purpose: it shells out and hits SQLite, so FastAPI
runs it in the threadpool rather than blocking the event loop.
"""
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

import psutil
from fastapi import APIRouter
from fastapi.responses import JSONResponse

import auth
import profiles
from config import DB_PATH, FAN_ENABLED, SCREENS_DIR
from db import get_conn
from display import detect_displays
from gpio_fan import fan_state
from routers import stats
from routers.effective_display import effective_display

router = APIRouter(prefix="/health", tags=["health"])

STARTED_AT = time.time()

KIOSK_UNIT = "dashboard-kiosk.service"
SAMPLER_STALE_SECONDS = 10
DISK_FULL_PERCENT = 90
MEM_HIGH_PERCENT = 90
TEMP_HIGH_C = 80  # the Pi firmware starts throttling at 80-85°C

# Firmware throttle bits (same meaning as `vcgencmd get_throttled`).
_THROTTLE_NOW = {
    0: "under-voltage",
    1: "ARM frequency capped",
    2: "throttled",
    3: "soft temperature limit",
}
_THROTTLE_PAST = {
    16: "under-voltage",
    17: "ARM frequency capping",
    18: "throttling",
    19: "soft temperature limit",
}
_THROTTLE_SYSFS = (
    Path("/sys/devices/platform/soc/soc:firmware/get_throttled"),
    Path("/sys/devices/platform/soc:firmware/get_throttled"),
)


def _read(path: str | Path) -> str | None:
    try:
        return Path(path).read_text().strip()
    except OSError:
        return None


def _run(*cmd: str) -> str | None:
    if shutil.which(cmd[0]) is None:
        return None
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=3).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return None


def _os_name() -> str | None:
    for line in (_read("/etc/os-release") or "").splitlines():
        if line.startswith("PRETTY_NAME="):
            return line.split("=", 1)[1].strip('"')
    return platform.platform()


def _power() -> dict:
    raw = None
    for path in _THROTTLE_SYSFS:
        raw = _read(path)
        if raw:
            break
    if not raw:
        out = _run("vcgencmd", "get_throttled")  # "throttled=0x50000"
        raw = out.split("=", 1)[1] if out and "=" in out else None
    if not raw:
        return {"available": False}
    value = int(raw, 16)
    return {
        "available": True,
        "throttled_raw": hex(value),
        "now": [name for bit, name in _THROTTLE_NOW.items() if value & (1 << bit)],
        "since_boot": [name for bit, name in _THROTTLE_PAST.items() if value & (1 << bit)],
    }


def _kiosk() -> dict:
    out = _run("systemctl", "show", KIOSK_UNIT, "-p", "LoadState", "-p", "ActiveState",
               "-p", "SubState", "-p", "NRestarts")
    if out is None:
        return {"available": False}
    props = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    return {
        "available": True,
        "installed": props.get("LoadState") == "loaded",
        "active": props.get("ActiveState"),
        "sub_state": props.get("SubState"),
        # Climbing restarts = Cog crash-looping (bad flag, no DRM access, ...)
        "restarts": int(props["NRestarts"]) if props.get("NRestarts", "").isdigit() else None,
    }


def _database() -> dict:
    try:
        with get_conn() as conn:
            conn.execute("SELECT 1").fetchone()
            screens_total, screens_enabled = conn.execute(
                "SELECT COUNT(*), COALESCE(SUM(enabled), 0) FROM screens"
            ).fetchone()
            now = time.time()
            devices = [dict(r) for r in conn.execute("SELECT id, last_seen FROM devices")]
        stale = [d["id"] for d in devices if not d["last_seen"] or now - d["last_seen"] > 60]
        return {
            "ok": True,
            "size_bytes": DB_PATH.stat().st_size if DB_PATH.exists() else 0,
            "screens": {"total": screens_total, "enabled": screens_enabled},
            "devices": {"total": len(devices), "stale": stale},
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


@router.get("/live")
def live() -> dict:
    return {"ok": True}


@router.get("")
def health():
    now = time.time()
    problems: list[str] = []
    warnings: list[str] = []

    # --- host + resources
    vm = psutil.virtual_memory()
    disk = psutil.disk_usage(str(DB_PATH.parent))
    latest = stats._latest
    host = {
        "hostname": socket.gethostname(),
        "model": (_read("/proc/device-tree/model") or "").rstrip("\x00") or None,
        "os": _os_name(),
        "kernel": platform.release(),
        "arch": platform.machine(),
        "uptime_s": round(now - psutil.boot_time()),
        "load": list(os.getloadavg()) if hasattr(os, "getloadavg") else None,
    }
    resources = {
        "cpu_percent": latest.cpu_percent if latest else None,
        "temp_c": fan_state.temp_c if fan_state.temp_c >= 0 else None,
        "memory": {"total_mb": vm.total // 2**20, "available_mb": vm.available // 2**20, "percent": vm.percent},
        "swap_percent": psutil.swap_memory().percent,
        "disk": {"path": str(DB_PATH.parent), "total_gb": round(disk.total / 2**30, 1),
                 "free_gb": round(disk.free / 2**30, 1), "percent": disk.percent},
    }
    if resources["temp_c"] is not None and resources["temp_c"] >= TEMP_HIGH_C:
        problems.append(f"SoC at {resources['temp_c']:.1f}°C - at or past the throttling point")
    if disk.percent >= DISK_FULL_PERCENT:
        problems.append(f"disk {disk.percent:.0f}% full")
    if vm.percent >= MEM_HIGH_PERCENT:
        warnings.append(f"memory {vm.percent:.0f}% used")

    # --- power / throttling
    power = _power()
    if power.get("now"):
        problems.append("power/thermal limit active now: " + ", ".join(power["now"]))
    if power.get("since_boot"):
        warnings.append("since boot: " + ", ".join(power["since_boot"]) + " (check the PSU - the screen draws from it too)")

    # --- display
    display = detect_displays()
    primary = display.get("primary")
    if display["available"]:
        if primary is None:
            problems.append("no display connected")
        else:
            problems.extend(primary["notes"])
    display["effective"] = effective_display(display)
    eff = display["effective"]
    # Enabled layout screens designed for a different shape still render
    # (the grid stretches) but usually look wrong.
    mismatched = []
    for folder in sorted(SCREENS_DIR.iterdir()) if SCREENS_DIR.is_dir() else []:
        layout_file = folder / "layout.json"
        if not layout_file.is_file():
            continue
        try:
            size = json.loads(layout_file.read_text(encoding="utf-8")).get("size")
        except (OSError, ValueError):
            continue
        if size and (size.get("width"), size.get("height")) != (eff["width"], eff["height"]):
            mismatched.append(f"{folder.name} ({size.get('width')}x{size.get('height')})")
    if mismatched:
        warnings.append(
            f"layouts made for another display size than the current {eff['width']}x{eff['height']}: "
            + ", ".join(mismatched)
        )

    # --- kiosk service
    kiosk = _kiosk()
    if kiosk.get("available") and kiosk.get("installed") and kiosk.get("active") != "active":
        problems.append(f"kiosk service is {kiosk.get('active')} ({kiosk.get('sub_state')})")

    # --- this process's background loops
    sample_age = now - stats.last_sample_at if stats.last_sample_at else None
    loops = {"sampler_last_sample_age_s": round(sample_age, 1) if sample_age is not None else None}
    if sample_age is None or sample_age > SAMPLER_STALE_SECONDS:
        problems.append("stats sampler is not running - graphs and live values are frozen")

    fan = {"enabled": FAN_ENABLED, "hardware": fan_state.hardware, "duty": fan_state.duty,
           "manual": fan_state.manual_override is not None}

    # --- database
    database = _database()
    if not database["ok"]:
        problems.append("database unavailable: " + database["error"])
    elif database["devices"]["stale"]:
        warnings.append("devices not reporting: " + ", ".join(database["devices"]["stale"]))

    # --- hardware profiles (profiles/)
    board = profiles.active_board()
    dprof = profiles.active_display(display)
    notice = profiles.boot_notice()
    if notice:
        warnings.append(f"{notice['what']} - {notice['why']}. {notice['action']}")
    if dprof["id"] == "generic" and display.get("primary"):
        warnings.append(f"no display profile in use: {dprof['reason']}")

    # --- login
    admins = auth.user_count() if database["ok"] else None
    if admins == 0:
        warnings.append("no admin account yet - create one at /login/ with the setup code shown on the panel")

    status = "error" if not database["ok"] else ("degraded" if problems else "ok")
    body = {
        "status": status,
        "problems": problems,
        "warnings": warnings,
        "checked_at": now,
        "api": {"uptime_s": round(now - STARTED_AT), "pid": os.getpid(),
                "python": sys.version.split()[0]},
        "host": host,
        "resources": resources,
        "power": power,
        "display": display,
        "kiosk": kiosk,
        "loops": loops,
        "fan": fan,
        "database": database,
        "auth": {"admin_accounts": admins},
        "profiles": {"board": {k: board.get(k) for k in ("id", "name", "reason")},
                     "display": {k: dprof.get(k) for k in ("id", "name", "reason")},
                     "boot_notice": notice},
    }
    return JSONResponse(body, status_code=503 if status == "error" else 200)
