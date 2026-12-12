"""
Restart the hub's own services from the admin UI, so a stuck kiosk or a
settings change doesn't need a Pi reboot.

The API runs as an unprivileged user; scripts/install.sh installs a
sudoers rule allowing that user exactly
    systemctl restart --no-block dashboard-kiosk.service
    systemctl restart --no-block api-server.service
and nothing else. Without the rule (not installed yet, or off-Pi) the
endpoints answer 503 with how to fix it rather than failing silently.

Like every other write, these endpoints need an admin login (see the
AuthGate in main.py); only the kiosk on localhost is exempt.
"""
import shutil
import subprocess
import time

from fastapi import APIRouter, BackgroundTasks, HTTPException

router = APIRouter(prefix="/system", tags=["system"])

SERVICES = {
    "kiosk": {"unit": "dashboard-kiosk.service", "label": "Screen (kiosk browser)"},
    "api": {"unit": "api-server.service", "label": "API server"},
}


def _status(unit: str) -> dict:
    if shutil.which("systemctl") is None:
        return {"available": False}
    out = subprocess.run(
        ["systemctl", "show", unit, "-p", "ActiveState", "-p", "SubState",
         "-p", "NRestarts", "-p", "ActiveEnterTimestampMonotonic"],
        capture_output=True, text=True, timeout=5,
    ).stdout
    props = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    since_us = int(props.get("ActiveEnterTimestampMonotonic") or 0)
    uptime = None
    if since_us:
        uptime = round(time.monotonic() - since_us / 1_000_000)
    return {
        "available": True,
        "active": props.get("ActiveState"),
        "sub_state": props.get("SubState"),
        "restarts": int(props["NRestarts"]) if props.get("NRestarts", "").isdigit() else None,
        "uptime_s": uptime if props.get("ActiveState") == "active" else None,
    }


def _restart(unit: str) -> None:
    # --no-block: queue the restart and return at once. For the API that
    # matters - systemd stops this very process, so the HTTP response has
    # to be out before that happens (it runs as a background task).
    subprocess.run(["sudo", "-n", "systemctl", "restart", "--no-block", unit],
                   capture_output=True, text=True, timeout=10, check=True)


def _can_restart(unit: str) -> str | None:
    """None if allowed, else why not. `sudo -n -l <cmd>` checks the rule without running it."""
    if shutil.which("systemctl") is None or shutil.which("sudo") is None:
        return "not running on the Pi (no systemctl/sudo)"
    check = subprocess.run(["sudo", "-n", "-l", "systemctl", "restart", "--no-block", unit],
                           capture_output=True, text=True, timeout=5)
    if check.returncode != 0:
        return "no sudoers rule for restarting this service - re-run scripts/install.sh on the Pi"
    return None


# --- whole-device power -------------------------------------------------
# Shutting down cleanly matters on an SD card: pulling the plug mid-write
# is how the boot partition ended up "not cleanly unmounted" (2026-09-27).
# Same narrow-sudoers approach as the service restarts (install.sh).

POWER = {
    "shutdown": ["systemctl", "poweroff", "--no-block"],
    "reboot": ["systemctl", "reboot", "--no-block"],
}


def _power_problem(action: str) -> str | None:
    if shutil.which("systemctl") is None or shutil.which("sudo") is None:
        return "not running on the device (no systemctl/sudo)"
    check = subprocess.run(["sudo", "-n", "-l", *POWER[action]], capture_output=True, text=True, timeout=5)
    if check.returncode != 0:
        return f"no sudoers rule for {action} - re-run scripts/install.sh on the device"
    return None


def _power(action: str) -> None:
    # Let the HTTP response get out first, and save what's only in memory
    # (latest data-source values, the last minute of graph history).
    time.sleep(2)
    try:
        from sources import engine
        from timeseries import recorder
        engine.flush()
        recorder.close_stale(time.time() + 3600)  # close open buckets so they get written
        recorder.flush_to_db()
    except Exception:
        pass
    subprocess.run(["sudo", "-n", *POWER[action]], capture_output=True, text=True, timeout=15)


@router.get("/power")
def power_status() -> dict:
    return {action: {"available": _power_problem(action) is None, "reason": _power_problem(action)}
            for action in POWER}


@router.post("/power/{action}")
def power(action: str, background: BackgroundTasks, confirm: bool = False) -> dict:
    if action not in POWER:
        raise HTTPException(status_code=404, detail="action must be 'shutdown' or 'reboot'")
    if not confirm:
        raise HTTPException(status_code=400, detail=f"pass ?confirm=true to really {action} the device")
    problem = _power_problem(action)
    if problem:
        raise HTTPException(status_code=503, detail=problem)
    background.add_task(_power, action)
    return {"ok": True, "action": action,
            "note": "shutting down - unplug when the green light stops blinking; plug back in to start"
                    if action == "shutdown" else "restarting - back in about 1-2 minutes"}


@router.get("/services")
def list_services() -> list[dict]:
    return [{"name": name, "unit": s["unit"], "label": s["label"], **_status(s["unit"])}
            for name, s in SERVICES.items()]


@router.post("/services/{name}/restart")
def restart_service(name: str, background: BackgroundTasks) -> dict:
    service = SERVICES.get(name)
    if service is None:
        raise HTTPException(status_code=404, detail=f"unknown service {name!r}; one of: {', '.join(SERVICES)}")
    problem = _can_restart(service["unit"])
    if problem:
        raise HTTPException(status_code=503, detail=problem)
    if name == "api":
        background.add_task(_restart, service["unit"])  # after the response is sent
        return {"ok": True, "restarting": name, "note": "the API will be back in ~15 s"}
    try:
        _restart(service["unit"])
    except subprocess.CalledProcessError as exc:
        raise HTTPException(status_code=500, detail=f"restart failed: {exc.stderr.strip() or exc}")
    return {"ok": True, "restarting": name}
