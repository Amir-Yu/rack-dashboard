from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import gpio_generic as gpio

router = APIRouter(prefix="/gpio", tags=["gpio"])


class WriteRequest(BaseModel):
    value: bool


@router.get("/{pin}")
def read(pin: int) -> dict:
    try:
        return {"pin": pin, "value": gpio.read_pin(pin)}
    except gpio.GpioError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/{pin}")
def write(pin: int, body: WriteRequest) -> dict:
    try:
        gpio.write_pin(pin, body.value)
        return {"pin": pin, "value": body.value}
    except gpio.GpioError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.delete("/{pin}")
def release(pin: int) -> dict:
    gpio.release_pin(pin)
    return {"pin": pin, "released": True}
