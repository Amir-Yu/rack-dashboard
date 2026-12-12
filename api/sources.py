"""
Data sources: configured instances of add-ons (addons/), their data
points, scheduling, and the CPU budget. docs/DESIGN-platform.md §5-§7.

- A source has a slug (`gold`, `pc-office`) that prefixes its data
  points: `gold.xau_usd`, `pc-office.disk.c`.
- Poll sources run on a timer, push sources (webhooks) when a client
  POSTs to /api/ingest/<slug>. Either way the add-on's function runs in a
  worker thread, where its CPU time is measured with time.thread_time().
- Numbers go into timeseries.recorder (so graphs/sparklines work for
  every source); text/bool keep only their latest value. Latest values are
  also flushed to SQLite once a minute, so text values survive a restart.
- Budget: sources may use at most `cap` % of one CPU core in total
  (default per hardware, settings.budget_cap_pct overrides). Adding or
  enabling a source that doesn't fit is refused; running over the cap for
  5 minutes doubles the most expensive poll source's interval; 5 errors
  in a row back a source off. Built-in sampling (local.*, dev.*) is not
  counted - it's the base load the defaults were measured with.
"""
import asyncio
import hashlib
import hmac
import json
import logging
import re
import secrets
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from pathlib import Path

import addons
from db import get_conn, get_setting
from timeseries import recorder

log = logging.getLogger("sources")

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
NAME_RE = re.compile(r"^[a-z0-9_][a-z0-9_.-]{0,63}$")
RESERVED_SLUGS = {"local", "dev", "demo", "api", "admin", "all", "system"}
# What secret config values look like in API output. Plain ASCII on
# purpose: a client with a broken text encoding (PowerShell 5.1 sends "•"
# as "?") would otherwise send back something else and overwrite the secret.
MASK = "********"
MAX_TEXT = 500
MAX_FETCH_BYTES = 1_000_000
FETCH_TIMEOUT = 10
RUN_TIMEOUT = 30
MAX_BACKOFF_S = 3600
OVER_CAP_CHECKS = 5      # minutes over the cap before throttling


def hardware_profile() -> tuple[str, float]:
    """(board description, default budget cap in % of one core) from the board profile (profiles/boards/)."""
    import profiles
    board = profiles.active_board()
    return f"{profiles.board_model()} - profile {board['id']}", float(board.get("budget_cap_pct") or 100)


def _safe_url(url: str) -> str:
    """A URL for an error message - without its query (API keys live there)."""
    return url.split("?", 1)[0]


