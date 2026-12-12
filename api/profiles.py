"""
Hardware profiles (docs/DESIGN-platform.md §11a): what we know about a
*model* of screen or board, kept in profiles/{displays,boards}/*.json.

Layering, highest first: per-install settings > the active profile >
live detection > the generic profile.

- Board: matched by /proc/device-tree/model (regex in the profile).
- Display: matched by the panel's EDID name (+ native size). Never by
  the touch controller's USB ID - the Wisecoco's U2HTS controller is a
  generic open-source firmware used by many panels.
- Either can be pinned in settings (display_profile / board_profile);
  "auto" means match.

Boot fix: if the active display profile has a boot_video mode and the
panel isn't sending EDID, the mode is written to the boot command line
via the root helper /usr/local/sbin/rackdash-bootcfg, and a notice is
kept until a restart applies it (shown on the System page and in
/api/health).
"""
import json
import logging
import re
import shutil
import subprocess
import time
from pathlib import Path

from config import BASE_DIR
from db import delete_setting, get_setting, set_setting

log = logging.getLogger("profiles")

PROFILES_DIR = BASE_DIR / "profiles"
BOOTCFG = "/usr/local/sbin/rackdash-bootcfg"
CMDLINE_FILES = (Path("/boot/firmware/cmdline.txt"), Path("/boot/cmdline.txt"))


def _load(kind: str) -> dict[str, dict]:
    out = {}
    for path in sorted((PROFILES_DIR / kind).glob("*.json")):
        try:
            p = json.loads(path.read_text(encoding="utf-8"))
            if p.get("id") != path.stem:
                raise ValueError("id must match the file name")
            out[p["id"]] = p
        except (ValueError, KeyError) as exc:
            log.error("profile %s NOT loaded: %s", path, exc)
    if "generic" not in out:
        out["generic"] = {"id": "generic", "name": "Generic", "kind": kind.rstrip("s"), "match": None, "notes": []}
    return out


DISPLAYS = _load("displays")
BOARDS = _load("boards")


def summary(p: dict) -> dict:
    return {k: p.get(k) for k in ("id", "name", "description", "verified", "unverified_note")}


# --------------------------------------------------------------- board

def board_model() -> str:
    try:
        return Path("/proc/device-tree/model").read_text().strip("\x00\n ")
    except OSError:
        return "unknown (not a Raspberry Pi)"


def active_board() -> dict:
    pin = get_setting("board_profile") or "auto"
    model = board_model()
    if pin != "auto" and pin in BOARDS:
        return {**BOARDS[pin], "reason": f"chosen in settings (the board reports: {model})", "pinned": True}
    for p in BOARDS.values():
        pattern = (p.get("match") or {}).get("model")
        if pattern and re.search(pattern, model):
            return {**p, "reason": f"matched by the board model: {model}", "pinned": False}
    return {**BOARDS["generic"], "reason": f"no profile for this board ({model})", "pinned": False}


# --------------------------------------------------------------- display

def active_display(detected: dict | None = None) -> dict:
    if detected is None:
        from display import detect_displays
        detected = detect_displays()
    primary = detected.get("primary") or {}
    pin = get_setting("display_profile") or "auto"
    if pin != "auto" and pin in DISPLAYS:
        return {**DISPLAYS[pin], "reason": "chosen in settings", "pinned": True}
    name = (primary.get("name") or "").strip()
    native = [primary.get("width"), primary.get("height")] if primary.get("width") else None
    for p in DISPLAYS.values():
        m = p.get("match") or {}
        if m.get("edid_name") and name.lower() == m["edid_name"].lower() and (not m.get("native") or not native or native == m["native"]):
            return {**p, "reason": f"matched by the panel's EDID name \"{name}\"", "pinned": False}
    if not detected.get("available"):
        why = "no display information on this machine"
    elif not primary:
        why = "no display connected"
    elif primary.get("edid_missing"):
        why = "the panel doesn't report its identity (no EDID) - pick its profile on the System page"
    else:
        why = f"no profile for this panel (EDID name \"{name or '?'}\")"
    return {**DISPLAYS["generic"], "reason": why, "pinned": False}


# --------------------------------------------------------------- boot fix

def _cmdline_file() -> Path | None:
    return next((p for p in CMDLINE_FILES if p.exists()), None)


def boot_notice() -> dict | None:
    raw = get_setting("boot_notice")
    if not raw:
        return None
    notice = json.loads(raw)
    # Once the running kernel has the setting, the restart happened.
    try:
        running = Path("/proc/cmdline").read_text()
    except OSError:
        running = ""
    if notice.get("expect") and notice["expect"] in running.split():
        delete_setting("boot_notice")
        log.info("boot setting %s is active now", notice["expect"])
        return None
    # Replaced or removed since (another profile's mode, edited by hand):
    # nothing of this notice is waiting for a restart any more.
    cmd = _cmdline_file()
    if cmd is not None and notice.get("expect") not in cmd.read_text().split():
        delete_setting("boot_notice")
        return None
    return notice


def ensure_boot_video(detected: dict | None = None) -> dict | None:
    """
    Applies the active display profile's boot video mode when the panel
    doesn't report itself. Returns the notice if something was written.
    """
    if detected is None:
        from display import detect_displays
        detected = detect_displays()
    profile = active_display(detected)
    mode = (profile.get("display") or {}).get("boot_video")
    primary = detected.get("primary") or {}
    if not mode or not primary.get("edid_missing"):
        return None   # nothing to fix: the panel reports its own mode
    wanted = f"video={mode}"
    cmd = _cmdline_file()
    if cmd is None or wanted in cmd.read_text().split():
        return None   # not a Pi, or already set
    if shutil.which("sudo") is None:
        return None
    result = subprocess.run(["sudo", "-n", BOOTCFG, "set-video", mode], capture_output=True, text=True, timeout=15)
    if result.returncode != 0:
        log.error("couldn't set %s: %s", wanted, (result.stderr or result.stdout).strip())
        return None
    notice = {
        "what": f"Added {wanted} to the boot settings ({cmd})",
        "why": f"the panel isn't reporting its resolution; the \"{profile['name']}\" profile says it is {mode.split(':', 1)[1]}",
        "profile": profile["id"], "expect": wanted, "at": time.time(),
        "action": "Restart the device to apply it (System → Device → Restart device).",
    }
    set_setting("boot_notice", json.dumps(notice))
    log.warning("%s - %s. Restart to apply.", notice["what"], notice["why"])
    return notice


def overview(detected: dict | None = None) -> dict:
    if detected is None:
        from display import detect_displays
        detected = detect_displays()
    return {
        "board": active_board(),
        "display": active_display(detected),
        "available": {"boards": [summary(p) for p in BOARDS.values()],
                      "displays": [summary(p) for p in DISPLAYS.values()]},
        "pins": {"board": get_setting("board_profile") or "auto", "display": get_setting("display_profile") or "auto"},
        "boot_notice": boot_notice(),
    }
