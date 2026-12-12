"""
The effective display: what size the dashboard should be drawn at, and
how it's rotated onto the physical panel. The player, the runtime's
layout editor and /api/health all read this, so there's one answer.

Panel size, first match wins:
  1. display_width/height in settings   (manual override)
  2. the panel's EDID native mode       (display.py)
  3. the display profile's native size  (profiles/displays, panel without EDID)
  4. the mode the Pi is driving now     (framebuffer)
  5. DEFAULT_DISPLAY_SIZE               (no display info at all, e.g. dev PC)

Then display_rotation (0/90/180/270, clockwise; unset = the profile's
default_rotation) is applied: 90/270 swap width and height, so a 480x1920
panel rotated 90 is a 1920x480 canvas.
"""
from fastapi import APIRouter

import brightness
import profiles
from config import DEFAULT_DISPLAY_SIZE
from display import detect_displays
from routers.settings import load_settings

router = APIRouter(prefix="/display", tags=["display"])


def orientation(width: int, height: int) -> str:
    return "portrait" if height > width else "landscape"


def effective_display(detected: dict | None = None) -> dict:
    settings = load_settings()
    detected = detected if detected is not None else detect_displays()
    primary = detected.get("primary") or {}
    profile = profiles.active_display(detected)
    pdisp = profile.get("display") or {}

    if settings.display_width and settings.display_height:
        size, source = (settings.display_width, settings.display_height), "setting"
    elif primary.get("width") and primary.get("height"):
        size, source = (primary["width"], primary["height"]), "edid"
    elif pdisp.get("native"):
        # Panel without EDID but with a (pinned) profile.
        size, source = tuple(pdisp["native"]), f"profile {profile['id']}"
    elif primary.get("running"):
        size, source = (primary["running"]["width"], primary["running"]["height"]), "current mode"
    else:
        size, source = DEFAULT_DISPLAY_SIZE, "default"

    # Unset = the profile's default rotation (e.g. a portrait panel meant as a bar).
    rotation = settings.display_rotation if settings.display_rotation is not None else int(pdisp.get("default_rotation") or 0)
    width, height = (size[1], size[0]) if rotation in (90, 270) else size
    return {
        # What the dashboard is laid out for - use this for layouts.
        "width": width,
        "height": height,
        "orientation": orientation(width, height),
        "rotation": rotation,
        # The physical panel, before rotation.
        "panel": {
            "width": size[0],
            "height": size[1],
            "source": source,
            "name": primary.get("name"),
            "connector": primary.get("connector"),
        },
        "profile": {"id": profile["id"], "name": profile["name"], "reason": profile["reason"]},
        # Touches starting this close (px) to a *physical* panel edge are
        # dropped by the player - only for a panel *model* known to report
        # phantom edge touches (profile touch.ignore_edges_px). None set yet:
        # the one case seen (2026-10) was a damaged unit, not the model.
        "touch_ignore": _touch_ignore(profile),
    }


def _touch_ignore(profile: dict) -> dict:
    raw = (profile.get("touch") or {}).get("ignore_edges_px") or {}
    out = {}
    for edge in ("top", "right", "bottom", "left"):
        try:
            px = int(raw.get(edge) or 0)
        except (TypeError, ValueError):
            continue
        if 0 < px <= 50:
            out[edge] = px
    return out


@router.get("")
def get_display() -> dict:
    # Brightness lives here (not in effective_display()) because its
    # hardware probe can take seconds - only this endpoint pays for it,
    # not startup or /api/health.
    s = load_settings()
    return {**effective_display(), "brightness": brightness.state(s.display_brightness, s.display_brightness_mode)}


@router.get("/profiles")
def get_profiles() -> dict:
    """Active board + display profile (and why), what's available, pins, pending boot change."""
    return profiles.overview()


@router.post("/brightness/probe")
def reprobe_brightness() -> dict:
    """Re-checks DDC/CI support now (e.g. after connecting a different panel)."""
    s = load_settings()
    probe = brightness.probe(force=True)
    # Report what the panel supports even when software mode is selected.
    return {**brightness.state(s.display_brightness, s.display_brightness_mode),
            "hardware_available": probe["available"], "hardware_error": probe["error"]}
