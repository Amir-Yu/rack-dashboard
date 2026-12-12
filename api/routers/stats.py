"""
Stats about the hub Pi itself - the CPU/temp/network widgets pull from
here. A single /local endpoint (rather than one per metric) keeps this
to one HTTP round trip for a widget that shows several numbers, and one
SSE stream covers all of them for live updates without polling.

run_local_sampler() is the only thing that actually measures: net
throughput and cpu_percent(interval=None) are both "since the previous
call", so letting every HTTP request sample would skew them. Requests
just read the latest sample, and the sampler also feeds the graph
history in timeseries.py.
"""
import asyncio
import json
import logging
import time

import psutil
from fastapi import APIRouter
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from gpio_fan import fan_state
from timeseries import COARSE_STEP, recorder

router = APIRouter(prefix="/stats", tags=["stats"])
log = logging.getLogger("stats")

SAMPLE_SECONDS = 1.0

_last_net = psutil.net_io_counters()
_last_net_ts = time.time()


class LocalStats(BaseModel):
    cpu_percent: float
    temp_c: float
    mem_percent: float
    net_up_bps: float
    net_down_bps: float
    fan_duty: float
    fan_manual: bool


_latest: LocalStats | None = None
last_sample_at: float | None = None  # read by /api/health to spot a stalled sampler


def _collect() -> LocalStats:
    global _last_net, _last_net_ts

    cpu = psutil.cpu_percent(interval=None)

    net = psutil.net_io_counters()
    now = time.time()
    elapsed = max(now - _last_net_ts, 0.001)
    up_bps = (net.bytes_sent - _last_net.bytes_sent) * 8 / elapsed
    down_bps = (net.bytes_recv - _last_net.bytes_recv) * 8 / elapsed
    _last_net, _last_net_ts = net, now

    return LocalStats(
        cpu_percent=cpu,
        temp_c=fan_state.temp_c,
        mem_percent=psutil.virtual_memory().percent,
        net_up_bps=up_bps,
        net_down_bps=down_bps,
        fan_duty=fan_state.duty,
        fan_manual=fan_state.manual_override is not None,
    )


DISK_PATH = "/"

# Text facts about the hub (imported skins show them: Rainmeter SysInfo).
# Refreshed once a minute - they change rarely (IP after a DHCP renew).
local_text: dict[str, str] = {}
LOCAL_TEXT_META = {
    "local.hostname": "Hub name", "local.user": "Hub user", "local.os": "Hub OS", "local.ip": "Hub IP address",
}
_text_at = 0.0


def _refresh_text(now: float) -> None:
    global _text_at
    if now - _text_at < 60:
        return
    _text_at = now
    import getpass
    import socket
    local_text["local.hostname"] = socket.gethostname()
    try:
        local_text["local.user"] = getpass.getuser()
    except Exception:
        pass
    try:
        for line in open("/etc/os-release", encoding="utf-8"):
            if line.startswith("PRETTY_NAME="):
                local_text["local.os"] = line.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    for name, addrs in psutil.net_if_addrs().items():
        if name == "lo":
            continue
        ip = next((a.address for a in addrs if a.family == socket.AF_INET and not a.address.startswith("127.")), None)
        if ip:
            local_text["local.ip"] = ip
            break


def _record_extra(ts: float) -> None:
    """Details imported skins commonly show (Rainmeter's per-core CPU,
    memory in bytes, disk, uptime). Totals and uptime are live-only."""
    for i, pct in enumerate(psutil.cpu_percent(interval=None, percpu=True)):
        recorder.record(f"local.cpu{i}", ts, pct)
    vm = psutil.virtual_memory()
    recorder.set_live("local.mem_used", ts, vm.total - vm.available)
    recorder.set_live("local.mem_total", ts, vm.total)
    recorder.set_live("local.mem_free", ts, vm.available)
    recorder.record("local.swap", ts, psutil.swap_memory().percent)
    try:
        du = psutil.disk_usage(DISK_PATH)
        recorder.record("local.disk", ts, du.percent)
        recorder.set_live("local.disk_free", ts, du.free)
        recorder.set_live("local.disk_used", ts, du.used)
        recorder.set_live("local.disk_total", ts, du.total)
    except OSError:
        pass
    recorder.set_live("local.uptime", ts, ts - psutil.boot_time())
    _refresh_text(ts)


def _record(sample: LocalStats, ts: float) -> None:
    _record_extra(ts)
    recorder.record("local.cpu", ts, sample.cpu_percent)
    if sample.temp_c >= 0:  # -1 means no thermal zone (off-Pi)
        recorder.record("local.temp", ts, sample.temp_c)
    recorder.record("local.mem", ts, sample.mem_percent)
    recorder.record("local.net_down", ts, sample.net_down_bps)
    recorder.record("local.net_up", ts, sample.net_up_bps)
    recorder.record("local.fan", ts, sample.fan_duty * 100)


async def run_local_sampler() -> None:
    global _latest, last_sample_at
    last_flush = time.time()
    while True:
        try:
            now = time.time()
            _latest = _collect()
            _record(_latest, now)
            last_sample_at = now
            recorder.close_stale(now)
            if now - last_flush >= COARSE_STEP:
                await asyncio.to_thread(recorder.flush_to_db)
                last_flush = now
        except Exception:
            log.exception("local sample failed")
        await asyncio.sleep(SAMPLE_SECONDS)


def _current() -> LocalStats:
    return _latest if _latest is not None else _collect()


@router.get("/local", response_model=LocalStats)
def get_local_stats() -> LocalStats:
    return _current()


@router.get("/local/stream")
async def stream_local_stats():
    """
    Server-Sent Events stream - a dashboard widget can subscribe to this
    instead of polling /local on its own timer.
    """

    async def gen():
        while True:
            payload = _current().model_dump()
            yield f"data: {json.dumps(payload)}\n\n"
            await asyncio.sleep(1.0)

    return StreamingResponse(gen(), media_type="text/event-stream")


class FanOverride(BaseModel):
    duty: float | None  # 0.0-1.0, or null to return to automatic control


@router.post("/fan-override")
def set_fan_override(body: FanOverride) -> dict:
    if body.duty is not None and not (0.0 <= body.duty <= 1.0):
        return {"ok": False, "error": "duty must be between 0.0 and 1.0"}
    fan_state.manual_override = body.duty
    return {"ok": True, "manual": body.duty is not None}
