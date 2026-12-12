"""
Screen brightness, two ways:

- hardware: DDC/CI over the HDMI cable (VCP feature 0x10) via `ddcutil`.
  Changes the actual backlight. Many cheap bar panels don't implement it -
  the 480x1920 ZeroMOD test panel answered "Invalid response" (2026-09-28);
  the Wisecoco bar is untested.
- software: the player lays a black overlay over the dashboard. Always
  works, but the backlight stays at full (no power saving, same black level).

Mode "auto" uses hardware when a probe succeeds, else software.

Access: the HDMI DDC bus is /dev/i2c-N (N from the DRM connector's `ddc`
link). install.sh loads i2c-dev at boot and adds a udev rule giving the
`i2c` group rw on it, so no sudo is needed here. Probing is slow (seconds
on an unsupported panel), so the result is cached.
"""
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

PROBE_CACHE_SECONDS = 300
_probe: dict = {"checked_at": 0.0}


def _ddc_bus() -> int | None:
    for link in sorted(Path("/sys/class/drm").glob("card*-HDMI-A-*/ddc")):
        name = Path(os.path.realpath(link)).name  # e.g. i2c-2
        if name.startswith("i2c-") and name[4:].isdigit():
            return int(name[4:])
    return None


def _run(args: list[str], timeout: int = 15) -> subprocess.CompletedProcess:
    return subprocess.run(["ddcutil", *args], capture_output=True, text=True, timeout=timeout)


def probe(force: bool = False) -> dict:
    """{"available": bool, "bus", "current", "max", "error"} - cached for PROBE_CACHE_SECONDS."""
    global _probe
    if not force and time.time() - _probe["checked_at"] < PROBE_CACHE_SECONDS:
        return dict(_probe)
    result = {"checked_at": time.time(), "available": False, "bus": None,
              "current": None, "max": None, "error": None}
    bus = _ddc_bus()
    result["bus"] = bus
    if shutil.which("ddcutil") is None:
        result["error"] = "ddcutil not installed (re-run scripts/install.sh)"
    elif bus is None:
        result["error"] = "no HDMI DDC bus found"
    elif not os.access(f"/dev/i2c-{bus}", os.R_OK | os.W_OK):
        result["error"] = f"no access to /dev/i2c-{bus} (i2c-dev not loaded, or user not in the i2c group)"
    else:
        try:
            out = _run(["--bus", str(bus), "--brief", "getvcp", "10"])
            # --brief: "VCP 10 C <current> <max>"
            m = re.search(r"VCP 10 C (\d+) (\d+)", out.stdout)
            if out.returncode == 0 and m and int(m.group(2)) > 0:
                result.update(available=True, current=int(m.group(1)), max=int(m.group(2)))
            else:
                last = (out.stdout + out.stderr).strip().splitlines()
                result["error"] = "panel doesn't support DDC/CI brightness" + (f" ({last[-1][:120]})" if last else "")
        except subprocess.TimeoutExpired:
            result["error"] = "DDC/CI probe timed out"
    _probe = result
    return dict(result)


def set_hardware(percent: int) -> str | None:
    """Sets the backlight via DDC/CI. Returns None on success, else the reason."""
    p = probe()
    if not p["available"]:
        return p["error"]
    value = round(max(0, min(100, percent)) / 100 * p["max"])
    try:
        out = _run(["--bus", str(p["bus"]), "--noverify", "setvcp", "10", str(value)])
    except subprocess.TimeoutExpired:
        return "DDC/CI set timed out"
    if out.returncode != 0:
        probe(force=True)  # the panel may have changed - re-check next time
        return (out.stderr or out.stdout).strip()[:200] or "ddcutil setvcp failed"
    _probe["current"] = value
    return None


def _profile_says_no() -> bool:
    import profiles  # local: profiles -> display; keep this module import-light
    return (profiles.active_display().get("brightness") or {}).get("hardware") is False


def state(level: int, mode: str) -> dict:
    """What the player and editor need: which method is in effect for this level/mode."""
    if mode == "software":
        p = {"available": False, "error": "software mode selected"}
    elif mode == "auto" and _profile_says_no():
        # Known from the display profile - don't probe (seconds per try).
        p = {"available": False, "error": "this screen doesn't support it (display profile)"}
    else:
        p = probe()
    method = "hardware" if (mode == "hardware" or mode == "auto") and p["available"] else "software"
    return {
        "level": level,
        "mode": mode,
        "method": method,
        "hardware_available": p["available"],
        "hardware_error": p.get("error"),
        # The player dims in software only when hardware isn't doing it.
        "overlay_opacity": round((100 - level) / 100, 3) if method == "software" else 0,
    }
