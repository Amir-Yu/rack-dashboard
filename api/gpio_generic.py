"""
Generic GPIO access for anything added later (buttons, LEDs, relays,
extra sensors) - separate from gpio_fan.py, which owns the fan pin
specifically. Both live in the same process so there is one owner of
GPIO overall, but this module refuses to touch RESERVED_GPIO_PINS so
a careless API call can't fight the fan loop for its pin.
"""
from config import RESERVED_GPIO_PINS

try:
    from gpiozero import DigitalInputDevice, DigitalOutputDevice

    _HAS_GPIO = True
except Exception:  # pragma: no cover
    _HAS_GPIO = False

# Pins claimed as outputs this session, so re-reading them as inputs
# (or vice versa) doesn't silently reconfigure hardware underneath you.
_active_outputs: dict[int, "DigitalOutputDevice"] = {}
_active_inputs: dict[int, "DigitalInputDevice"] = {}


class GpioError(Exception):
    pass


def _check_allowed(pin: int) -> None:
    if pin in RESERVED_GPIO_PINS:
        raise GpioError(f"GPIO {pin} is reserved (fan/system use) and cannot be used here")
    if not _HAS_GPIO:
        raise GpioError("gpiozero is unavailable on this host (not running on a Pi?)")


def write_pin(pin: int, value: bool) -> None:
    _check_allowed(pin)
    if pin in _active_inputs:
        raise GpioError(f"GPIO {pin} is currently configured as an input")
    try:
        dev = _active_outputs.get(pin)
        if dev is None:
            dev = DigitalOutputDevice(pin)
            _active_outputs[pin] = dev
        dev.value = value
    except GpioError:
        raise
    except Exception as exc:
        # Covers "no pin factory" (not actually on a Pi), pin already
        # claimed by something else, permissions, etc.
        raise GpioError(f"could not access GPIO {pin}: {exc}")


def read_pin(pin: int) -> bool:
    _check_allowed(pin)
    if pin in _active_outputs:
        raise GpioError(f"GPIO {pin} is currently configured as an output")
    try:
        dev = _active_inputs.get(pin)
        if dev is None:
            dev = DigitalInputDevice(pin)
            _active_inputs[pin] = dev
        return bool(dev.value)
    except GpioError:
        raise
    except Exception as exc:
        raise GpioError(f"could not access GPIO {pin}: {exc}")


def release_pin(pin: int) -> None:
    """Frees a pin so it can be re-claimed with a different direction."""
    for table in (_active_outputs, _active_inputs):
        dev = table.pop(pin, None)
        if dev is not None:
            dev.close()
