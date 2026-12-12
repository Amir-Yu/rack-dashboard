"""
Central configuration. Everything here is either a fixed path relative to
this project, or an environment variable so the same code runs on the Pi
and on a dev machine without editing source.
"""
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

# Overridable so a second, throwaway instance can run next to the real
# one (e.g. to test login without touching the real admin account).
DATA_DIR = Path(os.environ.get("RACKDASH_DATA_DIR", BASE_DIR / "data"))
SCREENS_DIR = Path(os.environ.get("RACKDASH_SCREENS_DIR", BASE_DIR / "screens"))
BACKGROUNDS_DIR = Path(os.environ.get("RACKDASH_BACKGROUNDS_DIR", BASE_DIR / "backgrounds"))
# Imported widget skins (Rainmeter suites etc.), one folder per package.
SKINS_DIR = Path(os.environ.get("RACKDASH_SKINS_DIR", BASE_DIR / "skins"))
DB_PATH = DATA_DIR / "dashboard.db"
# Signs login session cookies. Generated on first start, mode 0600.
SECRET_PATH = DATA_DIR / "secret.key"
# Starter layouts offered when creating a layout screen. Read-only; a
# screen gets its own copy, so editing a screen never changes a preset.
PRESETS_DIR = BASE_DIR / "runtime" / "presets"
DEFAULT_PRESET = "main-stats"

SCREENS_DIR.mkdir(parents=True, exist_ok=True)
BACKGROUNDS_DIR.mkdir(parents=True, exist_ok=True)
SKINS_DIR.mkdir(parents=True, exist_ok=True)
DATA_DIR.mkdir(parents=True, exist_ok=True)

# --- Fan / GPIO ---
# No fan is fitted yet. While disabled, the fan loop still tracks CPU temp
# and the duty it *would* apply, but never claims the PWM pin.
FAN_ENABLED = os.environ.get("FAN_ENABLED", "0").lower() in ("1", "true", "yes")
# BCM numbering. 18 is a hardware PWM pin on the Pi 2 - keep it reserved
# even while the fan is disabled, so nothing else gets wired to it.
FAN_PWM_PIN = int(os.environ.get("FAN_PWM_PIN", 18))
FAN_MIN_DUTY = float(os.environ.get("FAN_MIN_DUTY", 0.0))   # 0.0-1.0
FAN_MAX_DUTY = float(os.environ.get("FAN_MAX_DUTY", 1.0))
FAN_TEMP_LOW_C = float(os.environ.get("FAN_TEMP_LOW_C", 45.0))   # fan off/min below this
FAN_TEMP_HIGH_C = float(os.environ.get("FAN_TEMP_HIGH_C", 65.0))  # fan full above this
FAN_POLL_SECONDS = float(os.environ.get("FAN_POLL_SECONDS", 2.0))

# Pins already spoken for (fan + anything the touch panel/board itself uses).
# The generic GPIO router refuses to touch these.
RESERVED_GPIO_PINS = {FAN_PWM_PIN}

# --- Device agent auth ---
# Other machines pushing docker/health stats must send this as
# `Authorization: Bearer <token>`. scripts/install.sh generates a random
# one into /etc/rack-dashboard.env. With no token set (or a placeholder
# left in), the agent push endpoint refuses everything - there is no
# guessable default.
AGENT_SHARED_TOKEN = os.environ.get("AGENT_SHARED_TOKEN", "")
AGENT_TOKEN_MIN_LENGTH = 16
_PLACEHOLDER_TOKENS = {"change-me", "changeme", "replace_me_with_a_real_token"}

# --- Screen rotation ---
DEFAULT_ROTATE_SECONDS = int(os.environ.get("DEFAULT_ROTATE_SECONDS", 15))

# --- Display ---
# Used only when the panel size can't be detected (no EDID, no DRM) and
# no size is set in settings. The Wisecoco bar this project targets.
DEFAULT_DISPLAY_SIZE = (1280, 400)