class SourceError(Exception):
    """Shown to the user as-is (bad config, over budget, bad token...)."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


# --------------------------------------------------------------- config

def _check_field(field: dict, value, path: str, errors: list):
    t = field.get("type", "text")
    if value is None or value == "" or value == [] or value == {}:
        if field.get("required"):
            errors.append(f"{path}: required")
        return field.get("default")
    if t in ("text", "url", "name", "select"):
        value = str(value).strip()
        if t == "url" and not re.match(r"^https?://", value):
            errors.append(f"{path}: must start with http:// or https://")
        if t == "name":
            value = value.lower()
            if not NAME_RE.match(value):
                errors.append(f"{path}: letters, digits, _ . - only")
        if t == "select" and value not in field.get("options", []):
            errors.append(f"{path}: must be one of {field.get('options')}")
        return value
    if t == "number":
        try:
            value = float(value)
        except (TypeError, ValueError):
            errors.append(f"{path}: must be a number")
            return None
        if "min" in field and value < field["min"] or "max" in field and value > field["max"]:
            errors.append(f"{path}: must be between {field.get('min')} and {field.get('max')}")
        return int(value) if value == int(value) else value
    if t == "bool":
        return bool(value)
    if t == "keyvalue":
        if not isinstance(value, dict):
            errors.append(f"{path}: must be name/value pairs")
            return {}
        return {str(k).strip(): str(v) for k, v in value.items() if str(k).strip()}
    if t == "list":
        if not isinstance(value, list):
            errors.append(f"{path}: must be a list")
            return []
        return [_clean_config(field.get("item", []), item if isinstance(item, dict) else {}, errors, f"{path} {i + 1}")
                for i, item in enumerate(value)]
    return value


def _clean_config(schema: list, config: dict, errors: list, prefix: str = "") -> dict:
    """Keeps only schema keys, coerces types, applies defaults, collects errors."""
    out = {}
    for field in schema:
        label = f"{prefix} {field.get('label', field['key'])}".strip()
        value = _check_field(field, config.get(field["key"]), label, errors)
        if value is not None:
            out[field["key"]] = value
    return out


def _mask(schema: list, config: dict) -> dict:
    out = dict(config)
    for field in schema:
        if field.get("secret") and out.get(field["key"]):
            v = out[field["key"]]
            out[field["key"]] = {k: MASK for k in v} if isinstance(v, dict) else MASK
    return out


def _unmask(schema: list, new: dict, old: dict) -> dict:
    """A secret sent back as the mask means "unchanged"."""
    out = dict(new)
    for field in schema:
        if not field.get("secret"):
            continue
        k = field["key"]
        v = out.get(k)
        if v == MASK:
            out[k] = old.get(k)
        elif isinstance(v, dict) and isinstance(old.get(k), dict):
            out[k] = {name: (old[k].get(name) if val == MASK else val) for name, val in v.items()}
    return out


# --------------------------------------------------------------- context

class SourceContext:
    """What an add-on's poll()/on_push() gets. Runs in a worker thread."""

    def __init__(self, engine: "Engine", src: dict):
        self._engine = engine
        self.slug = src["slug"]
        self.name = src["name"]
        self.config = src["config"]
        self.log = logging.getLogger(f"source.{self.slug}")
        self.emitted: list[str] = []

    def emit(self, name: str, value, unit: str | None = None, label: str | None = None) -> None:
        name = str(name).strip().lower().replace(" ", "_")
        if not NAME_RE.match(name):
            self.log.info("skipped value with invalid name %r", name)
            return
        self._engine.set_point(self.slug, name, value, unit, label)
        self.emitted.append(name)

    def has_point(self, name: str) -> bool:
        return f"{self.slug}.{name}" in self._engine.points

    def http(self, url: str, method: str = "GET", headers: dict | None = None, body=None,
             accept: str = "application/json", verify_tls: bool = True, auth: tuple | None = None) -> bytes:
        """
        One request, size- and time-limited. body: dict (sent as JSON) or
        bytes. verify_tls=False accepts a self-signed certificate - only for
        devices on the user's own network (UniFi consoles, Home Assistant),
        and only when the user ticked that box. auth: (user, password) Basic.
        """
        if not re.match(r"^https?://", url):
            raise ValueError("only http:// and https:// URLs")
        hdrs = {"User-Agent": "rack-dashboard/1 (+data source)", "Accept": accept, **(headers or {})}
        data = None
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode()
            hdrs.setdefault("Content-Type", "application/json")
        elif body is not None:
            data = body
        if auth:
            import base64
            hdrs["Authorization"] = "Basic " + base64.b64encode(f"{auth[0]}:{auth[1]}".encode()).decode()
        req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
        context = None
        if not verify_tls and url.startswith("https://"):
            import ssl
            context = ssl._create_unverified_context()
        try:
            with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT, context=context) as resp:
                out = resp.read(MAX_FETCH_BYTES + 1)
        except urllib.error.HTTPError as exc:
            hint = " (check the key/token)" if exc.code in (401, 403) else ""
            raise ValueError(f"HTTP {exc.code} {exc.reason} from {_safe_url(url)}{hint}") from None
        except urllib.error.URLError as exc:
            reason = exc.reason
            if "CERTIFICATE_VERIFY_FAILED" in str(reason):
                reason = "its certificate isn't trusted (self-signed?) - tick 'accept a self-signed certificate' if it's your own device"
            raise ValueError(f"can't reach {_safe_url(url)}: {reason}") from None
        if len(out) > MAX_FETCH_BYTES:
            raise ValueError(f"response bigger than {MAX_FETCH_BYTES // 1000} KB")
        return out

    def http_get_json(self, url: str, headers: dict | None = None, verify_tls: bool = True, auth: tuple | None = None):
        data = self.http(url, headers=headers, verify_tls=verify_tls, auth=auth)
        try:
            return json.loads(data)
        except ValueError:
            raise ValueError("response is not JSON") from None

    def http_get_text(self, url: str, headers: dict | None = None, accept: str = "*/*", verify_tls: bool = True) -> str:
        data = self.http(url, headers=headers, accept=accept, verify_tls=verify_tls)
        return data.decode("utf-8", errors="replace")


