"""
Time-series store behind the graph/number widgets.

Two tiers, per the agreed retention:
- fine:   5 s buckets for the last hour, in memory only (one ring per
          series). Lost on restart - acceptable for a "last hour" view,
          and it keeps SD-card writes off the hot path.
- coarse: 1 min averages in SQLite (metrics_1m), kept 7 days.

Everything enters through record(series, ts, value): the local sampler
(routers/stats.py) feeds the hub's own stats, and the device report
endpoint feeds numbers pulled out of agent payloads. Buckets are aligned
to wall-clock (floor(ts/step)*step), so series sampled independently
land on the same timestamps when a graph plots them together.

Series names are dotted strings: "local.cpu", "dev.<device_id>.load1",
"dev.<device_id>.ctr.<container>.cpu". describe() turns one into a
label + unit for the UI.
"""
import math
import threading
import time
from collections import deque

from db import get_conn

FINE_STEP = 5
FINE_KEEP_SECONDS = 3600
COARSE_STEP = 60
COARSE_KEEP_SECONDS = 7 * 24 * 3600
# Upper bound on points per series in a coarse query - a 7d range would
# otherwise return ~10k points per series, far more than a ~800px-wide
# graph on a Pi 2 can use.
MAX_POINTS = 1000

_LOCAL_META = {
    "local.cpu": ("Hub CPU", "%"),
    "local.temp": ("Hub temp", "°C"),
    "local.mem": ("Hub memory", "%"),
    "local.net_down": ("Hub net ↓", "bps"),
    "local.net_up": ("Hub net ↑", "bps"),
    "local.fan": ("Fan duty", "%"),
    "local.mem_used": ("Hub memory used", "B"),
    "local.mem_total": ("Hub memory total", "B"),
    "local.mem_free": ("Hub memory free", "B"),
    "local.disk_used": ("Hub disk used", "B"),
    "local.swap": ("Hub swap", "%"),
    "local.disk": ("Hub disk use", "%"),
    "local.disk_free": ("Hub disk free", "B"),
    "local.disk_total": ("Hub disk size", "B"),
    "local.uptime": ("Hub uptime", "s"),
    # local.cpu0..N: per core, see describe()
}


# Other modules can supply labels/units for their own keys (sources.py
# registers one for data-source points) without timeseries importing them.
describe_hooks: list = []


def describe(series: str) -> dict:
    for hook in describe_hooks:
        found = hook(series)
        if found:
            return found
    if series in _LOCAL_META:
        label, unit = _LOCAL_META[series]
        return {"label": label, "unit": unit}
    if series.startswith("local.cpu") and series[9:].isdigit():
        return {"label": f"Hub CPU core {int(series[9:]) + 1}", "unit": "%"}
    parts = series.split(".")
    if parts[0] == "dev" and len(parts) >= 3:
        device = parts[1]
        if parts[2] == "load1":
            return {"label": f"{device} load", "unit": ""}
        if parts[2] == "ctr" and len(parts) >= 5:
            container = ".".join(parts[3:-1])
            kind = parts[-1]
            return {"label": f"{device}/{container} {kind}", "unit": "%"}
    return {"label": series, "unit": ""}


