"""
Detects the connected screen(s) from the kernel's DRM/KMS sysfs - no
extra packages, no root, no X11. Works the same whether Cog is running
or not.

For each connector under /sys/class/drm/card*-* (e.g. card1-HDMI-A-1):
- status / enabled          - is something plugged in, is it lit
- modes                     - every mode the panel advertises; the kernel
                              lists the preferred (native) one first
- edid                      - parsed for maker, model name, physical size
                              and the native timing (incl. refresh rate)

Plus, when present:
- /sys/class/graphics/fb0/virtual_size - the resolution the console
  framebuffer actually came up in, i.e. what's being driven right now
- /proc/cmdline video=...  - a forced mode/rotation, if one is set

This module only reports what the hardware says. What size the
dashboard is actually drawn at (settings override, rotation) is decided
in routers/effective_display.py on top of it.
"""
import re
from pathlib import Path

DRM_DIR = Path("/sys/class/drm")
FB0_SIZE = Path("/sys/class/graphics/fb0/virtual_size")
CMDLINE = Path("/proc/cmdline")

_MODE_RE = re.compile(r"^(\d+)x(\d+)")


def _read(path: Path) -> str | None:
    try:
        return path.read_text().strip()
    except OSError:
        return None


def _manufacturer(edid: bytes) -> str | None:
    # Three 5-bit letters packed big-endian into bytes 8-9 ('A' = 1).
    word = (edid[8] << 8) | edid[9]
    letters = [(word >> shift) & 0x1F for shift in (10, 5, 0)]
    if not all(1 <= v <= 26 for v in letters):
        return None  # unset/invalid ID - some cheap panels leave it zeroed ("___")
    return "".join(chr(v + ord("A") - 1) for v in letters)


def parse_edid(edid: bytes) -> dict | None:
    """Decodes the fields of a 128-byte EDID base block that matter here."""
    if len(edid) < 128 or edid[:8] != b"\x00\xff\xff\xff\xff\xff\xff\x00":
        return None
    out = {
        "manufacturer": _manufacturer(edid),
        "product_code": edid[10] | (edid[11] << 8),
        "checksum_ok": sum(edid[:128]) % 256 == 0,
        "physical_size_mm": None,
        "name": None,
        "serial": None,
        "native": None,
    }
    if edid[21] and edid[22]:
        out["physical_size_mm"] = [edid[21] * 10, edid[22] * 10]  # EDID stores cm

    for offset in (54, 72, 90, 108):
        d = edid[offset:offset + 18]
        pixel_clock = d[0] | (d[1] << 8)  # units of 10 kHz; 0 = text descriptor
        if pixel_clock:
            if out["native"] is not None:
                continue  # first detailed timing is the preferred one
            h_active = d[2] | ((d[4] & 0xF0) << 4)
            h_blank = d[3] | ((d[4] & 0x0F) << 8)
            v_active = d[5] | ((d[7] & 0xF0) << 4)
            v_blank = d[6] | ((d[7] & 0x0F) << 8)
            total = (h_active + h_blank) * (v_active + v_blank)
            out["native"] = {
                "width": h_active,
                "height": v_active,
                "refresh_hz": round(pixel_clock * 10_000 / total, 2) if total else None,
                "pixel_clock_mhz": pixel_clock / 100,
            }
            # Detailed timing carries the image size in mm too, and is
            # more precise than the cm figure above.
            w_mm = d[12] | ((d[14] & 0xF0) << 4)
            h_mm = d[13] | ((d[14] & 0x0F) << 8)
            if w_mm and h_mm:
                out["physical_size_mm"] = [w_mm, h_mm]
        elif d[3] in (0xFC, 0xFF):
            text = d[5:18].split(b"\n")[0].decode("ascii", "replace").strip()
            out["name" if d[3] == 0xFC else "serial"] = text or None
    return out


def _parse_mode(text: str) -> tuple[int, int] | None:
    m = _MODE_RE.match(text)
    return (int(m.group(1)), int(m.group(2))) if m else None


def _cmdline_video() -> dict[str, str]:
    """video=HDMI-A-1:1280x400@60,rotate=90 style overrides, keyed by connector."""
    out = {}
    for token in (_read(CMDLINE) or "").split():
        if token.startswith("video="):
            value = token[len("video="):]
            connector, _, spec = value.partition(":")
            if spec:
                out[connector] = spec
    return out


