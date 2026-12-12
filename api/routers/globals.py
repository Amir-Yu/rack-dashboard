"""
Global values (globals_store.py).

    GET /api/globals   every value: constants as they are, computed ones
                       with their current result (or the error)
    PUT /api/globals   {"items": [...]} replaces the whole list (login)
"""
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import globals_store

router = APIRouter(prefix="/globals", tags=["globals"])


class GlobalsBody(BaseModel):
    items: list[dict]


def _view() -> dict:
    items = []
    for it in globals_store.load():
        row = dict(it)
        if "formula" in it:
            row["current"] = globals_store.computed_values.get(it["name"])
            row["error"] = globals_store.computed_errors.get(it["name"])
            row["series"] = "g." + it["name"]
        items.append(row)
    return {"items": items}


@router.get("")
def get_globals() -> dict:
    return _view()


@router.put("")
def put_globals(body: GlobalsBody) -> dict:
    try:
        globals_store.save(body.items)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return _view()
