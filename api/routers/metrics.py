"""
Read side of the time-series store (timeseries.py) - what the layout
runtime's graph/number/gauge widgets and the editor's metric picker use.
"""
import asyncio
import json
import re

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import StreamingResponse

from routers import stats
from sources import engine
from timeseries import COARSE_KEEP_SECONDS, describe, recorder

router = APIRouter(prefix="/metrics", tags=["metrics"])

_RANGE_RE = re.compile(r"^(\d+)([smhd])$")
_UNIT_SECONDS = {"s": 1, "m": 60, "h": 3600, "d": 86400}


def parse_range(text: str) -> int:
    """'15m' / '1h' / '24h' / '7d' -> seconds."""
    m = _RANGE_RE.match(text.strip())
    if not m:
        raise HTTPException(status_code=400, detail=f"bad range {text!r}, expected e.g. 15m, 1h, 7d")
    seconds = int(m.group(1)) * _UNIT_SECONDS[m.group(2)]
    if not 0 < seconds <= COARSE_KEEP_SECONDS:
        raise HTTPException(status_code=400, detail="range must be between 1s and 7d")
    return seconds


@router.get("")
def catalog() -> list[dict]:
    """Every series with data (live or stored), with display label and unit."""
    latest = recorder.latest_values(recorder.known_series())
    out = [{"series": s, **describe(s), "value": v} for s, v in latest.items()]
    out += [{"series": s, "label": stats.LOCAL_TEXT_META.get(s, s), "unit": "", "value": v}
            for s, v in sorted(stats.local_text.items())]
    return out


@router.get("/query")
def query(series: list[str] = Query(...), range: str = "1h",
          points: int | None = Query(default=None, ge=10, le=4000)) -> dict:
    """points: max points per series (pass the graph's width in px)."""
    out = recorder.query(series, parse_range(range), max_points=points)
    out["meta"] = {s: describe(s) for s in series}
    return out


def _live_values(series: list[str]) -> dict:
    values = recorder.latest_values(series)
    # Text/bool data points (an IP, a hostname, a status) aren't in the
    # numeric recorder - take them from the source engine.
    for key, value in values.items():
        if value is None and key in engine.points:
            values[key] = engine.points[key]["value"]
        elif value is None and key in stats.local_text:
            values[key] = stats.local_text[key]
        elif value is None and key.startswith("g."):
            # A computed global with a text result (numbers are in the recorder).
            import globals_store
            values[key] = globals_store.computed_values.get(key[2:])
    return values


@router.get("/live")
async def live(series: list[str] = Query(...)):
    """SSE: {"series": value, ...} once a second for the requested series."""

    async def gen():
        while True:
            yield f"data: {json.dumps(_live_values(series))}\n\n"
            await asyncio.sleep(1.0)

    return StreamingResponse(gen(), media_type="text/event-stream")