def _orientation(width: int, height: int) -> str:
    return "portrait" if height > width else "landscape"


def detect_displays() -> dict:
    """
    Returns {"available": bool, "connectors": [...], "framebuffer": ..., "primary": ...}.
    "available" is False off-Linux / without DRM (e.g. a dev machine),
    so callers can tell "no screen" apart from "can't tell".
    """
    if not DRM_DIR.is_dir():
        return {"available": False, "connectors": [], "framebuffer": None, "primary": None}

    overrides = _cmdline_video()
    connectors = []
    for conn in sorted(DRM_DIR.glob("card*-*")):
        status = _read(conn / "status")
        if status is None:
            continue  # not a connector (e.g. renderD128)
        name = conn.name.split("-", 1)[1]  # card1-HDMI-A-1 -> HDMI-A-1
        modes = [m for m in (_read(conn / "modes") or "").splitlines() if m]
        edid_bytes = None
        try:
            edid_bytes = (conn / "edid").read_bytes()
        except OSError:
            pass
        entry = {
            "connector": name,
            "status": status,  # connected / disconnected / unknown
            "enabled": _read(conn / "enabled") == "enabled",
            "modes": modes,
            "preferred_mode": modes[0] if modes else None,
            "edid": parse_edid(edid_bytes) if edid_bytes else None,
            "cmdline_override": overrides.get(name),
        }
        # With no EDID the kernel still lists modes, but they're its generic
        # fallbacks (1024x768, 800x600, ...), not the panel's - seen on the
        # real Wisecoco bar. So only trust a size that came from the panel.
        entry["edid_missing"] = status == "connected" and entry["edid"] is None
        size = None
        native = entry["edid"] and entry["edid"]["native"]
        if native:
            size = (native["width"], native["height"])
        elif modes and not entry["edid_missing"]:
            size = _parse_mode(modes[0])
        if size:
            entry["width"], entry["height"] = size
            entry["orientation"] = _orientation(*size)
        connectors.append(entry)

    framebuffer = None
    fb = _read(FB0_SIZE)
    if fb and "," in fb:
        w, h = (int(x) for x in fb.split(",")[:2])
        framebuffer = {"width": w, "height": h, "orientation": _orientation(w, h)}

    connected = [c for c in connectors if c["status"] == "connected"]
    primary = connected[0] if connected else None
    return {
        "available": True,
        "connectors": connectors,
        "framebuffer": framebuffer,
        "primary": _summary(primary, framebuffer) if primary else None,
    }


def _summary(conn: dict, framebuffer: dict | None) -> dict:
    """The one-glance answer: what's connected, and is the Pi driving it properly."""
    width, height = conn.get("width"), conn.get("height")
    edid = conn.get("edid") or {}
    native = edid.get("native") or {}
    notes = []
    if not (width and height):
        if conn.get("edid_missing"):
            running = f" (running at {framebuffer['width']}x{framebuffer['height']})" if framebuffer else ""
            notes.append(
                f"panel sent no EDID, so its native resolution is unknown and the kernel fell back to "
                f"generic modes{running}; force the real mode with video={conn['connector']}:<W>x<H>@60D "
                f"in /boot/firmware/cmdline.txt and set the size in the editor's display settings"
            )
        else:
            notes.append("no mode list or EDID - resolution unknown")
    # The console mode is fixed at boot; if it isn't the native one the
    # panel is being scaled or shows garbage (seen with a hot-swapped panel).
    elif framebuffer and (framebuffer["width"], framebuffer["height"]) != (width, height):
        notes.append(
            f"console is running at {framebuffer['width']}x{framebuffer['height']}, not the panel's native "
            f"{width}x{height} - reboot with the panel connected, or force it with video={conn['connector']}:{width}x{height}@60D"
        )
    return {
        "connector": conn["connector"],
        "width": width,
        "height": height,
        "running": {"width": framebuffer["width"], "height": framebuffer["height"]} if framebuffer else None,
        "edid_missing": conn.get("edid_missing", False),
        "refresh_hz": native.get("refresh_hz"),
        "orientation": conn.get("orientation"),
        "name": edid.get("name"),
        "manufacturer": edid.get("manufacturer"),
        "notes": notes,
    }