# --------------------------------------------------------------- engine

class Stats:
    def __init__(self):
        self.cpu_ms = deque(maxlen=20)       # per run
        self.wall_ms = deque(maxlen=20)
        self.push_times = deque(maxlen=200)  # timestamps, to measure a push source's rate
        self.errors_in_row = 0
        self.running = False
        self.next_due = 0.0
        self.last_push = 0.0
        # The first run after a start pays one-off costs (Python importing
        # the HTTP/SSL modules): measured 167 ms vs ~10 ms steady on a Pi 2.
        # Keep it out of the average the budget judges sources by.
        self.warmed_up = False

    def avg_cpu(self) -> float | None:
        return sum(self.cpu_ms) / len(self.cpu_ms) if self.cpu_ms else None


class Engine:
    def __init__(self):
        self.addons: dict[str, addons.Addon] = {}
        self.sources: dict[str, dict] = {}
        self.stats: dict[str, Stats] = {}
        self.points: dict[str, dict] = {}
        self._dirty: set[str] = set()
        self._lock = threading.Lock()
        self.over_cap_minutes = 0

    # Looked up live, not at import: it reads settings (the board profile
    # can be pinned), and the DB may not exist yet when this module loads.
    @property
    def model(self) -> str:
        return hardware_profile()[0]

    @property
    def default_cap(self) -> float:
        return hardware_profile()[1]

    # --- loading --------------------------------------------------------
    def load(self) -> None:
        self.addons = addons.load_all()
        with get_conn() as conn:
            for r in conn.execute("SELECT * FROM sources"):
                src = dict(r)
                src["config"] = json.loads(src.pop("config_json") or "{}")
                src["client"] = json.loads(src.pop("client_json") or "null")
                src["effective_interval"] = src["interval_s"]
                src["throttled"] = False
                self.sources[src["slug"]] = src
                self.stats[src["slug"]] = Stats()
            for r in conn.execute("SELECT * FROM data_points"):
                p = dict(r)
                self.points[p["key"]] = {
                    "key": p["key"], "source": p["source"], "type": p["type"], "label": p["label"], "unit": p["unit"],
                    "value": p["value_text"] if p["type"] == "text" else (bool(p["value_num"]) if p["type"] == "bool" else p["value_num"]),
                    "updated_at": p["updated_at"],
                }
        log.info("%d data source(s), %d stored data point(s)", len(self.sources), len(self.points))

    # --- data points ----------------------------------------------------
    def set_point(self, slug: str, name: str, value, unit, label) -> None:
        if value is None:
            return
        if isinstance(value, bool):
            kind = "bool"
        elif isinstance(value, (int, float)):
            kind = "number"
        else:
            kind, value = "text", str(value)[:MAX_TEXT]
        key = f"{slug}.{name}"
        now = time.time()
        with self._lock:
            old = self.points.get(key, {})
            self.points[key] = {"key": key, "source": slug, "type": kind,
                                "label": label or old.get("label"), "unit": unit or old.get("unit"),
                                "value": value, "updated_at": now}
            self._dirty.add(key)
        if kind == "number":
            recorder.record(key, now, value)

    def describe(self, key: str) -> dict | None:
        p = self.points.get(key)
        if not p:
            return None
        return {"label": p.get("label") or key, "unit": p.get("unit") or ""}

    def flush(self) -> None:
        with self._lock:
            keys, self._dirty = self._dirty, set()
            rows = [self.points[k] for k in keys if k in self.points]
        if not rows:
            return
        with get_conn() as conn:
            conn.executemany(
                """INSERT OR REPLACE INTO data_points (key, source, type, label, unit, value_num, value_text, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                [(p["key"], p["source"], p["type"], p["label"], p["unit"],
                  None if p["type"] == "text" else float(p["value"]), p["value"] if p["type"] == "text" else None,
                  p["updated_at"]) for p in rows])
            conn.commit()

    # --- budget ---------------------------------------------------------
    def cap(self) -> float:
        override = get_setting("budget_cap_pct")
        return float(override) if override else self.default_cap

    def runs_per_min(self, slug: str) -> float:
        src, st = self.sources[slug], self.stats[slug]
        if not src["enabled"]:
            return 0.0
        addon = self.addons.get(src["addon"])
        if addon and addon.kind == "push":
            recent = [t for t in st.push_times if t > time.time() - 600]
            return len(recent) / 10.0
        return 60.0 / max(1, src["effective_interval"] or 60)

    def cost_pct(self, slug: str, projected: bool = False) -> float:
        """% of one core. projected=True falls back to the manifest hint before any run was measured."""
        src, st = self.sources[slug], self.stats[slug]
        addon = self.addons.get(src["addon"])
        per_run = st.avg_cpu()
        if per_run is None:
            per_run = addon.cost_hint_ms if (projected and addon) else 0.0
        return per_run * self.runs_per_min(slug) / 600.0

    def budget(self) -> dict:
        per = {slug: round(self.cost_pct(slug), 3) for slug in self.sources}
        return {"model": self.model, "cap_pct": self.cap(), "default_cap_pct": self.default_cap,
                "used_pct": round(sum(per.values()), 3), "per_source": per,
                "note": "percent of ONE CPU core used by data sources (built-in stats not included)"}

    def _check_budget(self, slug: str) -> None:
        others = sum(self.cost_pct(s) for s in self.sources if s != slug)
        mine = self.cost_pct(slug, projected=True)
        if others + mine > self.cap():
            raise SourceError(
                f"over the CPU budget: this source would use about {mine:.2f}% of a core, others use "
                f"{others:.2f}%, the cap on this {self.model} is {self.cap():g}%. Use a longer interval, "
                "disable another source, or raise the cap under System.", status=409)

    # --- CRUD -----------------------------------------------------------
    def _addon(self, addon_id: str) -> addons.Addon:
        addon = self.addons.get(addon_id)
        if not addon:
            raise SourceError(f"unknown add-on {addon_id!r}")
        return addon

    def _validated(self, addon: addons.Addon, config: dict) -> dict:
        errors: list[str] = []
        clean = _clean_config(addon.manifest["config_schema"], config or {}, errors)
        validate = getattr(addon.module, "validate", None)
        if not errors and callable(validate):
            errors += validate(clean) or []
        if errors:
            raise SourceError("; ".join(errors))
        return clean

    def _interval(self, addon: addons.Addon, interval) -> int | None:
        if addon.kind == "push":
            return None
        interval = int(interval or addon.default_interval)
        if interval < addon.min_interval:
            raise SourceError(f"{addon.manifest['name']} can't run more often than every {addon.min_interval} s")
        return min(interval, 86400)

    def public(self, slug: str) -> dict:
        src = self.sources[slug]
        addon = self.addons.get(src["addon"])
        st = self.stats[slug]
        schema = addon.manifest["config_schema"] if addon else []
        return {
            "slug": slug, "name": src["name"], "addon": src["addon"],
            "addon_name": addon.manifest["name"] if addon else f"{src['addon']} (add-on missing!)",
            "kind": addon.kind if addon else None,
            "enabled": bool(src["enabled"]), "interval_s": src["interval_s"],
            "effective_interval_s": src["effective_interval"], "throttled": src["throttled"],
            "config": _mask(schema, src["config"]),
            "last_run_at": src["last_run_at"], "last_ok_at": src["last_ok_at"], "last_error": src["last_error"],
            "errors_in_row": st.errors_in_row, "client": src["client"],
            "cost_pct": round(self.cost_pct(slug), 3),
            "avg_cpu_ms": round(st.avg_cpu(), 2) if st.avg_cpu() is not None else None,
            "avg_wall_ms": round(sum(st.wall_ms) / len(st.wall_ms), 1) if st.wall_ms else None,
            "points": sorted(k for k, p in self.points.items() if p["source"] == slug),
            "ingest_path": f"/api/ingest/{slug}" if addon and addon.kind == "push" else None,
        }

    def _save(self, src: dict) -> None:
        with get_conn() as conn:
            conn.execute(
                """INSERT OR REPLACE INTO sources (slug, addon, name, config_json, enabled, interval_s, token_hash,
                   last_run_at, last_ok_at, last_error, client_json, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (src["slug"], src["addon"], src["name"], json.dumps(src["config"]), int(src["enabled"]),
                 src["interval_s"], src.get("token_hash"), src.get("last_run_at"), src.get("last_ok_at"),
                 src.get("last_error"), json.dumps(src.get("client")), src["created_at"], time.time()))
            conn.commit()

    def create(self, addon_id: str, slug: str, name: str, config: dict, interval_s=None, enabled=True) -> tuple[dict, str | None]:
        addon = self._addon(addon_id)
        slug = (slug or "").strip().lower()
        if not SLUG_RE.match(slug) or slug in RESERVED_SLUGS:
            raise SourceError("id: lowercase letters, digits and -, max 32, not one of " + ", ".join(sorted(RESERVED_SLUGS)))
        if slug in self.sources:
            raise SourceError(f"a source with id {slug!r} already exists", status=409)
        now = time.time()
        token = secrets.token_urlsafe(24) if addon.kind == "push" else None
        src = {"slug": slug, "addon": addon_id, "name": (name or slug).strip()[:64],
               "config": self._validated(addon, config), "enabled": bool(enabled),
               "interval_s": self._interval(addon, interval_s), "token_hash": _hash_token(token) if token else None,
               "last_run_at": None, "last_ok_at": None, "last_error": None, "client": None,
               "created_at": now, "throttled": False}
        src["effective_interval"] = src["interval_s"]
        self.sources[slug] = src
        self.stats[slug] = Stats()
        try:
            if enabled:
                self._check_budget(slug)
        except SourceError:
            del self.sources[slug], self.stats[slug]
            raise
        self._save(src)
        log.info("source %s (%s) created", slug, addon_id)
        return self.public(slug), token

    def update(self, slug: str, fields: dict) -> dict:
        src = self._get(slug)
        addon = self._addon(src["addon"])
        before = dict(src)
        if "name" in fields and fields["name"]:
            src["name"] = str(fields["name"]).strip()[:64]
        if "config" in fields and fields["config"] is not None:
            merged = _unmask(addon.manifest["config_schema"], fields["config"], src["config"])
            src["config"] = self._validated(addon, merged)
        if "interval_s" in fields and fields["interval_s"] is not None:
            src["interval_s"] = self._interval(addon, fields["interval_s"])
            src["effective_interval"], src["throttled"] = src["interval_s"], False
        if "enabled" in fields and fields["enabled"] is not None:
            src["enabled"] = bool(fields["enabled"])
        try:
            if src["enabled"]:
                self._check_budget(slug)
        except SourceError:
            self.sources[slug] = before
            raise
        self.stats[slug].next_due = 0  # run soon with the new settings
        self._save(src)
        return self.public(slug)

    def delete(self, slug: str) -> None:
        self._get(slug)
        with self._lock:
            for key in [k for k, p in self.points.items() if p["source"] == slug]:
                del self.points[key]
                self._dirty.discard(key)
        recorder.forget(slug + ".")  # live values + last hour; stored 1-min history ages out
        with get_conn() as conn:
            conn.execute("DELETE FROM sources WHERE slug = ?", (slug,))
            conn.execute("DELETE FROM data_points WHERE source = ?", (slug,))
            conn.commit()
        del self.sources[slug], self.stats[slug]
        log.info("source %s deleted (graph history of its values ages out after 7 days)", slug)

    def rotate_token(self, slug: str) -> str:
        src = self._get(slug)
        if self._addon(src["addon"]).kind != "push":
            raise SourceError("only push sources (webhooks) have a token")
        token = secrets.token_urlsafe(24)
        src["token_hash"] = _hash_token(token)
        self._save(src)
        return token

    def _get(self, slug: str) -> dict:
        if slug not in self.sources:
            raise SourceError(f"no source {slug!r}", status=404)
        return self.sources[slug]

    # --- running --------------------------------------------------------
    def _measured(self, slug: str, fn) -> dict:
        """Runs fn(ctx) in the calling (worker) thread, measuring its CPU and wall time."""
        src = self.sources[slug]
        ctx = SourceContext(self, src)
        st = self.stats[slug]
        t_cpu, t_wall = time.thread_time(), time.monotonic()
        error = None
        try:
            fn(ctx)
        except Exception as exc:  # the add-on's problem, shown on the source
            error = str(exc)[:300] or exc.__class__.__name__
        cpu_ms = (time.thread_time() - t_cpu) * 1000
        wall_ms = (time.monotonic() - t_wall) * 1000
        if st.warmed_up:
            st.cpu_ms.append(cpu_ms)
            st.wall_ms.append(wall_ms)
        st.warmed_up = True
        now = time.time()
        src["last_run_at"] = now
        if error:
            st.errors_in_row += 1
            src["last_error"] = error
            log.warning("source %s: %s", slug, error)
        else:
            st.errors_in_row = 0
            src["last_ok_at"], src["last_error"] = now, None
        return {"ok": error is None, "error": error, "emitted": ctx.emitted,
                "cpu_ms": round(cpu_ms, 2), "wall_ms": round(wall_ms, 1)}

    def run_poll(self, slug: str) -> dict:
        src = self._get(slug)
        addon = self._addon(src["addon"])
        if addon.kind != "poll":
            raise SourceError("this is a push source - it runs when a client posts to it")
        st = self.stats[slug]
        st.running = True
        try:
            result = self._measured(slug, addon.module.poll)
        finally:
            st.running = False
        # Error back-off: after 5 failures in a row, wait longer each time.
        backoff = src["interval_s"] * (2 ** max(0, st.errors_in_row - 4)) if st.errors_in_row >= 5 else src["effective_interval"]
        st.next_due = time.time() + min(backoff, MAX_BACKOFF_S)
        self._save(src)
        return result

    def ingest(self, slug: str, token: str | None, payload) -> dict:
        src = self.sources.get(slug)
        # Same answer for "no such source" and "wrong token": don't reveal which slugs exist.
        if not src or not token or not src.get("token_hash") or not hmac.compare_digest(src["token_hash"], _hash_token(token)):
            raise SourceError("invalid source or token", status=401)
        if not src["enabled"]:
            raise SourceError("this source is disabled", status=409)
        addon = self._addon(src["addon"])
        st = self.stats[slug]
        gap = float(src["config"].get("min_seconds_between", 5)) * (2 if src["throttled"] else 1)
        now = time.time()
        if now - st.last_push < gap:
            raise SourceError(f"too fast - at most one post every {gap:g} s", status=429)
        if not isinstance(payload, dict):
            raise SourceError("body must be a JSON object")
        st.last_push = now
        st.push_times.append(now)
        client_changed = False
        if isinstance(payload.get("client"), dict):
            client = {str(k)[:32]: str(v)[:64] for k, v in list(payload["client"].items())[:10]}
            client_changed = client != src.get("client")
            src["client"] = client
        result = self._measured(slug, lambda ctx: addon.module.on_push(ctx, payload))
        # Posts can come every few seconds: persist status at most once a
        # minute (or when the client changes) to spare the SD card.
        if client_changed or now - getattr(st, "last_saved", 0) > 60:
            st.last_saved = now
            self._save(src)
        return result

    async def scheduler(self) -> None:
        """Runs due poll sources (each in a worker thread, with a timeout); flushes points each minute."""
        last_flush = last_budget = time.time()
        while True:
            now = time.time()
            for slug, src in list(self.sources.items()):
                addon = self.addons.get(src["addon"])
                st = self.stats.get(slug)
                if not addon or addon.kind != "poll" or not src["enabled"] or st is None or st.running or now < st.next_due:
                    continue
                st.running = True
                st.next_due = now + (src["effective_interval"] or 60)
                asyncio.create_task(self._run_with_timeout(slug))
            if now - last_flush >= 60:
                await asyncio.to_thread(self.flush)
                last_flush = now
            if now - last_budget >= 60:
                self._enforce_budget()
                last_budget = now
            await asyncio.sleep(1)

    async def _run_with_timeout(self, slug: str) -> None:
        try:
            await asyncio.wait_for(asyncio.to_thread(self.run_poll, slug), RUN_TIMEOUT)
        except asyncio.TimeoutError:
            # The thread can't be killed; it finishes in the background. Count it as an error.
            src, st = self.sources.get(slug), self.stats.get(slug)
            if src and st:
                st.errors_in_row += 1
                src["last_error"] = f"took longer than {RUN_TIMEOUT} s"
                st.running = False
        except Exception:
            log.exception("source %s crashed the scheduler run", slug)
            if slug in self.stats:
                self.stats[slug].running = False

    def _enforce_budget(self) -> None:
        b = self.budget()
        if b["used_pct"] <= b["cap_pct"]:
            self.over_cap_minutes = 0
            # Well under the cap again: undo throttling.
            if b["used_pct"] < b["cap_pct"] * 0.5:
                for src in self.sources.values():
                    if src["throttled"]:
                        src["effective_interval"], src["throttled"] = src["interval_s"], False
            return
        self.over_cap_minutes += 1
        if self.over_cap_minutes < OVER_CAP_CHECKS:
            return
        self.over_cap_minutes = 0
        candidates = [s for s in self.sources.values() if s["enabled"] and s["effective_interval"]
                      and s["effective_interval"] < MAX_BACKOFF_S]
        pushers = [s for s in self.sources.values() if s["enabled"] and not s["effective_interval"]]
        worst = max(candidates + pushers, key=lambda s: self.cost_pct(s["slug"]), default=None)
        if worst is None:
            return
        if worst["effective_interval"]:
            worst["effective_interval"] = min(worst["effective_interval"] * 2, MAX_BACKOFF_S)
        worst["throttled"] = True  # push sources: their rate limit doubles (see ingest)
        log.warning("over the CPU budget (%.2f%% > %g%%): slowed down source %s", b["used_pct"], b["cap_pct"], worst["slug"])

    # --- reading ----------------------------------------------------------
    def all_points(self) -> list[dict]:
        with self._lock:
            return [dict(p) for p in self.points.values()]


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


engine = Engine()
# Graph/number widgets get label + unit of source data points via describe().
import timeseries as _ts  # noqa: E402  (import here: timeseries must not import sources)
_ts.describe_hooks.append(engine.describe)