class Recorder:
    def __init__(self):
        self._lock = threading.Lock()
        self._fine: dict[str, deque] = {}         # series -> deque[(ts, value)]
        self._open_fine: dict[str, list] = {}     # series -> [start, sum, count]
        self._open_coarse: dict[str, list] = {}
        self._pending_rows: list[tuple] = []      # closed coarse buckets not yet in SQLite
        self.latest: dict[str, tuple[float, float]] = {}  # series -> (ts, value)
        self._db_series: set[str] = set()
        self._db_series_at = 0.0

    # --- writing -----------------------------------------------------

    def record(self, series: str, ts: float, value) -> None:
        if value is None:
            return
        try:
            value = float(value)
        except (TypeError, ValueError):
            return
        if math.isnan(value) or math.isinf(value):
            return
        with self._lock:
            self.latest[series] = (ts, value)
            self._add(self._open_fine, series, ts, value, FINE_STEP, self._close_fine)
            self._add(self._open_coarse, series, ts, value, COARSE_STEP, self._close_coarse)

    def _add(self, open_map, series, ts, value, step, close) -> None:
        start = int(ts // step) * step
        bucket = open_map.get(series)
        if bucket is not None and start < bucket[0]:
            return  # late sample for an already-closed bucket - drop it
        if bucket is not None and start != bucket[0]:
            close(series, bucket)
            bucket = None
        if bucket is None:
            bucket = open_map[series] = [start, 0.0, 0]
        bucket[1] += value
        bucket[2] += 1

    def _close_fine(self, series, bucket) -> None:
        start, total, count = bucket
        ring = self._fine.setdefault(series, deque())
        ring.append((start, total / count))
        cutoff = start - FINE_KEEP_SECONDS
        while ring and ring[0][0] < cutoff:
            ring.popleft()

    def _close_coarse(self, series, bucket) -> None:
        start, total, count = bucket
        self._pending_rows.append((series, start, total / count))

    def close_stale(self, now: float) -> None:
        """
        A bucket normally closes when the next sample arrives. Series that
        stop reporting (device offline) would otherwise leave their last
        bucket open forever, so close anything whose window has passed.
        """
        with self._lock:
            for open_map, step, close in (
                (self._open_fine, FINE_STEP, self._close_fine),
                (self._open_coarse, COARSE_STEP, self._close_coarse),
            ):
                for series in [s for s, b in open_map.items() if b[0] + step <= now - step]:
                    close(series, open_map.pop(series))

    def flush_to_db(self) -> int:
        with self._lock:
            rows, self._pending_rows = self._pending_rows, []
        if not rows:
            return 0
        with get_conn() as conn:
            conn.executemany(
                "INSERT OR REPLACE INTO metrics_1m (series, ts, value) VALUES (?, ?, ?)", rows
            )
            conn.commit()
        return len(rows)

    def forget(self, prefix: str) -> None:
        """Drops in-memory data for every series starting with prefix (a deleted source)."""
        with self._lock:
            for store in (self.latest, self._fine, self._open_fine, self._open_coarse):
                for key in [k for k in store if k.startswith(prefix)]:
                    del store[key]
            self._db_series = {s for s in self._db_series if not s.startswith(prefix)}

    # --- reading -----------------------------------------------------

    def set_live(self, series: str, ts: float, value) -> None:
        """A current value without history (totals, uptime): live widgets
        see it, nothing is written to SQLite for it."""
        if value is None:
            return
        with self._lock:
            self.latest[series] = (ts, float(value))

    def latest_values(self, series: list[str]) -> dict[str, float | None]:
        with self._lock:
            return {s: (self.latest[s][1] if s in self.latest else None) for s in series}

    def query(self, series: list[str], seconds: int, now: float | None = None,
              max_points: int | None = None) -> dict:
        """
        Returns uPlot's aligned-columns shape:
            {"step": 5, "ts": [t0, t1, ...], "series": {"local.cpu": [v0, None, ...]}}
        Ranges up to an hour come from the in-memory 5 s rings; longer ones
        from SQLite, averaged into buckets so no series exceeds MAX_POINTS.

        max_points (the widget's width in px) averages further down to
        about one point per pixel: 720 raw 5 s CPU samples squeezed into
        ~300 px draw as a solid block of spikes (seen on a real tall
        panel), and every extra point is canvas work on a Pi 2.
        """
        now = now or time.time()
        since = now - seconds
        points: dict[str, dict[int, float]] = {s: {} for s in series}

        if seconds <= FINE_KEEP_SECONDS:
            step = FINE_STEP
            with self._lock:
                for s in series:
                    for ts, value in self._fine.get(s, ()):
                        if ts >= since:
                            points[s][ts] = value
            # The 5 s rings are memory-only, so after an API restart the
            # start of the window is missing; fill it from the 1-min rows.
            placeholders = ",".join("?" for _ in series)
            with get_conn() as conn:
                rows = conn.execute(
                    f"SELECT series, ts, value FROM metrics_1m WHERE series IN ({placeholders}) AND ts >= ?",
                    (*series, int(since)),
                ).fetchall()
            first_fine = {s: (min(points[s]) if points[s] else None) for s in series}
            for r in rows:
                start = first_fine[r["series"]]
                if start is None or r["ts"] + COARSE_STEP <= start:
                    points[r["series"]][r["ts"]] = r["value"]
        else:
            step = max(COARSE_STEP, math.ceil(seconds / MAX_POINTS / COARSE_STEP) * COARSE_STEP)
            placeholders = ",".join("?" for _ in series)
            with get_conn() as conn:
                rows = conn.execute(
                    f"""SELECT series, (ts / ?) * ? AS t, AVG(value) AS v
                        FROM metrics_1m
                        WHERE series IN ({placeholders}) AND ts >= ?
                        GROUP BY series, t""",
                    (step, step, *series, int(since)),
                ).fetchall()
            for r in rows:
                points[r["series"]][r["t"]] = r["v"]

        # Re-bucket to the widget's resolution. Buckets are aligned to
        # multiples of the new step, so series still share timestamps.
        span_buckets = max(1, math.ceil(seconds / step))
        if max_points and span_buckets > max_points:
            step = step * math.ceil(span_buckets / max_points)
            for s in series:
                sums: dict[int, list[float]] = {}
                for t, v in points[s].items():
                    acc = sums.setdefault(int(t // step) * step, [0.0, 0])
                    acc[0] += v
                    acc[1] += 1
                points[s] = {t: total / n for t, (total, n) in sums.items()}

        all_ts = sorted({t for per in points.values() for t in per})
        return {
            "step": step,
            "ts": all_ts,
            "series": {s: [points[s].get(t) for t in all_ts] for s in series},
        }

    def known_series(self) -> list[str]:
        # DISTINCT over a week of rows is a full scan on the Pi, so the DB
        # side is cached; series seen since startup come from `latest`.
        if time.time() - self._db_series_at > 300:
            with get_conn() as conn:
                self._db_series = {r["series"] for r in conn.execute("SELECT DISTINCT series FROM metrics_1m")}
            self._db_series_at = time.time()
        with self._lock:
            names = set(self.latest)
        return sorted(names | self._db_series)


recorder = Recorder()


def prune_metrics(now: float | None = None) -> None:
    """Drops coarse rows older than 7 days. Per-series so each DELETE uses the primary key."""
    cutoff = int((now or time.time()) - COARSE_KEEP_SECONDS)
    with get_conn() as conn:
        for (series,) in conn.execute("SELECT DISTINCT series FROM metrics_1m").fetchall():
            conn.execute("DELETE FROM metrics_1m WHERE series = ? AND ts < ?", (series, cutoff))
        conn.commit()


def _pct(text) -> float | None:
    # docker stats reports e.g. "12.34%"
    try:
        return float(str(text).strip().rstrip("%"))
    except ValueError:
        return None


def record_device_payload(device_id: str, ts: float, payload: dict) -> None:
    """Pulls the graphable numbers out of an agent report (see agent/device_agent.py)."""
    host = payload.get("host") or {}
    recorder.record(f"dev.{device_id}.load1", ts, host.get("load1"))
    for ctr in payload.get("docker_containers") or []:
        name = ctr.get("Name")
        if not name:
            continue
        recorder.record(f"dev.{device_id}.ctr.{name}.cpu", ts, _pct(ctr.get("CPUPerc")))
        recorder.record(f"dev.{device_id}.ctr.{name}.mem", ts, _pct(ctr.get("MemPerc")))
