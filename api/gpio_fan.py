"""
Temperature-driven fan control.

Runs as a background asyncio task inside the same process as the API
(see main.py) - this is the one piece of the plan that owns GPIO
directly, so nothing else needs to fight it for the pin.

Importing gpiozero fails on a non-Pi machine (no /dev/gpiomem etc.), so
that import is guarded. Off-Pi, fan_state.duty just reports what it
WOULD be doing - useful for developing the API/UI without the hardware
attached.
"""
import asyncio
import logging

from config import (
    FAN_ENABLED,
    FAN_PWM_PIN,
    FAN_MIN_DUTY,
    FAN_MAX_DUTY,
    FAN_TEMP_LOW_C,
    FAN_TEMP_HIGH_C,
    FAN_POLL_SECONDS,
)

log = logging.getLogger("fan")

try:
    from gpiozero import PWMOutputDevice

    _HAS_GPIO = True
except Exception:  # pragma: no cover - expected on non-Pi dev machines
    _HAS_GPIO = False


def read_cpu_temp_c() -> float:
    """
    Reads SoC temperature via the standard Linux thermal zone. This works
    on any Pi without shelling out to vcgencmd.
    """
    try:
        with open("/sys/class/thermal/thermal_zone0/temp") as f:
            millidegrees = int(f.read().strip())
        return millidegrees / 1000.0
    except FileNotFoundError:
        return -1.0  # not running on a Pi / thermal zone missing


def _duty_for_temp(temp_c: float) -> float:
    """
    Linear ramp between FAN_TEMP_LOW_C (min duty) and FAN_TEMP_HIGH_C
    (max duty). Flat below/above those points. Swap this function out
    for a curve/hysteresis if the linear ramp hunts in practice.
    """
    if temp_c <= FAN_TEMP_LOW_C:
        return FAN_MIN_DUTY
    if temp_c >= FAN_TEMP_HIGH_C:
        return FAN_MAX_DUTY
    span = FAN_TEMP_HIGH_C - FAN_TEMP_LOW_C
    frac = (temp_c - FAN_TEMP_LOW_C) / span
    return FAN_MIN_DUTY + frac * (FAN_MAX_DUTY - FAN_MIN_DUTY)


class FanState:
    """Shared, in-memory last-known state - read by the /stats router."""

    def __init__(self):
        self.temp_c: float = -1.0
        self.duty: float = 0.0
        self.manual_override: float | None = None  # 0.0-1.0, or None for auto
        self.hardware: bool = False  # True only once the PWM pin is actually driven


fan_state = FanState()


async def run_fan_loop() -> None:
    device = None
    if not FAN_ENABLED:
        log.info("FAN_ENABLED is off - fan loop tracks temp only, GPIO %d untouched", FAN_PWM_PIN)
    elif _HAS_GPIO:
        try:
            device = PWMOutputDevice(FAN_PWM_PIN, frequency=25000)
        except Exception as exc:  # e.g. pin already claimed, permissions
            log.warning("GPIO init failed (%s) - running in simulation mode", exc)
            device = None
    else:
        log.info("gpiozero unavailable - running fan loop in simulation mode")
    fan_state.hardware = device is not None

    while True:
        temp = read_cpu_temp_c()
        fan_state.temp_c = temp

        if fan_state.manual_override is not None:
            duty = fan_state.manual_override
        else:
            duty = _duty_for_temp(temp) if temp >= 0 else FAN_MIN_DUTY

        fan_state.duty = duty
        if device is not None:
            device.value = duty

        await asyncio.sleep(FAN_POLL_SECONDS)
