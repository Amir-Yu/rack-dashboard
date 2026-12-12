"""
Two data paths into this router, matching the hybrid poll/push model:

- PUSH: other machines run agent/device_agent.py, which POSTs here on a
  timer with a bearer token. This is the primary path for docker stats.
- The GET endpoints are what dashboard widgets read from - they never
  talk to other devices directly, only to this hub.

Active polling of devices that don't run the agent (routers, NAS, etc.)
is intentionally NOT in this file - that's a separate, simpler
ping/HTTP-check loop, since it doesn't need auth or a payload schema.
"""
import json
import time
from typing import Any

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

import hmac

from config import AGENT_SHARED_TOKEN, AGENT_TOKEN_MIN_LENGTH, _PLACEHOLDER_TOKENS
from db import get_conn, now
from timeseries import record_device_payload

router = APIRouter(prefix="/devices", tags=["devices"])


def _check_token(authorization: str | None) -> None:
    token = AGENT_SHARED_TOKEN
    if len(token) < AGENT_TOKEN_MIN_LENGTH or token.lower() in _PLACEHOLDER_TOKENS:
        raise HTTPException(status_code=503, detail="agent pushes are disabled: AGENT_SHARED_TOKEN is not set "
                            "(re-run scripts/install.sh, or see README > Security)")
    expected = f"Bearer {token}"
    if not hmac.compare_digest((authorization or "").encode(), expected.encode()):
        raise HTTPException(status_code=401, detail="invalid or missing agent token")


class DeviceReport(BaseModel):
    name: str
    payload: dict[str, Any]  # freeform: docker stats, health, whatever the agent sends


@router.post("/{device_id}/report")
def report(device_id: str, body: DeviceReport, authorization: str | None = Header(default=None)):
    _check_token(authorization)
    ts = now()
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO devices (id, name, last_seen, last_status)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                last_seen = excluded.last_seen,
                last_status = excluded.last_status
            """,
            (device_id, body.name, ts, json.dumps(body.payload)),
        )
        conn.execute(
            "INSERT INTO device_stats_history (device_id, ts, payload) VALUES (?, ?, ?)",
            (device_id, ts, json.dumps(body.payload)),
        )
        conn.commit()
    record_device_payload(device_id, ts, body.payload)
    return {"ok": True, "received_at": ts}


@router.get("")
def list_devices() -> list[dict]:
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM devices ORDER BY name").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["last_status"] = json.loads(d["last_status"]) if d["last_status"] else None
        d["stale"] = (time.time() - d["last_seen"]) > 60 if d["last_seen"] else True
        out.append(d)
    return out


@router.get("/{device_id}")
def get_device(device_id: str) -> dict:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="unknown device")
    d = dict(row)
    d["last_status"] = json.loads(d["last_status"]) if d["last_status"] else None
    return d


@router.get("/{device_id}/history")
def get_history(device_id: str, limit: int = 100) -> list[dict]:
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT ts, payload FROM device_stats_history WHERE device_id = ? ORDER BY ts DESC LIMIT ?",
            (device_id, limit),
        ).fetchall()
    return [{"ts": r["ts"], "payload": json.loads(r["payload"])} for r in rows]
