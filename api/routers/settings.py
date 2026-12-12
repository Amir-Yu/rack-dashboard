"""
User-editable settings, stored in the `settings` table. Only keys listed
in Settings are accepted, each with its own bounds, so the table can't
fill up with junk from a typo'd client.

PATCH semantics: a key left out is untouched; a key sent as null goes
back to its default (for display_width/height that means "auto-detect").
"""
import logging
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, StringConstraints, ValidationError

import brightness
import profiles
from config import DEFAULT_ROTATE_SECONDS
from db import delete_setting, get_setting, set_setting

router = APIRouter(prefix="/settings", tags=["settings"])
log = logging.getLogger("settings")

Rotation = Literal[0, 90, 180, 270]
BrightnessMode = Literal["auto", "hardware", "software"]

# --- touch (docs/DESIGN-platform.md §11) --------------------------------
TouchEvent = Literal["tap", "long_press", "swipe_left", "swipe_right", "swipe_up", "swipe_down", "two_finger_tap"]
# Screen-level actions the player can run. Widget-level actions (range.next,
# media.next, ...) live in layout.json and are checked by the runtime.
ScreenAction = Annotated[str, StringConstraints(
    pattern=r"^(none|view\.next|view\.prev|view\.goto:[a-z0-9][a-z0-9-]{0,63}|rotation\.toggle|dim\.toggle|screen\.off)$")]
Anchor = Literal["top-left", "top-right", "bottom-left", "bottom-right", "left", "right", "top", "bottom"]


class HotZone(BaseModel):
    """An area that always does screen-level actions, even over widgets."""
    anchor: Anchor
    w_pct: float = Field(default=12, ge=3, le=50)    # % of the screen width
    h_pct: float = Field(default=30, ge=3, le=100)   # % of the screen height
    actions: dict[TouchEvent, ScreenAction] = Field(default_factory=dict)


class TouchConfig(BaseModel):
    long_press_ms: int = Field(default=600, ge=300, le=3000)
    dim_level: int = Field(default=20, ge=0, le=90)   # brightness % used by dim.toggle
    zones: list[HotZone] = Field(default_factory=list, max_length=12)
    gestures: dict[TouchEvent, ScreenAction] = Field(default_factory=dict)  # anywhere, if no widget claims it


# The owner's decided defaults (2026-09-30): 4 corners, swipes switch
# views, two-finger tap pauses.
DEFAULT_TOUCH = TouchConfig(
    zones=[
        HotZone(anchor="top-left", actions={"tap": "view.prev"}),
        HotZone(anchor="top-right", actions={"tap": "view.next"}),
        HotZone(anchor="bottom-left", actions={"long_press": "dim.toggle"}),
        HotZone(anchor="bottom-right", actions={"long_press": "screen.off"}),
    ],
    gestures={"swipe_left": "view.next", "swipe_right": "view.prev", "two_finger_tap": "rotation.toggle"},
)


def load_touch() -> TouchConfig:
    raw = get_setting("touch")
    if not raw:
        return DEFAULT_TOUCH
    try:
        return TouchConfig.model_validate_json(raw)
    except ValidationError as exc:
        log.warning("stored touch settings invalid, using defaults: %s", exc)
        return DEFAULT_TOUCH


class Settings(BaseModel):
    rotate_seconds: int = Field(ge=3, le=3600)
    # Panel size override; null = use what display.py detects.
    display_width: int | None = Field(default=None, ge=100, le=8192)
    display_height: int | None = Field(default=None, ge=100, le=8192)
    # Clockwise rotation of the dashboard on the panel, done in CSS (the
    # Pi 2's vc4 can't rotate 90/270 in hardware). 90/270 turn a tall
    # panel into a wide bar and vice versa. null = the display profile's
    # default rotation.
    display_rotation: Rotation | None = None
    # Hardware profiles (profiles/): "auto" = match, or a profile id.
    display_profile: str = "auto"
    board_profile: str = "auto"
    # 0-100 %. 0 = black. See brightness.py for how it's applied.
    display_brightness: int = Field(default=100, ge=0, le=100)
    # auto = DDC/CI hardware if the panel supports it, else software dimming.
    display_brightness_mode: BrightnessMode = "auto"
    touch: TouchConfig = DEFAULT_TOUCH


class SettingsPatch(BaseModel):
    touch: TouchConfig | None = None  # whole object; null = back to the defaults
    rotate_seconds: int | None = Field(default=None, ge=3, le=3600)
    display_width: int | None = Field(default=None, ge=100, le=8192)
    display_height: int | None = Field(default=None, ge=100, le=8192)
    display_rotation: Rotation | None = None
    display_profile: str | None = None
    board_profile: str | None = None
    display_brightness: int | None = Field(default=None, ge=0, le=100)
    display_brightness_mode: BrightnessMode | None = None


def _int(key: str) -> int | None:
    value = get_setting(key)
    return int(value) if value not in (None, "") else None


def _or(value, default):
    # Not `value or default`: 0 is a real brightness.
    return default if value is None else value


def load_settings() -> Settings:
    return Settings(
        rotate_seconds=_int("rotate_seconds") or DEFAULT_ROTATE_SECONDS,
        display_width=_int("display_width"),
        display_height=_int("display_height"),
        display_rotation=_int("display_rotation"),
        display_profile=get_setting("display_profile") or "auto",
        board_profile=get_setting("board_profile") or "auto",
        display_brightness=_or(_int("display_brightness"), 100),
        display_brightness_mode=get_setting("display_brightness_mode") or "auto",
        touch=load_touch(),
    )


@router.get("", response_model=Settings)
def get_settings() -> Settings:
    return load_settings()


@router.patch("", response_model=Settings)
def update_settings(body: SettingsPatch) -> Settings:
    fields = body.model_dump(exclude_unset=True)
    # A size override only makes sense as a pair.
    has_w, has_h = "display_width" in fields, "display_height" in fields
    if (has_w or has_h) and (
        has_w != has_h or (fields.get("display_width") is None) != (fields.get("display_height") is None)
    ):
        raise HTTPException(status_code=400, detail="set display_width and display_height together (or both null for auto)")
    for key, known in (("display_profile", profiles.DISPLAYS), ("board_profile", profiles.BOARDS)):
        value = fields.get(key)
        if value is not None and value != "auto" and value not in known:
            raise HTTPException(status_code=400, detail=f"{key}: unknown profile {value!r}; one of auto, {', '.join(known)}")
        if value == "auto":
            fields[key] = None  # stored as "not set" = match automatically
    for key, value in fields.items():
        if value is None:
            delete_setting(key)
        elif key == "touch":
            set_setting(key, body.touch.model_dump_json())
        else:
            set_setting(key, str(value))
    if "display_profile" in fields:
        # A pinned profile may carry a boot video mode for a panel without EDID.
        profiles.ensure_boot_video()
    if any(k in fields for k in ("display_width", "display_height", "display_rotation", "display_profile")):
        # Local import: screens -> effective_display -> settings would be circular at module load.
        from routers.screens import adapt_unedited_layouts
        adapt_unedited_layouts()
    saved = load_settings()
    if "display_brightness" in fields or "display_brightness_mode" in fields:
        # Hardware brightness is pushed to the panel here; software dimming
        # is applied by the player on its next /api/display poll (<= 5 s).
        state = brightness.state(saved.display_brightness, saved.display_brightness_mode)
        if state["method"] == "hardware":
            error = brightness.set_hardware(saved.display_brightness)
            if error:
                raise HTTPException(status_code=502, detail=f"saved, but the panel refused it: {error}")
    return saved
