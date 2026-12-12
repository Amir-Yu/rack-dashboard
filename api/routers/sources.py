"""
Data sources API (docs/DESIGN-platform.md §5-§7). Engine logic lives in
sources.py; this file is the HTTP surface.

Login (see main.py AuthGate): GET /api/sources* needs login from the LAN
(configs can hold private URLs); writes always do; /api/ingest/<slug>
uses the source's own bearer token instead.
"""
import asyncio
import json

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, Field

from db import get_setting, set_setting, delete_setting
from sources import SourceError, engine
from timeseries import describe, recorder

router = APIRouter(tags=["sources"])

MAX_INGEST_BYTES = 64 * 1024


def _err(exc: SourceError):
    return HTTPException(status_code=exc.status, detail=str(exc))


class SourceIn(BaseModel):
    addon: str
    slug: str = Field(min_length=1, max_length=32)
    name: str = Field(default="", max_length=64)
    config: dict = Field(default_factory=dict)
    interval_s: int | None = None
    enabled: bool = True


class SourcePatch(BaseModel):
    name: str | None = Field(default=None, max_length=64)
    config: dict | None = None
    interval_s: int | None = None
    enabled: bool | None = None


class BudgetPatch(BaseModel):
    # % of one core for all data sources together; null = the hardware default.
    cap_pct: float | None = Field(default=None, ge=0.1, le=400)


@router.get("/addons")
def list_addons() -> list[dict]:
    return [a.public() for a in engine.addons.values()]


@router.get("/sources")
def list_sources() -> list[dict]:
    return [engine.public(slug) for slug in sorted(engine.sources)]


@router.post("/sources")
def create_source(body: SourceIn) -> dict:
    try:
        source, token = engine.create(body.addon, body.slug, body.name, body.config, body.interval_s, body.enabled)
    except SourceError as exc:
        raise _err(exc)
    out = {"source": source}
    if token:
        out["token"] = token  # shown once; only its hash is stored
    return out


@router.get("/sources/{slug}")
def get_source(slug: str) -> dict:
    if slug not in engine.sources:
        raise HTTPException(status_code=404, detail=f"no source {slug!r}")
    return engine.public(slug)


@router.patch("/sources/{slug}")
def update_source(slug: str, body: SourcePatch) -> dict:
    try:
        return engine.update(slug, body.model_dump(exclude_unset=True))
    except SourceError as exc:
        raise _err(exc)


@router.delete("/sources/{slug}")
def delete_source(slug: str, confirm: bool = False) -> dict:
    if not confirm:
        raise HTTPException(status_code=400, detail="pass ?confirm=true to actually delete this source")
    try:
        engine.delete(slug)
    except SourceError as exc:
        raise _err(exc)
    return {"ok": True, "deleted": slug}


@router.post("/sources/{slug}/run")
async def run_source(slug: str) -> dict:
    """Runs a poll source now (the "Test" button) and reports what it produced."""
    try:
        return await asyncio.to_thread(engine.run_poll, slug)
    except SourceError as exc:
        raise _err(exc)


@router.post("/sources/{slug}/token")
def rotate_token(slug: str) -> dict:
    try:
        return {"token": engine.rotate_token(slug), "note": "the old token stops working now"}
    except SourceError as exc:
        raise _err(exc)


@router.get("/datapoints")
def list_datapoints() -> list[dict]:
    """Every value a widget can show: built-in (local.*, dev.*) and data sources."""
    out = {p["key"]: {**p, "builtin": False} for p in engine.all_points()}
    for key in recorder.known_series():
        # Only the hub's own stats and agent devices are built-in; anything
        # else the recorder still remembers belongs to a deleted source.
        if key not in out and (key.startswith("local.") or key.startswith("dev.")):
            meta = describe(key)
            value = recorder.latest_values([key])[key]
            source = "local" if key.startswith("local.") else ".".join(key.split(".")[:2])
            out[key] = {"key": key, "source": source, "type": "number", "label": meta["label"],
                        "unit": meta["unit"], "value": value, "updated_at": None, "builtin": True}
    from routers import stats  # local: stats imports timeseries, keep this module light at import
    for key, value in stats.local_text.items():
        out[key] = {"key": key, "source": "local", "type": "text", "label": stats.LOCAL_TEXT_META.get(key, key),
                    "unit": "", "value": value, "updated_at": None, "builtin": True}
    import globals_store  # computed global values are data points too: g.<name>
    for it in globals_store.load():
        if "formula" in it:
            v = globals_store.computed_values.get(it["name"])
            out["g." + it["name"]] = {"key": "g." + it["name"], "source": "globals",
                                      "type": "text" if isinstance(v, str) else "number",
                                      "label": it.get("label") or it["name"], "unit": it.get("unit", ""),
                                      "value": v, "updated_at": None, "builtin": True}
    return sorted(out.values(), key=lambda p: p["key"])


@router.get("/budget")
def get_budget() -> dict:
    return engine.budget()


@router.patch("/budget")
def set_budget(body: BudgetPatch) -> dict:
    if body.cap_pct is None:
        delete_setting("budget_cap_pct")
    else:
        set_setting("budget_cap_pct", str(body.cap_pct))
    return engine.budget()


@router.post("/ingest/{slug}")
async def ingest(slug: str, request: Request, authorization: str | None = Header(default=None)) -> dict:
    raw = await request.body()
    if len(raw) > MAX_INGEST_BYTES:
        raise HTTPException(status_code=413, detail=f"body over {MAX_INGEST_BYTES // 1024} KB")
    token = authorization[7:].strip() if authorization and authorization.lower().startswith("bearer ") else None
    try:
        payload = json.loads(raw or b"{}")
    except ValueError:
        raise HTTPException(status_code=400, detail="body is not JSON")
    try:
        result = await asyncio.to_thread(engine.ingest, slug, token, payload)
    except SourceError as exc:
        raise _err(exc)
    if not result["ok"]:
        raise HTTPException(status_code=422, detail=result["error"])
    return {"ok": True, "accepted": len(result["emitted"])}
